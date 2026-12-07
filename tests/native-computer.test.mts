import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { Hono } from 'hono';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-native-computer-'));
Object.assign(process.env, { DB_PATH: path.join(root, 'test.db'), FILES_DIR: root, SESSION_SECRET: 'native-computer-test', COMPUTER_PROVIDER: 'cloudvm', VM_ALLOWED_USERS: '*', VM_DRIVER: 'fake', SERVER_URL: 'https://swarm.test', APP_URL: 'https://swarm.test' });
const { db } = await import('../server/src/db.js');
const { createSession } = await import('../server/src/lib/auth.js');
const { sha256 } = await import('../server/src/lib/ids.js');
const { withUsage } = await import('../server/src/usage-context.js');
const { localAccess, setLocalAccess } = await import('../server/src/computers/local-access.js');
const { attachComputerSockets, computers } = await import('../server/src/computers/index.js');
const { createPairing, companionConnected, localProvider, nativeLocal } = await import('../server/src/computers/local.js');
const { localComputerApi } = await import('../server/src/computers/local-routes.js');
const { setLive } = await import('../server/src/store.js');
const { functionSchemas, policyFor, toolMap } = await import('../server/src/agent/tools.js');
const { saveAccountPreferences } = await import('../server/src/settings.js');

for (const id of ['a', 'b']) {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.test`, id, Date.now());
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(`bot-${id}`, id, id, Date.now(), Date.now());
}
// A second Bot on account a: every Bot of the account uses the one selected computer.
db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('bot-a2', 'a', 'Researcher', Date.now(), Date.now());
const app = new Hono();
app.get('/session/:id', c => { createSession(c, c.req.param('id')); return c.json({ ok: true }); });
app.route('/api/computer/local', localComputerApi);
const sessionResponse = await app.request('/session/a');
const cookie = sessionResponse.headers.getSetCookie().find(value => /swarm_session=[^;]/.test(value))!.split(';')[0];
const request = (url: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) => app.request(`/api/computer/local${url}`, {
  method, headers: { cookie, 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const pair = async () => {
  const r = await request('/pair', 'POST', { desktop: true });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  return (await r.json()).token as string;
};
const server = http.createServer();
attachComputerSockets(server);
await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
const origin = `ws://127.0.0.1:${(server.address() as { port: number }).port}`;
const sockets = new Set<WebSocket>();
async function handshake(token: string, device = true, extra = {}) {
  const ws = new WebSocket(`${origin}/api/companion${device ? '/local' : ''}`);
  sockets.add(ws);
  await once(ws, 'open');
  const result = new Promise<any>(resolve => {
    ws.once('message', data => resolve(JSON.parse(String(data))));
    ws.once('close', code => resolve({ code }));
  });
  ws.send(JSON.stringify({ type: 'hello', token, name: device ? 'My Mac' : 'VM', platform: device ? 'darwin-arm64' : 'linux', desktop: device, mode: device ? 'desktop' : 'multi', capabilities: { browser: true, shell: true }, ...extra }));
  return { ws, result: await result };
}
async function connect(token: string, device = true) {
  const c = await handshake(token, device);
  assert.equal(c.result.type, 'welcome');
  const requests: any[] = [];
  let answer = true;
  c.ws.on('message', raw => {
    const msg = JSON.parse(String(raw));
    requests.push(msg);
    if (msg.id && answer) c.ws.send(JSON.stringify({ id: msg.id, result: msg.method === 'shell' ? { exit_code: 0, output: device ? 'mac' : 'vm' } : msg.method === 'browser' ? { content: [{ type: 'text', text: device ? 'mac-browser' : 'vm-browser' }], isError: false }
      : msg.method === 'open_app' ? { app: msg.params.app } : msg.method === 'list_apps' ? { running: [{ name: 'Finder', active: true }], installed: ['Notes', 'Safari'] }
      : msg.method === 'file.put' ? { path: `/Users/me/Downloads/Swarm/${msg.params.name}` } : { data: '/9j/2Q==', width: 10, height: 10 } }));
  });
  return { ...c, requests, pause: () => { answer = false; } };
}
after(async () => {
  await Promise.all([...sockets].filter(ws => ws.readyState !== WebSocket.CLOSED).map(async ws => { const closed = once(ws, 'close'); ws.terminate(); await closed; }));
  await new Promise(r => setTimeout(r, 30));
  await new Promise<void>(r => server.close(() => r()));
  db.close(); fs.rmSync(root, { recursive: true, force: true });
});

test('native pairing authenticates the user, requires explicit consent and rejects cross-site requests', async () => {
  assert.equal((await app.request('/api/computer/local')).status, 401);
  for (const body of [undefined, null, {}, { desktop: false }, { desktop: 'true' }]) assert.equal((await request('/pair', 'POST', body)).status, 400);
  assert.equal((await request('/pair', 'POST', { desktop: true }, { origin: 'https://evil.test' })).status, 403);
  assert.equal((await request('', 'DELETE', undefined, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal(localAccess('a').enabled, false);
  setLive('bot-a', { isRunning: true });
  assert.equal((await request('/pair', 'POST', { desktop: true })).status, 409);
  setLive('bot-a', { isRunning: false });
});

test('local selection and tool metadata follow the bot owner, independent of concurrent users', async () => {
  await pair();
  assert.equal(computers.state('a').provider, 'local');
  assert.equal(computers.state('b').provider, 'cloudvm');
  await assert.rejects(computers.ensure('a'), /Mac is offline/);
  const values = await Promise.all([
    withUsage({ userId: 'b', botId: 'bot-a' }, async () => {
      await new Promise(r => setTimeout(r, 10));
      assert.equal(computers.kind, 'local');
      assert.match(computers.promptLine, /real computer/);
      const schemas = functionSchemas('bot-a');
      assert.ok(schemas.some((s: any) => s.name === 'shell'));
      assert.ok(schemas.some((s: any) => s.name === 'browser_navigate'));
      return computers.kind;
    }),
    withUsage({ userId: 'a', botId: 'bot-b' }, async () => { await Promise.resolve(); return computers.kind; }),
  ]);
  assert.deepEqual(values, ['local', 'cloudvm']);
});

test('Mac and VM connections coexist; terminal, browser and screenshot RPC go to the selected Mac', async () => {
  const vm = await connect(createPairing('a', 'vm-a'), false);
  const mac = await connect(await pair());
  assert.equal(companionConnected('a'), true);
  assert.equal(nativeLocal.companionConnected('a'), true);
  const screen = await computers.screen('a', 'bot-a');
  assert.equal((await screen.shell!('pwd', 5)).output, 'mac');
  assert.match(JSON.stringify(await screen.browser!('browser_tabs', { action: 'list' })), /mac-browser/);
  await screen.screenshot();
  assert.deepEqual(mac.requests.filter(m => m.method).map(m => m.method), ['shell', 'browser', 'screenshot']);
  assert.equal(vm.requests.length, 0);
  assert.equal((await (await localProvider.screen('a', 'bot-a')).shell!('pwd', 5)).output, 'vm');
  const status = await (await request('')).json();
  assert.deepEqual(status, { enabled: true, granted: true, selected: 'mac', paired: true, connected: true, device: { name: 'My Mac', platform: 'darwin-arm64' }, desktop: true, browser: true, fallback: 'cloudvm' });
});

test('token scopes, desktop mode and initial expiration are enforced', async () => {
  const native = await pair();
  assert.equal((await handshake(native, false)).result.code, 4401);
  assert.equal((await handshake(createPairing('a'), true)).result.code, 4401);
  assert.equal((await handshake(native, true, { mode: 'multi' })).result.code, 4403);
  assert.equal((await handshake(native, true, { desktop: false })).result.code, 4403);
  db.prepare('UPDATE companion_tokens SET expires_at=? WHERE token_hash=?').run(Date.now() - 1, sha256(native));
  assert.equal((await handshake(native)).result.code, 4401);
  const accepted = await pair();
  await connect(accepted);
  assert.equal((db.prepare('SELECT expires_at FROM companion_tokens WHERE token_hash=?').get(sha256(accepted)) as any).expires_at, null);
});

test('rotation and revocation fail closed immediately without revoking cloud credentials', async () => {
  const old = await pair();
  const mac = await connect(old);
  const screen = await computers.screen('a', 'bot-a');
  const cloudCount = (db.prepare("SELECT COUNT(*) n FROM companion_tokens WHERE user_id='a' AND scope='default'").get() as any).n;
  const replacement = await pair();
  await assert.rejects(async () => screen.shell!('should not run', 5), /changed|offline/);
  assert.equal((await handshake(old)).result.code, 4401);
  const next = await connect(replacement);
  const stale = await computers.screen('a', 'bot-a');
  next.pause();
  const pending = stale.shell!('pending', 5);
  const rejected = assert.rejects(pending, /disconnected|revoked/);
  const r = await request('', 'DELETE');
  assert.equal(r.status, 200);
  await rejected;
  assert.equal(nativeLocal.companionConnected('a'), false);
  assert.equal(computers.state('a').provider, 'cloudvm');
  await assert.rejects(async () => stale.shell!('should not run', 5), /changed/);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM companion_tokens WHERE user_id='a' AND scope='default'").get() as any).n, cloudCount);
  assert.equal(companionConnected('a'), true);
  assert.equal(mac.requests.length, 0);
});

test('disconnect stays selected and an old running turn cannot switch to cloud after revoke', async () => {
  const mac = await connect(await pair());
  const closed = once(mac.ws, 'close'); mac.ws.close(); await closed;
  assert.equal(localAccess('a').enabled, true);
  assert.equal(computers.state('a').status, 'absent');
  await assert.rejects(computers.screen('a', 'bot-a'), /Mac is offline/);
  await withUsage({ botId: 'bot-a' }, async () => {
    setLocalAccess('a', false);
    await assert.rejects(computers.screen('a', 'bot-a'), /selected computer changed/);
    assert.throws(() => computers.capabilities, /selected computer changed/);
    setLocalAccess('a', true);
    await assert.rejects(computers.screen('a', 'bot-a'), /selected computer changed/);
  });
});

test('viewer access still checks the signed-in bot owner', async () => {
  const ws = new WebSocket(`${origin}/api/bots/bot-b/screen`, { headers: { cookie } });
  const status = await new Promise<number>(resolve => { ws.on('unexpected-response', (_req, res) => { resolve(res.statusCode!); res.destroy(); }); ws.on('error', () => {}); });
  assert.equal(status, 401);
  ws.terminate();
});

test('resuming a paused approval never replays old actions on a newly selected computer', async () => {
  const { resolveApproval, runInBotQueue } = await import('../server/src/agent/loop.js');
  const { appendRow, listRows } = await import('../server/src/store.js');
  const vm = await connect(createPairing('a'), false);
  for (const fromMac of [true, false]) {
    setLocalAccess('a', fromMac);
    const revision = localAccess('a').revision;
    const approvalId = `approval-${revision}`;
    const row = appendRow('bot-a', 'tool-call', { type: 'tool-call', callId: approvalId, name: 'shell', label: 'Shell', status: 'running', args: { command: 'must never execute' } });
    const card = appendRow('bot-a', 'card', { type: 'card', card: 'approval', approvalId, status: 'pending', title: 'Approval', tool: 'shell' } as any);
    db.prepare('INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at) VALUES (?,?,?,?,?,?,?)').run(approvalId, 'bot-a', card.seq, approvalId, 'shell', 'pending', Date.now());
    db.prepare('INSERT INTO pending_turns(bot_id,state) VALUES (?,?)').run('bot-a', JSON.stringify({ computerRevision: revision, calls: [{ call_id: approvalId, name: 'shell', arguments: JSON.stringify({ command: 'must never execute' }), rowSeq: row.seq }], outputs: [], approvalId, depth: 0 }));
    setLocalAccess('a', !fromMac);
    resolveApproval('a', approvalId, 'allow');
    await runInBotQueue('bot-a', async () => {});
    assert.equal(db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get('bot-a'), undefined);
    assert.equal((db.prepare('SELECT status FROM approvals WHERE id=?').get(approvalId) as any).status, 'expired');
    assert.equal(vm.requests.length, 0);
    assert.ok(listRows('bot-a').some(r => r.body.type === 'notice' && /selected computer changed/.test(r.body.text)));
  }
});

test('the full authenticated config router exposes native status without legacy pairing commands', async () => {
  const { configApi } = await import('../server/src/routes-config.js');
  const mounted = new Hono().route('/api', configApi);
  const headers = { cookie };
  const native = await mounted.request('/api/computer/local', { headers });
  assert.equal(native.status, 200);
  assert.equal((await native.json()).enabled, true);
  const details = await (await mounted.request('/api/computer/details', { headers })).json();
  assert.equal(details.computer.provider, 'local');
  assert.equal(details.localComputer.enabled, true);
  assert.equal(details.pairing, null);
  assert.equal(details.thisComputer, null);
  assert.equal((await mounted.request('/api/computer/pair', { method: 'POST', headers })).status, 409);
});

const ctx = (botId = 'bot-a') => ({ userId: 'a', botId, depth: 0, enqueueBotMessage() {} }) as any;
const call = (name: string, args: any, botId = 'bot-a') => withUsage({ userId: 'a', botId }, () => toolMap.get(name)!.impl(args, ctx(botId)));

test('with the Mac selected, every Bot of the account sends computer, app, browser, shell and file RPC to the Mac only', async () => {
  setLive('bot-a', { isRunning: false });
  const vm = await connect(createPairing('a', 'vm-a2'), false);
  const mac = await connect(await pair());
  for (const botId of ['bot-a', 'bot-a2']) {
    const screen = await computers.screen('a', botId);
    assert.equal((await screen.shell!('pwd', 5)).output, 'mac');
    await screen.click({ x: 1, y: 1 });
    assert.match(JSON.stringify(await screen.browser!('browser_tabs', { action: 'list' })), /mac-browser/);
    assert.deepEqual(await screen.openApp!('Notes'), { app: 'Notes' });
    assert.deepEqual((await screen.listApps!()).installed, ['Notes', 'Safari']);
  }
  const rpc = mac.requests.filter(m => m.method);
  assert.deepEqual([...new Set(rpc.map(m => m.params.botId))].sort(), ['bot-a', 'bot-a2']);
  assert.deepEqual(rpc.slice(0, 5).map(m => m.method), ['shell', 'click', 'browser', 'open_app', 'list_apps']);
  assert.equal(vm.requests.filter(m => m.method).length, 0);
  // Tools offered to the model: Mac app and file tools, Mac wording, never the cloud VM's root shell.
  await withUsage({ userId: 'a', botId: 'bot-a' }, async () => {
    const schemas = functionSchemas('bot-a') as any[];
    for (const name of ['open_app', 'list_apps', 'copy_file_to_mac', 'shell', 'computer_click']) assert.ok(schemas.some(s => s.name === name), name);
    const shell = schemas.find(s => s.name === 'shell').description;
    assert.match(shell, /Mac/);
    assert.doesNotMatch(shell, /Linux|as root/);
    assert.match(computers.promptFor('a'), /open_app/);
  });
  await withUsage({ userId: 'b', botId: 'bot-b' }, async () => {
    const schemas = functionSchemas('bot-b') as any[];
    assert.ok(!schemas.some(s => ['open_app', 'list_apps', 'copy_file_to_mac'].includes(s.name)));
  });
});

test('agent activity events start with the Bot name and end after its turn ends', async () => {
  const mac = await connect(await pair());
  setLive('bot-a2', { isRunning: true });
  const screen = await computers.screen('a', 'bot-a2');
  await screen.click({ x: 2, y: 2 });
  const events = () => mac.requests.filter(m => m.event === 'agent-activity');
  assert.deepEqual(events()[0], { event: 'agent-activity', botId: 'bot-a2', name: 'Researcher', active: true });
  // The turn is still running: the Bot stays active between actions.
  await new Promise(r => setTimeout(r, 3_500));
  assert.equal(events().filter(e => !e.active).length, 0);
  setLive('bot-a2', { isRunning: false });
  const deadline = Date.now() + 3_000;
  while (!events().some(e => e.active === false) && Date.now() < deadline) await new Promise(r => setTimeout(r, 100));
  assert.deepEqual(events().at(-1), { event: 'agent-activity', botId: 'bot-a2', name: 'Researcher', active: false });
});

test('copy_file_to_mac sends a Library file to the Mac and refuses paths outside the Library', async () => {
  const mac = await connect(await pair());
  await computers.files.save('a', 'bot-a', 'Uploads/abc123-notes.txt', 'hello mac');
  const r = await call('copy_file_to_mac', { path: 'Library/Uploads/abc123-notes.txt' });
  assert.match(String(r.output), /Downloads\/Swarm\/abc123-notes\.txt/);
  const put = mac.requests.find(m => m.method === 'file.put');
  assert.equal(put.params.name, 'abc123-notes.txt');
  assert.equal(Buffer.from(put.params.data, 'base64').toString(), 'hello mac');
  await assert.rejects(call('copy_file_to_mac', { path: '../bot-b/secret.txt' }), /bad path/);
  const opened = await call('open_app', { app: 'Notes' });
  assert.match(JSON.stringify(opened.output), /Opened Notes/);
});

test('approvals: Mac wording, and Ask before computer use asks for Mac desktop actions exactly as on the web', async () => {
  await connect(await pair());
  saveAccountPreferences('a', { askBeforeComputer: false });
  for (const tool of ['computer_click', 'open_app', 'shell']) assert.equal(policyFor('a', tool, {}, 'bot-a').decision, 'allow', tool);
  saveAccountPreferences('a', { askBeforeComputer: true });
  const expected: Record<string, [string, string]> = {
    computer_click: ['computer', 'Computer: use your Mac'], computer_type: ['computer', 'Computer: use your Mac'], computer_key: ['computer', 'Computer: use your Mac'],
    open_app: ['computer', 'Computer: use your Mac'], copy_file_to_mac: ['computer', 'Computer: use your Mac'],
    shell: ['shell', 'Shell: run commands on your Mac'], browser_click: ['browser', 'Browser: use a browser on your Mac'], open_browser: ['browser', 'Browser: use a browser on your Mac'],
  };
  for (const [tool, [key, title]] of Object.entries(expected)) assert.deepEqual(policyFor('a', tool, {}, 'bot-a'), { decision: 'ask', key, title }, tool);
  for (const tool of ['computer_screenshot', 'list_apps']) assert.equal(policyFor('a', tool, {}, 'bot-a').decision, 'allow', tool);
  // The cloud account keeps the cloud wording.
  saveAccountPreferences('b', { askBeforeComputer: true });
  assert.equal(policyFor('b', 'computer_click', {}, 'bot-b').title, 'Computer: use its cloud computer');
  saveAccountPreferences('a', { askBeforeComputer: false });
  saveAccountPreferences('b', { askBeforeComputer: false });
});

test('switching back to the cloud computer from web Settings routes to the cloud, ends Mac tools and strands no stale turn', async () => {
  const vm = await connect(createPairing('a', 'vm-a3'), false);
  const mac = await connect(await pair());
  const stale = await computers.screen('a', 'bot-a');
  const before = mac.requests.filter(m => m.method).length;
  assert.equal((await request('', 'DELETE')).status, 200);
  assert.equal(localAccess('a').enabled, false);
  assert.equal(computers.state('a').provider, 'cloudvm');
  await assert.rejects(async () => stale.shell!('after switch', 5), /changed/);
  // New actions take the cloud VM route (its companion is the default-scope one), never the Mac.
  await withUsage({ userId: 'a', botId: 'bot-a' }, async () => assert.equal(computers.kind, 'cloudvm'));
  await assert.rejects(computers.screen('a', 'bot-a'), (e: Error) => !/Mac/.test(e.message));
  assert.equal((await (await localProvider.screen('a', 'bot-a')).shell!('pwd', 5)).output, 'vm');
  assert.ok(vm.requests.some(m => m.method === 'shell'));
  assert.equal(mac.requests.filter(m => m.method).length, before);
  await withUsage({ userId: 'a', botId: 'bot-a' }, async () => {
    const schemas = functionSchemas('bot-a') as any[];
    assert.ok(!schemas.some(s => ['open_app', 'list_apps', 'copy_file_to_mac'].includes(s.name)));
  });
  saveAccountPreferences('a', { askBeforeComputer: true });
  assert.equal(policyFor('a', 'computer_click', {}, 'bot-a').title, 'Computer: use its cloud computer');
  saveAccountPreferences('a', { askBeforeComputer: false });
  const status = await (await request('')).json();
  assert.equal(status.enabled, false);
  assert.equal(status.paired, false);
});

test('Mac offline is a clear error with no silent cloud fallback', async () => {
  const vm = await connect(createPairing('a', 'vm-a4'), false);
  const mac = await connect(await pair());
  const closed = once(mac.ws, 'close'); mac.ws.close(); await closed;
  await assert.rejects(computers.screen('a', 'bot-a2'), /Your Mac is offline/);
  await assert.rejects(call('open_app', { app: 'Notes' }, 'bot-a2'), /Your Mac is offline/);
  assert.equal(vm.requests.filter(m => m.method).length, 0);
});
