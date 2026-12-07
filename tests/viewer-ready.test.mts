import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-viewer-ready-'));
Object.assign(process.env, { DB_PATH: path.join(root, 'test.db'), FILES_DIR: root, SESSION_SECRET: 'viewer-test', COMPUTER_PROVIDER: 'cloudvm', VM_DRIVER: 'fake', VM_ALLOWED_USERS: '*' });
const { db } = await import('../server/src/db.js');
const { attachCompanionSocket, createPairing, localProvider } = await import('../server/src/computers/local.js');
const { cloudvmProvider } = await import('../server/src/computers/cloudvm.js');
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('viewer-user', 'viewer@example.com', 'Viewer', Date.now());
const server = http.createServer();
attachCompanionSocket(server);
const viewers = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  if (req.url === '/cloud') viewers.handleUpgrade(req, socket, head, ws => { void cloudvmProvider.viewer!(ws, 'viewer-user', 'viewer-bot', 'watch'); });
  if (req.url === '/viewer') viewers.handleUpgrade(req, socket, head, ws => { void localProvider.viewer!(ws, 'viewer-user', 'viewer-bot', 'watch'); });
});
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `ws://127.0.0.1:${(server.address() as { port: number }).port}`;
let companion = new WebSocket(`${origin}/api/companion`);
await once(companion, 'open');
const welcome = once(companion, 'message');
companion.send(JSON.stringify({ type: 'hello', token: createPairing('viewer-user'), mode: 'multi', width: 1920, height: 1080 }));
await welcome;
// The Bot's browser is open on the VM (the viewer never opens a closed one).
companion.send(JSON.stringify({ event: 'browsers', bots: ['viewer-bot'] }));
await new Promise(resolve => setTimeout(resolve, 50));
const requests: any[] = [];
companion.on('message', raw => { requests.push(JSON.parse(raw.toString())); });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function request() {
  const end = Date.now() + 3000;
  while (!requests.length && Date.now() < end) await sleep(10);
  assert.ok(requests.length, 'companion receives a request');
  return requests.shift();
}
function reply(req: any, result: unknown) { companion.send(JSON.stringify({ id: req.id, result })); }
after(async () => {
  for (const ws of viewers.clients) ws.terminate();
  companion.terminate();
  viewers.close();
  await new Promise<void>(resolve => server.close(() => resolve()));
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('the cloud viewer stays loading until Chrome and Playwright are ready', async () => {
  const viewer = new WebSocket(`${origin}/viewer`);
  const messages: Buffer[] = [];
  viewer.on('message', raw => { messages.push(Buffer.from(raw as Buffer)); });
  await once(viewer, 'open');
  const prepare = await request();
  assert.equal(prepare.method, 'browser');
  assert.deepEqual(prepare.params, { botId: 'viewer-bot', tool: 'browser_tabs', args: { action: 'list' }, viewer: true });
  await sleep(100);
  assert.equal(messages.length, 0, 'no RFB ready signal while browser startup is pending');
  assert.equal(requests.length, 0, 'no premature desktop screenshot');
  reply(prepare, { content: [], isError: false });
  const screenshot = await request();
  assert.equal(screenshot.method, 'screenshot');
  const greeting = once(viewer, 'message');
  reply(screenshot, { data: Buffer.from([255, 216, 255, 217]).toString('base64') });
  assert.equal((await greeting)[0].toString(), 'RFB 003.008\n');
  viewer.close();
  await once(viewer, 'close');
});

test('failed browser readiness is retryable instead of displaying an empty desktop', async () => {
  const viewer = new WebSocket(`${origin}/viewer`);
  await once(viewer, 'open');
  const prepare = await request();
  const closed = once(viewer, 'close');
  reply(prepare, { content: [], isError: true });
  const [code] = await closed;
  assert.equal(code, 1011);
  assert.equal(requests.length, 0, 'failed preparation never captures or starts streaming');
});

test('closing the viewer during startup does not capture or stream afterwards', async () => {
  const viewer = new WebSocket(`${origin}/viewer`);
  await once(viewer, 'open');
  const prepare = await request();
  viewer.close();
  await once(viewer, 'close');
  reply(prepare, { content: [], isError: false });
  await sleep(100);
  assert.equal(requests.length, 0);
});


test('an awake VM retries while its companion reconnects after a deploy, but an asleep VM waits', async () => {
  db.prepare('INSERT INTO vms(vm_id,user_id,driver,ext_id,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
    .run('viewer-vm', 'viewer-user', 'fake', 'viewer-machine', 'running', Date.now(), Date.now());
  companion.close();
  await once(companion, 'close');
  const waiting = new WebSocket(`${origin}/cloud`);
  assert.equal((await once(waiting, 'close'))[0], 1013, 'missing companion is transient');

  companion = new WebSocket(`${origin}/api/companion`);
  await once(companion, 'open');
  const welcome = once(companion, 'message');
  companion.send(JSON.stringify({ type: 'hello', token: createPairing('viewer-user'), mode: 'multi', width: 1920, height: 1080 }));
  await welcome;
  requests.length = 0;
  companion.on('message', raw => requests.push(JSON.parse(raw.toString())));
  const inventoryPending = new WebSocket(`${origin}/cloud`);
  assert.equal((await once(inventoryPending, 'close'))[0], 1013, 'waiting for browser inventory is transient');
  companion.send(JSON.stringify({ event: 'browsers', bots: ['viewer-bot'] }));
  await sleep(50);
  const viewer = new WebSocket(`${origin}/cloud`);
  await once(viewer, 'open');
  reply(await request(), { content: [], isError: false });
  const screenshot = await request();
  const greeting = once(viewer, 'message');
  reply(screenshot, { data: Buffer.from([255, 216, 255, 217]).toString('base64') });
  assert.equal((await greeting)[0].toString(), 'RFB 003.008\n', 'viewer reattaches to the new companion');
  viewer.close();
  await once(viewer, 'close');

  db.prepare("UPDATE vms SET status='suspended' WHERE vm_id='viewer-vm'").run();
  const asleep = new WebSocket(`${origin}/cloud`);
  assert.equal((await once(asleep, 'close'))[0], 4404, 'sleep remains terminal and never wakes the VM');
});
