// Phone control of the Mac, relayed through the server: linking, authorization, relay, Stop, limits, audit,
// the Mac's own CLI plans and the offline choice. Real routes and sockets; the Mac companion is a stub.
import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { Hono } from 'hono';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-phone-mac-'));
Object.assign(process.env, { DB_PATH: path.join(root, 'test.db'), FILES_DIR: root, SESSION_SECRET: 'phone-mac-test', COMPUTER_PROVIDER: 'cloudvm', VM_ALLOWED_USERS: '*', VM_DRIVER: 'fake', SERVER_URL: 'https://swarm.test', APP_URL: 'https://swarm.test', MAC_OFFLINE_WAIT_MS: '300' });
const { db } = await import('../server/src/db.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
const { createSession } = await import('../server/src/lib/auth.js');
const { attachComputerSockets, computers } = await import('../server/src/computers/index.js');
const { nativeLocal } = await import('../server/src/computers/local.js');
const { localComputerApi } = await import('../server/src/computers/local-routes.js');
const { macControlApi, mapInput, safeUrl } = await import('../server/src/mac-control/routes.js');
const { resetMacRateLimits, MAC_LIMITS, CODE_ATTEMPTS, codeLockout, codeFailed } = await import('../server/src/mac-control/rate-limit.js');
const { normalizeCode, randomCode, CODE_ALPHABET, setMacPreferences } = await import('../server/src/mac-control/store.js');
const { setLive, getLive } = await import('../server/src/store.js');
const { attachCliSocket, cliRequest } = await import('../server/src/cli/bridge.js');
const { withUsage } = await import('../server/src/usage-context.js');

for (const id of ['a', 'b']) {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.test`, id, Date.now());
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(`bot-${id}`, id, `Bot ${id}`, Date.now(), Date.now());
}
const app = new Hono();
app.get('/session/:id', c => { createSession(c, c.req.param('id')); return c.json({ ok: true }); });
app.route('/api/computer/local', localComputerApi);
app.route('/api/mac', macControlApi);
app.route('/api/computers', (await import('../server/src/computers/inventory-routes.js')).computersApi);

const cookieOf = (res: Response, name: string) => res.headers.getSetCookie().find(v => v.startsWith(`${name}=`) && !v.startsWith(`${name}=;`))?.split(';')[0] ?? null;
async function sessionFor(id: string) { return cookieOf(await app.request(`/session/${id}`), 'swarm_session')!; }
const jar = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join('; ');
const call = (url: string, cookie: string | null, method = 'GET', body?: unknown, headers: Record<string, string> = {}) => app.request(`/api/mac${url}`, {
  method, headers: { ...(cookie ? { cookie } : {}), 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.9', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

const server = http.createServer();
attachComputerSockets(server);
attachCliSocket(server);
await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
const wsOrigin = `ws://127.0.0.1:${(server.address() as { port: number }).port}`;
const sockets = new Set<WebSocket>();

const sessionA = await sessionFor('a');
const sessionB = await sessionFor('b');

/** Pair account a's Mac and connect a stub companion that records every message and answers requests. */
async function connectMac(userCookie = sessionA, extra: Record<string, unknown> = {}) {
  const r = await app.request('/api/computer/local/pair', { method: 'POST', headers: { cookie: userCookie, 'content-type': 'application/json' }, body: JSON.stringify({ desktop: true }) });
  assert.equal(r.status, 200);
  const { token } = await r.json();
  return startCompanion(token, extra);
}
async function startCompanion(token: string, extra: Record<string, unknown> = {}) {
  const ws = new WebSocket(`${wsOrigin}/api/companion/local`);
  sockets.add(ws);
  await once(ws, 'open');
  const messages: any[] = [];
  let welcomed: (msg: any) => void;
  const welcome = new Promise<any>(resolve => { welcomed = resolve; });
  // One listener from the start, so messages sent right after the welcome are never missed.
  ws.on('message', raw => {
    const msg = JSON.parse(String(raw));
    if (msg.type === 'welcome' || msg.type === 'error') return welcomed(msg);
    messages.push(msg);
    if (typeof msg.id === 'number') {
      const result = msg.method === 'list_apps' ? { running: ['Finder'], installed: ['Notes', 'Safari'] }
        : msg.method === 'cli.status' ? { claude: { installed: true, version: '2.1.3', signedIn: true, subscription: true, plan: 'Claude Max' }, codex: { installed: false } }
        : msg.method === 'screenshot' ? { data: '/9j/2Q==', width: 1000, height: 600 } : {};
      ws.send(JSON.stringify({ id: msg.id, result }));
    }
  });
  ws.send(JSON.stringify({ type: 'hello', token, name: 'Studio Mac', platform: 'darwin-arm64', desktop: true, mode: 'desktop', width: 1000, height: 600, capabilities: { browser: true, shell: true, halt: true, cli: true }, resume: true, ...extra }));
  assert.equal((await welcome).type, 'welcome');
  return { ws, token, messages };
}
const waitFor = async (check: () => boolean, ms = 2000) => { const end = Date.now() + ms; while (!check()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 10)); } };

/** Create a link on the Mac (account a) and exchange it from a fresh, signed-out phone. */
async function linkPhone(name = 'Alex iPhone') {
  const created = await call('/link', sessionA, 'POST');
  assert.equal(created.status, 200);
  const link = await created.json();
  const token = new URL(link.link).hash.replace('#t=', '');
  const res = await call('/link/exchange', null, 'POST', { token, name, kind: 'phone' });
  assert.equal(res.status, 200, await res.clone().text());
  return { link, token, device: (await res.json()).device, session: cookieOf(res, 'swarm_session')!, deviceCookie: cookieOf(res, 'swarm_device')! };
}
const auditRows = (userId: string) => db.prepare('SELECT * FROM mac_control_audit WHERE user_id=? ORDER BY id').all(userId) as any[];

beforeEach(() => { resetMacRateLimits(); });
after(async () => {
  await Promise.all([...sockets].filter(ws => ws.readyState !== WebSocket.CLOSED).map(async ws => { const closed = once(ws, 'close'); ws.terminate(); await closed; }));
  await new Promise(r => setTimeout(r, 30));
  await new Promise<void>(r => server.close(() => r()));
  db.close(); fs.rmSync(root, { recursive: true, force: true });
});

test('short codes use a readable alphabet and accept common spellings', () => {
  for (let i = 0; i < 200; i++) { const code = randomCode(); assert.equal(code.length, 8); assert.ok([...code].every(ch => CODE_ALPHABET.includes(ch))); }
  assert.equal(normalizeCode('abcd-efgh'), 'ABCDEFGH');
  assert.equal(normalizeCode(' ABCD EFGH '), 'ABCDEFGH');
  for (const bad of ['ABCD-EFG', 'ABCD-EFG0', 'ABCDEFGHI', 'ABCD-EFGO', '', null, 42]) assert.equal(normalizeCode(bad), null);
});

test('a link needs the Mac online; it is single use, bound to the account and the Mac, and signs a signed-out phone in', async () => {
  assert.equal((await call('/link', sessionA, 'POST')).status, 409, 'no Mac connected yet');
  const mac = await connectMac();
  const created = await call('/link', sessionA, 'POST');
  assert.equal(created.status, 200);
  const link = await created.json();
  assert.match(link.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.match(link.link, /^https:\/\/swarm\.test\/link#t=sml_/);
  assert.match(link.appLink, /^so\.swarms\.app:\/\/link\?t=sml_/);
  assert.match(link.qrSvg, /^<svg/);
  assert.ok(link.expiresAt - Date.now() <= 5 * 60_000 && link.expiresAt - Date.now() > 4 * 60_000);
  // Only hashes are stored.
  const row = db.prepare('SELECT * FROM mac_link_codes WHERE user_id=?').get('a') as any;
  assert.ok(!JSON.stringify(row).includes(link.code.replace('-', '')) && !JSON.stringify(row).includes(new URL(link.link).hash.slice(3)));
  assert.equal(row.mac_token_hash, nativeLocal.pairingHashOf('a'));

  const res = await call('/link/exchange', null, 'POST', { code: link.code.toLowerCase(), name: 'Alex iPhone', kind: 'phone' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.signedIn, true);
  assert.equal(body.device.name, 'Alex iPhone');
  const phoneSession = cookieOf(res, 'swarm_session')!, deviceCookie = cookieOf(res, 'swarm_device')!;
  assert.ok(phoneSession && deviceCookie);
  assert.match(res.headers.getSetCookie().find(v => v.startsWith('swarm_device='))!, /HttpOnly/i);
  const status = await (await call('/status', jar(phoneSession, deviceCookie))).json();
  assert.equal(status.linked, true);
  assert.equal(status.mac.online, true);
  assert.equal(status.mac.name, 'Studio Mac');

  const again = await call('/link/exchange', null, 'POST', { code: link.code });
  assert.equal(again.status, 400, 'single use');
  assert.equal((await again.json()).code, 'link_used');
  mac.ws.close();
  await waitFor(() => !nativeLocal.companionConnected('a'));
});

test('expired links, other accounts and a disconnected Mac are refused and audited', async () => {
  const mac = await connectMac();
  // Expired.
  let created = await (await call('/link', sessionA, 'POST')).json();
  db.prepare('UPDATE mac_link_codes SET expires_at=? WHERE user_id=?').run(Date.now() - 1, 'a');
  let res = await call('/link/exchange', null, 'POST', { code: created.code });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, 'link_expired');
  // Signed in to another account: refused, consumed, and recorded for both accounts.
  created = await (await call('/link', sessionA, 'POST')).json();
  res = await call('/link/exchange', sessionB, 'POST', { code: created.code });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).code, 'wrong_account');
  assert.ok(auditRows('a').some(r => r.action === 'cross_account' && r.result === 'denied'));
  assert.ok(auditRows('b').some(r => r.action === 'cross_account' && r.result === 'denied'));
  assert.equal((await call('/link/exchange', null, 'POST', { code: created.code })).status, 400, 'never left usable');
  // The Mac that made the code was disconnected (its pairing revoked).
  created = await (await call('/link', sessionA, 'POST')).json();
  await app.request('/api/computer/local', { method: 'DELETE', headers: { cookie: sessionA } });
  res = await call('/link/exchange', null, 'POST', { code: created.code });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).code, 'mac_unpaired');
  await waitFor(() => mac.ws.readyState === WebSocket.CLOSED);
});

test('wrong short codes are limited per source, then locked out', async () => {
  for (let i = 0; i < CODE_ATTEMPTS.perSource; i++) {
    const res = await call('/link/exchange', null, 'POST', { code: 'ZZZZ-ZZZZ' });
    assert.equal(res.status, 400);
  }
  const locked = await call('/link/exchange', null, 'POST', { code: 'ZZZZ-ZZZZ' });
  assert.equal(locked.status, 429);
  const body = await locked.json();
  assert.equal(body.code, 'rate_limited');
  assert.ok(body.retryAfter > 60 && locked.headers.get('retry-after'));
  // Another source is not locked out by this one, but the global budget stops a distributed guess.
  assert.equal(codeLockout(['ip:198.51.100.7']), 0);
  resetMacRateLimits();
  for (let i = 0; i < CODE_ATTEMPTS.global; i++) codeFailed([`ip:10.0.${i >> 8}.${i & 255}`]);
  assert.ok(codeLockout(['ip:198.51.100.7']) > 60);
});

test('only the account\'s own, unrevoked devices may use the relay; revocation applies mid-session', async () => {
  const mac = await connectMac();
  const phone = await linkPhone();
  const own = jar(phone.session, phone.deviceCookie);
  assert.equal((await call('/apps', sessionA)).status, 403, 'a session alone is not a linked device');
  assert.equal((await call('/apps', own)).status, 200);
  assert.deepEqual((await (await call('/apps', own)).json()).installed, ['Notes', 'Safari']);
  // The device credential presented with another account's session.
  const cross = await call('/apps', jar(sessionB, phone.deviceCookie));
  assert.equal(cross.status, 403);
  assert.equal((await cross.json()).code, 'wrong_account');

  // A live full-desktop control session for this device.
  const viewer = new WebSocket(`${wsOrigin}/api/bots/__desktop/screen?mode=control`, ['binary'], { headers: { cookie: own } });
  sockets.add(viewer);
  await once(viewer, 'open');
  await waitFor(() => (mac.messages.some(m => m.event === 'controller' && m.active === true && m.name === 'Alex iPhone')));
  // Other accounts and unlinked browsers cannot open it.
  for (const cookie of [sessionA, jar(sessionB, phone.deviceCookie)]) {
    const refused = new WebSocket(`${wsOrigin}/api/bots/__desktop/screen?mode=watch`, ['binary'], { headers: { cookie } });
    sockets.add(refused);
    const [error] = await once(refused, 'error');
    assert.match(String(error.message), /403/);
  }

  // Revoke from the Mac's session: the live socket ends at once, and HTTP is refused.
  const closed = once(viewer, 'close');
  const revoked = await call(`/devices/${phone.device.id}`, sessionA, 'DELETE');
  assert.equal(revoked.status, 200);
  const [code] = await closed;
  assert.equal(code, 4403);
  const after = await call('/apps', own);
  assert.equal(after.status, 401, 'the session issued by the link ends with the device');
  await waitFor(() => (mac.messages.some(m => m.event === 'controller' && m.active === false)));
  mac.ws.close();
  await waitFor(() => !nativeLocal.companionConnected('a'));
});

test('input is mapped from normalized phone coordinates to the Mac picture and relayed', async () => {
  assert.deepEqual(mapInput({ kind: 'tap', x: 0.5, y: 1 }, { width: 1001, height: 601 }), { method: 'click', params: { x: 500, y: 600, button: 'left', double: false } });
  assert.deepEqual(mapInput({ kind: 'tap', x: 0, y: 0, button: 'right', double: true }, { width: 100, height: 100 })?.params, { x: 0, y: 0, button: 'right', double: true });
  assert.deepEqual(mapInput({ kind: 'drag', from: { x: 0, y: 0 }, to: { x: 1, y: 0.5 } }, { width: 101, height: 51 })?.params, { start_x: 0, start_y: 0, end_x: 100, end_y: 25 });
  assert.deepEqual(mapInput({ kind: 'scroll', x: 0.5, y: 0.5, dy: -3.4 }, { width: 11, height: 11 })?.params, { x: 5, y: 5, direction: 'up', amount: 3 });
  assert.deepEqual(mapInput({ kind: 'key', keys: 'cmd+option+Escape' }, { width: 1, height: 1 }), { method: 'key', params: { keys: 'cmd+alt+Escape' } });
  assert.deepEqual(mapInput({ kind: 'text', text: 'hello' }, { width: 1, height: 1 }), { method: 'type', params: { text: 'hello' } });
  for (const bad of [null, {}, { kind: 'tap', x: 2, y: 0 }, { kind: 'tap', x: -0.1, y: 0 }, { kind: 'key', keys: 'rm -rf' }, { kind: 'key', keys: 'cmd+hello' }, { kind: 'text', text: '' }, { kind: 'text', text: 'x'.repeat(2001) }, { kind: 'scroll', x: 0, y: 0, dy: 0 }, { kind: 'shell' }]) {
    assert.equal(mapInput(bad, { width: 10, height: 10 }), null, JSON.stringify(bad));
  }
  assert.equal(safeUrl('example.com/path?q=1')?.host, 'example.com');
  for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'https://user:pw@example.com', '']) assert.equal(safeUrl(bad), null);

  const mac = await connectMac();
  const phone = await linkPhone();
  const own = jar(phone.session, phone.deviceCookie);
  const res = await call('/input', own, 'POST', { kind: 'tap', x: 0.25, y: 0.5 });
  assert.equal(res.status, 200);
  const click = mac.messages.find(m => m.method === 'click');
  assert.deepEqual(click.params, { botId: '__desktop', x: 250, y: 300, button: 'left', double: false });
  assert.equal((await call('/open-app', own, 'POST', { app: 'Notes' })).status, 200);
  assert.equal(mac.messages.find(m => m.method === 'open_app').params.app, 'Notes');
  assert.equal((await call('/open-url', own, 'POST', { url: 'https://example.com/private?token=abc' })).status, 200);
  assert.equal(mac.messages.find(m => m.method === 'open').params.url, 'https://example.com/private?token=abc');
  assert.equal((await call('/open-app', own, 'POST', { app: 'Notes; rm -rf /' })).status, 400);
  assert.equal((await call('/input', own, 'POST', { kind: 'shell', command: 'ls' })).status, 400);
  // The phone's own Bot runs: started and stopped through the relay.
  const started = await call('/runs', own, 'POST', { botId: 'bot-a', text: 'Open Notes and write a list', submissionId: 'run_input_relay' });
  assert.equal(started.status, 200);
  assert.equal((await call('/runs', own, 'POST', { botId: 'bot-b', text: 'not my Bot', submissionId: 'run_not_mine' })).status, 404);
  assert.equal((await call('/runs/bot-a/stop', own, 'POST')).status, 200);
  mac.ws.close();
  await waitFor(() => !nativeLocal.companionConnected('a'));
});

test('Stop from the phone halts everything, and a local Stop on the Mac always wins', async () => {
  let mac = await connectMac();
  const phone = await linkPhone();
  const own = jar(phone.session, phone.deviceCookie);
  setLive('bot-a', { isRunning: true });
  const viewer = new WebSocket(`${wsOrigin}/api/bots/__desktop/screen?mode=control`, ['binary'], { headers: { cookie: own } });
  sockets.add(viewer);
  await once(viewer, 'open');
  const closed = once(viewer, 'close');
  const stop = await call('/stop', own, 'POST');
  assert.equal(stop.status, 200);
  assert.equal((await closed)[0], 4403);
  assert.ok(mac.messages.some(m => m.event === 'halt' && m.by === 'phone'));
  const input = await call('/input', own, 'POST', { kind: 'tap', x: 0.1, y: 0.1 });
  assert.equal(input.status, 409);
  assert.equal((await input.json()).code, 'mac_stopped');
  // Bots cannot act on the Mac either until the user connects again on the Mac.
  await assert.rejects(nativeLocal.deviceCall('a', 'screenshot', { botId: 'bot-a' }), /stopped/i);
  setLive('bot-a', { isRunning: false });
  // An automatic relaunch (resume:false) does not lift the Stop; the user's own Connect (resume:true) does.
  mac.ws.close();
  await waitFor(() => !nativeLocal.companionConnected('a'));
  mac = await startCompanion(mac.token, { resume: false });
  assert.ok(nativeLocal.haltState('a'));
  assert.equal((await call('/input', own, 'POST', { kind: 'tap', x: 0.1, y: 0.1 })).status, 409);
  mac.ws.close();
  await waitFor(() => !nativeLocal.companionConnected('a'));
  mac = await startCompanion(mac.token, { resume: true });
  assert.equal(nativeLocal.haltState('a'), null);
  assert.equal((await call('/input', own, 'POST', { kind: 'tap', x: 0.1, y: 0.1 })).status, 200);

  // Local Stop: the companion reports it; phone sessions end and input is refused, even while still connected.
  const viewer2 = new WebSocket(`${wsOrigin}/api/bots/__desktop/screen?mode=control`, ['binary'], { headers: { cookie: own } });
  sockets.add(viewer2);
  await once(viewer2, 'open');
  const closed2 = once(viewer2, 'close');
  mac.ws.send(JSON.stringify({ event: 'stopped', reason: 'local' }));
  assert.equal((await closed2)[0], 4403);
  assert.equal(nativeLocal.haltState('a')?.by, 'mac');
  const refused = await call('/input', own, 'POST', { kind: 'tap', x: 0.1, y: 0.1 });
  assert.equal(refused.status, 409);
  assert.match((await refused.json()).error, /stopped on your Mac/);
  // Phone Stop is always accepted (never rate limited), even now.
  assert.equal((await call('/stop', own, 'POST')).status, 200);
  assert.ok(auditRows('a').some(r => r.action === 'local_stop'));
  assert.ok(auditRows('a').some(r => r.action === 'stop' && r.device_name === 'Alex iPhone'));
  mac.ws.close();
  await waitFor(() => !nativeLocal.companionConnected('a'));
  nativeLocal.clearHalt('a');
});

test('input, opening and session starts are rate limited per device with clear 429 errors', async () => {
  const mac = await connectMac();
  const phone = await linkPhone();
  const own = jar(phone.session, phone.deviceCookie);
  for (let i = 0; i < MAC_LIMITS.open.device; i++) assert.equal((await call('/open-app', own, 'POST', { app: 'Notes' })).status, 200);
  const limited = await call('/open-app', own, 'POST', { app: 'Notes' });
  assert.equal(limited.status, 429);
  const body = await limited.json();
  assert.equal(body.code, 'rate_limited');
  assert.match(body.error, /Too many apps or pages opened\. Try again in \d+ seconds?\./);
  assert.ok(auditRows('a').some(r => r.action === 'open_app' && r.result === 'limited'));
  resetMacRateLimits();
  let last = 200;
  for (let i = 0; i <= MAC_LIMITS.input.device && last === 200; i++) last = (await call('/input', own, 'POST', { kind: 'scroll', x: 0.5, y: 0.5, dy: 1 })).status;
  assert.equal(last, 429);
  mac.ws.close();
  await waitFor(() => !nativeLocal.companionConnected('a'));
});

test('audit rows name the device and action, never typed text, URLs paths, codes or tokens', async () => {
  db.prepare('DELETE FROM mac_control_audit').run();
  const mac = await connectMac();
  const phone = await linkPhone('Work iPhone');
  const own = jar(phone.session, phone.deviceCookie);
  await call('/input', own, 'POST', { kind: 'text', text: 'my secret password 12345' });
  await call('/input', own, 'POST', { kind: 'key', keys: 'cmd+v' });
  await call('/open-url', own, 'POST', { url: 'https://bank.example.com/account?session=topsecret' });
  const rows = auditRows('a');
  const dump = JSON.stringify(rows);
  for (const secret of ['my secret password', '12345', 'cmd+v', 'topsecret', '/account', phone.token, phone.link.code, phone.link.code.replace('-', ''), phone.deviceCookie.split('=')[1], phone.session.split('=')[1]]) {
    assert.ok(!dump.includes(secret), `audit must not contain ${secret}`);
  }
  assert.ok(rows.some(r => r.action === 'link_create'));
  assert.ok(rows.some(r => r.action === 'link_exchange' && r.result === 'ok' && r.device_name === 'Work iPhone'));
  assert.ok(rows.some(r => r.action === 'input' && r.detail === 'remote input'));
  assert.ok(rows.some(r => r.action === 'open_url' && r.detail === 'bank.example.com'));
  const shown = await (await call('/audit', sessionA)).json();
  assert.ok(shown.entries.length >= 4 && shown.entries.every((e: any) => !('user_id' in e)));
  mac.ws.close();
  await waitFor(() => !nativeLocal.companionConnected('a'));
});

test('the Mac runs Claude Code or Codex for Swarm over a bridge it gets through its own connection; runs stream back', async () => {
  const mac = await connectMac();
  const phone = await linkPhone();
  const own = jar(phone.session, phone.deviceCookie);
  const cli = await (await call('/cli', own)).json();
  assert.equal(cli.mac.claude.plan, 'Claude Max');
  assert.equal((await call('/cli/login', own, 'POST', { provider: 'claude' })).status, 200);
  assert.equal(mac.messages.find(m => m.method === 'cli.login').params.provider, 'claude');
  assert.equal((await call('/cli/login', own, 'POST', { provider: 'bash' })).status, 400);

  assert.equal((await call('/cli', own, 'POST', { enabled: true })).status, 200);
  await waitFor(() => mac.messages.some(m => m.event === 'cli-bridge' && typeof m.token === 'string'));
  const offer = mac.messages.find(m => m.event === 'cli-bridge' && typeof m.token === 'string');
  assert.equal(offer.server, 'https://swarm.test');
  // Stand in for the bridge the companion starts in-process.
  const bridge = new WebSocket(`${wsOrigin}/api/cli-bridge`);
  sockets.add(bridge);
  await once(bridge, 'open');
  bridge.send(JSON.stringify({ type: 'hello', version: 1, token: offer.token, device: 'Studio Mac', nativeMcp: true, noGenerationDeadline: true, codexExecOnly: true }));
  bridge.on('message', raw => {
    const msg = JSON.parse(String(raw));
    if (msg.method === 'status') bridge.send(JSON.stringify({ id: msg.id, type: 'result', result: { claude: { installed: true, authenticated: true, subscription: true }, codex: { installed: false, authenticated: false, subscription: false } } }));
    if (msg.method === 'generate') {
      bridge.send(JSON.stringify({ id: msg.id, type: 'delta', text: 'Opening Notes' }));
      bridge.send(JSON.stringify({ id: msg.id, type: 'delta', text: 'Opening Notes on your Mac' }));
      bridge.send(JSON.stringify({ id: msg.id, type: 'result', result: { text: 'Done on your Mac.' } }));
    }
  });
  await waitFor(() => (db.prepare('SELECT expires_at FROM cli_pairings WHERE user_id=?').get('a') as any)?.expires_at === null);
  const deltas: string[] = [];
  const result = await withUsage({ userId: 'a', botId: 'bot-a' }, () => cliRequest('a', 'generate', { provider: 'claude', prompt: 'hi' }, 0, undefined, undefined, e => { if (e.type === 'delta') deltas.push(e.text); }));
  assert.deepEqual(deltas, ['Opening Notes', 'Opening Notes on your Mac']);
  assert.equal(result.text, 'Done on your Mac.');
  const status = await (await call('/status', own)).json();
  assert.equal(status.cli.onMac, true);
  assert.equal(status.cli.connected, true);

  // Reconnecting the Mac hands it a fresh pairing automatically.
  mac.messages.length = 0;
  mac.ws.close();
  await waitFor(() => !nativeLocal.companionConnected('a'));
  const again = await startCompanion(mac.token);
  await waitFor(() => again.messages.some(m => m.event === 'cli-bridge' && typeof m.token === 'string'));
  assert.equal((await call('/cli', own, 'POST', { enabled: false })).status, 200);
  await waitFor(() => again.messages.some(m => m.event === 'cli-bridge' && m.stop === true));
  assert.equal(db.prepare('SELECT 1 FROM cli_pairings WHERE user_id=?').get('a'), undefined);
  again.ws.close();
  await waitFor(() => !nativeLocal.companionConnected('a'));
});

test('offline Mac: actions wait briefly then fail clearly, or use the cloud computer if the user chose that', async () => {
  const mac = await connectMac();
  mac.ws.close();
  await waitFor(() => !nativeLocal.companionConnected('a'));
  setMacPreferences('a', { offlinePolicy: 'wait' });
  const started = Date.now();
  await assert.rejects(withUsage({ userId: 'a', botId: 'bot-a' }, async () => (await computers.screen('a', 'bot-a')).screenshot()), /Mac is offline/);
  const waited = Date.now() - started;
  assert.ok(waited >= 250 && waited < 5000, `bounded wait (${waited} ms), nothing hangs`);
  const phone = await (await call('/status', sessionA)).json();
  assert.equal(phone.mac.online, false);
  assert.equal(phone.offlinePolicy, 'wait');
  setMacPreferences('a', { offlinePolicy: 'cloud' });
  assert.equal(withUsage({ userId: 'a', botId: 'bot-a' }, () => computers.kind), 'cloudvm', 'actions use the cloud computer while the Mac is offline');
  assert.equal(computers.state('a').provider, 'local', 'status still shows the Mac');
  const set = await call('/preferences', sessionA, 'PUT', { offlinePolicy: 'nope' });
  assert.equal(set.status, 400);
  assert.equal((await call('/preferences', sessionA, 'PUT', { offlinePolicy: 'wait' })).status, 200);
  assert.equal(getLive('bot-a').isRunning, false);
});

test('through the real app router, only the code exchange is reachable signed out; everything else needs a session', async () => {
  const { api } = await import('../server/src/routes.js');
  const full = new Hono().route('/api', api);
  const post = (url: string, body: unknown, cookie?: string) => full.request(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
  const mac = await connectMac();
  const created = await (await call('/link', sessionA, 'POST')).json();
  for (const url of ['/api/mac/status', '/api/mac/devices', '/api/mac/audit', '/api/mac/apps']) assert.equal((await full.request(url)).status, 401, url);
  assert.equal((await post('/api/mac/link', {})).status, 401);
  const res = await post('/api/mac/link/exchange', { code: created.code, name: 'Router iPhone', kind: 'phone' });
  assert.equal(res.status, 200, await res.clone().text());
  const session = cookieOf(res, 'swarm_session')!, device = cookieOf(res, 'swarm_device')!;
  assert.equal((await full.request('/api/mac/status', { headers: { cookie: jar(session, device) } })).status, 200);
  // The session issued by a link is a normal session for the same account (the phone then runs the whole app).
  assert.equal((await (await full.request('/api/auth/me', { headers: { cookie: session } })).json()).user?.id ?? null, 'a');
  mac.ws.close();
  await waitFor(() => !nativeLocal.companionConnected('a'));
});

test('phone task starts need a submission ID; a repeat with the same ID enqueues once and a conflicting reuse is rejected', async () => {
  const mac = await connectMac();
  const phone = await linkPhone('Retry iPhone');
  const own = jar(phone.session, phone.deviceCookie);
  const text = 'Summarize my downloads folder';
  const jobs = () => (db.prepare("SELECT COUNT(*) n FROM agent_jobs WHERE bot_id='bot-a' AND json_extract(trigger,'$.text')=?").get(text) as any).n;
  const messages = () => (db.prepare("SELECT COUNT(*) n FROM rows WHERE bot_id='bot-a' AND kind='message' AND json_extract(body,'$.text')=?").get(text) as any).n;
  const starts = () => auditRows('a').filter(r => r.action === 'run_start' && r.result === 'ok').length;
  const startsBefore = starts();

  for (const submissionId of [undefined, '', 'has space', 'x'.repeat(129), 42]) {
    const res = await call('/runs', own, 'POST', { botId: 'bot-a', text, submissionId });
    assert.equal(res.status, 400, String(submissionId));
    assert.equal((await res.json()).code, 'invalid_submission');
  }
  assert.equal(jobs(), 0);

  const first = await call('/runs', own, 'POST', { botId: 'bot-a', text, submissionId: 'run_0123456789abcdef' });
  assert.equal(first.status, 200, await first.clone().text());
  const a = await first.json();
  assert.equal(a.replayed, false);
  assert.equal(a.jobIds.length, 1);
  // The phone retries the same tap (lost response, timeout): same ID, same text.
  const retry = await call('/runs', own, 'POST', { botId: 'bot-a', text, submissionId: 'run_0123456789abcdef' });
  assert.equal(retry.status, 200);
  const b = await retry.json();
  assert.equal(b.replayed, true);
  assert.deepEqual(b.jobIds, a.jobIds, 'the retry returns the original job');
  assert.equal(jobs(), 1, 'enqueued once');
  assert.equal(messages(), 1, 'one message in the conversation');
  assert.equal(starts() - startsBefore, 1, 'one run_start audit row');

  // Reusing the ID for different text is refused, and nothing is enqueued.
  const conflict = await call('/runs', own, 'POST', { botId: 'bot-a', text: 'Delete my downloads folder', submissionId: 'run_0123456789abcdef' });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).code, 'submission_conflict');
  assert.equal((db.prepare("SELECT COUNT(*) n FROM agent_jobs WHERE bot_id='bot-a' AND json_extract(trigger,'$.text')='Delete my downloads folder'").get() as any).n, 0);
  assert.equal(starts() - startsBefore, 1);

  // A new tap is a new ID and a new task.
  const next = await call('/runs', own, 'POST', { botId: 'bot-a', text, submissionId: 'run_fedcba9876543210' });
  assert.equal(next.status, 200);
  assert.equal((await next.json()).replayed, false);
  assert.equal(jobs(), 2);
  assert.equal((await call('/runs/bot-a/stop', own, 'POST')).status, 200);
  mac.ws.close();
  await waitFor(() => !nativeLocal.companionConnected('a'));
});

/** Every route on /api/mac. Relay routes act on the Mac and need the account's own linked device. */
const RELAY_ROUTES: { method: string; path: string; url: string; body?: unknown; ok: number }[] = [
  { method: 'GET', path: '/apps', url: '/apps', ok: 200 },
  { method: 'POST', path: '/open-app', url: '/open-app', body: { app: 'Notes' }, ok: 200 },
  { method: 'POST', path: '/open-url', url: '/open-url', body: { url: 'https://example.com/' }, ok: 200 },
  { method: 'POST', path: '/input', url: '/input', body: { kind: 'tap', x: 0.5, y: 0.5 }, ok: 200 },
  { method: 'GET', path: '/runs', url: '/runs', ok: 200 },
  { method: 'POST', path: '/runs', url: '/runs', body: { botId: 'bot-a', text: 'Check the authz table', submissionId: 'run_authz_table' }, ok: 200 },
  { method: 'POST', path: '/runs/:botId/stop', url: '/runs/bot-a/stop', ok: 200 },
  { method: 'GET', path: '/cli', url: '/cli', ok: 200 },
  { method: 'POST', path: '/cli', url: '/cli', body: { enabled: false }, ok: 200 },
  { method: 'POST', path: '/cli/login', url: '/cli/login', body: { provider: 'claude' }, ok: 200 },
  { method: 'POST', path: '/takeover/done', url: '/takeover/done', ok: 200 },
  // Last: Stop halts the Mac until it reconnects.
  { method: 'POST', path: '/stop', url: '/stop', ok: 200 },
];
/** Session-only routes: linking, the device list, the audit log, preferences and status. None acts on the Mac. */
const SESSION_ROUTES = ['POST /link', 'DELETE /link', 'GET /devices', 'POST /devices', 'DELETE /devices/:id', 'GET /audit', 'PUT /preferences', 'GET /status'];
const PUBLIC_ROUTES = ['POST /link/exchange'];

/** Open the full-desktop viewer socket; resolves to the HTTP status and refusal reason, or 101 when it opened. */
function openViewer(cookie: string | null, mode: 'watch' | 'control') {
  return new Promise<{ status: number; refused?: string; ws?: WebSocket }>((resolve, reject) => {
    const ws = new WebSocket(`${wsOrigin}/api/bots/__desktop/screen?mode=${mode}`, ['binary'], { headers: cookie ? { cookie } : {} });
    sockets.add(ws);
    ws.once('open', () => resolve({ status: 101, ws }));
    ws.once('unexpected-response', (_req, res) => { resolve({ status: res.statusCode ?? 0, refused: res.headers['x-swarm-refused'] as string | undefined }); res.resume(); ws.terminate(); });
    ws.once('error', e => { if (!/Unexpected server response/.test(String(e.message))) reject(e); });
  });
}

test('every relay route and the desktop socket need a session plus the account\'s own unrevoked device', async () => {
  // The table covers every route registered on /api/mac: a new route fails here until it is classified.
  const registered = new Set(macControlApi.routes.filter(r => r.method !== 'ALL').map(r => `${r.method} ${r.path}`));
  assert.deepEqual([...registered].sort(), [...RELAY_ROUTES.map(r => `${r.method} ${r.path}`), ...SESSION_ROUTES, ...PUBLIC_ROUTES].sort());

  const mac = await connectMac();
  const own = await linkPhone('Own iPhone');
  const gone = await linkPhone('Old iPhone');
  assert.equal((await call(`/devices/${gone.device.id}`, sessionA, 'DELETE')).status, 200);
  await new Promise(r => setTimeout(r, 50));
  mac.messages.length = 0;
  const jobsBefore = (db.prepare("SELECT COUNT(*) n FROM agent_jobs WHERE bot_id='bot-a'").get() as any).n;

  const denied: { name: string; cookie: string | null; status: number; code?: string }[] = [
    { name: 'no session', cookie: null, status: 401 },
    { name: 'device cookie without a session', cookie: own.deviceCookie, status: 401 },
    { name: 'session, no device cookie', cookie: sessionA, status: 403, code: 'device_required' },
    { name: 'session, made-up device cookie', cookie: jar(sessionA, 'swarm_device=swd_notarealcredential'), status: 403, code: 'device_required' },
    { name: 'device cookie from another account', cookie: jar(sessionB, own.deviceCookie), status: 403, code: 'wrong_account' },
    { name: 'revoked device', cookie: jar(sessionA, gone.deviceCookie), status: 403, code: 'device_revoked' },
  ];
  for (const route of RELAY_ROUTES) {
    for (const who of denied) {
      const res = await call(route.url, who.cookie, route.method, route.body);
      assert.equal(res.status, who.status, `${route.method} ${route.url}: ${who.name}`);
      if (who.code) assert.equal((await res.json()).code, who.code, `${route.method} ${route.url}: ${who.name}`);
    }
  }
  for (const mode of ['watch', 'control'] as const) {
    for (const who of denied) {
      const res = await openViewer(who.cookie, mode);
      assert.equal(res.status, who.status, `desktop ${mode}: ${who.name}`);
      if (who.code) assert.equal(res.refused, who.code, `desktop ${mode}: ${who.name}`);
    }
  }
  // Nothing refused reached the Mac: no RPC, no event, no task, no Stop.
  assert.deepEqual(mac.messages, []);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM agent_jobs WHERE bot_id='bot-a'").get() as any).n, jobsBefore);
  assert.equal(nativeLocal.haltState('a'), null);

  // Only the account's own device gets through.
  const ownCookie = jar(own.session, own.deviceCookie);
  for (const mode of ['watch', 'control'] as const) {
    const res = await openViewer(ownCookie, mode);
    assert.equal(res.status, 101, `desktop ${mode}: own device`);
    const closed = once(res.ws!, 'close');
    res.ws!.close();
    await closed;
  }
  for (const route of RELAY_ROUTES) {
    const res = await call(route.url, ownCookie, route.method, route.body);
    assert.equal(res.status, route.ok, `${route.method} ${route.url}: own device, ${await res.clone().text()}`);
  }
  await waitFor(() => ['list_apps', 'open_app', 'open', 'click', 'cli.status', 'cli.login'].every(method => mac.messages.some(m => m.method === method)) && mac.messages.some(m => m.event === 'halt'));
  mac.ws.close();
  await waitFor(() => !nativeLocal.companionConnected('a'));
  nativeLocal.clearHalt('a');
});

test('session-only routes (status, link, devices, audit, preferences) never act on the Mac', async () => {
  const mac = await connectMac();
  const phone = await linkPhone('Status iPhone');
  const ownCookie = jar(phone.session, phone.deviceCookie);
  // GET /status is session-only by design: it reports, and only says linked for the account's own device.
  assert.equal((await call('/status', null)).status, 401);
  assert.equal((await (await call('/status', sessionA)).json()).linked, false);
  assert.equal((await (await call('/status', jar(sessionB, phone.deviceCookie))).json()).linked, false);
  assert.equal((await (await call('/status', ownCookie)).json()).linked, true);
  await new Promise(r => setTimeout(r, 50));
  mac.messages.length = 0;
  const jobsBefore = (db.prepare('SELECT COUNT(*) n FROM agent_jobs').get() as any).n;

  for (const cookie of [sessionA, ownCookie]) {
    assert.equal((await call('/status', cookie)).status, 200);
    assert.equal((await call('/devices', cookie)).status, 200);
    assert.equal((await call('/audit', cookie)).status, 200);
    assert.equal((await call('/preferences', cookie, 'PUT', { offlinePolicy: 'wait' })).status, 200);
    assert.equal((await call('/link', cookie, 'POST')).status, 200);
    assert.equal((await call('/link', cookie, 'DELETE')).status, 200);
  }
  // Pairing the signed-in browser and unlinking a device change who may control the Mac, not the Mac itself.
  const paired = await call('/devices', sessionA, 'POST', { confirm: true, name: 'Desk browser', kind: 'web' });
  assert.equal(paired.status, 200);
  assert.equal((await call(`/devices/${(await paired.json()).device.id}`, sessionA, 'DELETE')).status, 200);
  assert.equal((await call(`/devices/${phone.device.id}`, sessionA, 'DELETE')).status, 200);
  await new Promise(r => setTimeout(r, 50));

  // At most the "controlled by" indicator is refreshed; never an RPC, a Stop, a CLI bridge change or a task.
  assert.deepEqual(mac.messages.filter(m => typeof m.id === 'number' || m.method), [], 'no RPC to the Mac');
  assert.deepEqual(mac.messages.filter(m => m.event !== 'controller'), [], 'no event other than the controller indicator');
  assert.equal((db.prepare('SELECT COUNT(*) n FROM agent_jobs').get() as any).n, jobsBefore, 'no task started');
  assert.equal(nativeLocal.haltState('a'), null);
  mac.ws.close();
  await waitFor(() => !nativeLocal.companionConnected('a'));
});

const inventory = (cookie: string | null, suffix = '', method = 'GET', body?: unknown) => app.request(`/api/computers${suffix}`, {
  method, headers: { ...(cookie ? { cookie } : {}), 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

test('shared computer inventory is account scoped; selection preserves consent and rejects stale actions', async () => {
  const { localAccess, localGrant } = await import('../server/src/computers/local-access.js');
  assert.equal((await inventory(null)).status, 401);
  const mac = await connectMac();
  const phone = await linkPhone('Selection iPhone');
  const phoneCookie = jar(phone.session, phone.deviceCookie);
  const hash = nativeLocal.pairingHashOf('a');
  const initial = await (await inventory(phoneCookie)).json();
  assert.deepEqual(initial.cloud.screens.map((s: any) => s.botId), ['bot-a']);
  const other = await (await inventory(sessionB)).json();
  assert.deepEqual(other.cloud.screens.map((s: any) => s.botId), ['bot-b']);
  assert.equal(other.mac.available, false);
  assert.equal((await inventory(sessionB, '/selection', 'PUT', { computer: 'mac', revision: other.revision, userId: 'a' })).status, 409);
  const screen = await computers.screen('a', 'bot-a');
  let res = await inventory(phoneCookie, '/selection', 'PUT', { computer: 'cloud', revision: initial.revision });
  assert.equal(res.status, 200);
  assert.equal(localAccess('a').enabled, false);
  assert.equal(localGrant('a').granted, true);
  assert.equal(localGrant('a').name, 'Studio Mac');
  assert.equal(nativeLocal.pairingHashOf('a'), hash);
  assert.equal(nativeLocal.companionConnected('a'), true);
  const localStatus = await (await app.request('/api/computer/local', { headers: { cookie: phoneCookie } })).json();
  assert.deepEqual([localStatus.granted, localStatus.enabled, localStatus.selected], [true, true, 'cloud']);
  const macStatus = await (await call('/status', phoneCookie)).json();
  assert.deepEqual([macStatus.granted, macStatus.enabled, macStatus.selected], [true, true, 'cloud']);
  assert.equal(nativeLocal.haltState('a'), null);
  assert.equal((await call('/apps', phoneCookie)).status, 200, 'the paired phone still reaches the Mac');
  assert.throws(() => screen.click({ x: 1, y: 1 }), /selected computer changed/);
  assert.equal((await inventory(phoneCookie, '/selection', 'PUT', { computer: 'mac', revision: initial.revision })).status, 409);
  res = await inventory(phoneCookie, '/selection', 'PUT', { computer: 'mac', revision: localAccess('a').revision });
  assert.equal(res.status, 200);
  assert.equal((await computers.refresh('a')).executionTarget, 'mac');
  assert.equal(nativeLocal.pairingHashOf('a'), hash);
  assert.equal(nativeLocal.companionConnected('a'), true);
  assert.equal(nativeLocal.haltState('a'), null);
  assert.equal(db.prepare('SELECT 1 FROM mac_control_halts WHERE user_id=?').get('a'), undefined);
  assert.ok(!mac.messages.some(m => m.event === 'halt'));
  const restored = await (await app.request('/api/computer/local', { headers: { cookie: phoneCookie } })).json();
  assert.deepEqual([restored.granted, restored.enabled, restored.selected], [true, true, 'mac']);
  nativeLocal.halt('a', { by: 'mac', name: 'Studio Mac', at: Date.now() });
  assert.ok(db.prepare('SELECT 1 FROM mac_control_halts WHERE user_id=?').get('a'), 'Stop survives process restart');
  await inventory(phoneCookie, '/selection', 'PUT', { computer: 'cloud', revision: localAccess('a').revision });
  assert.equal((await inventory(phoneCookie, '/selection', 'PUT', { computer: 'mac', revision: localAccess('a').revision })).status, 409);
  assert.ok(auditRows('a').some(r => r.action === 'computer_select' && r.result === 'ok'));
  mac.ws.close(); await waitFor(() => !nativeLocal.companionConnected('a'));
});

test('remote control off blocks relay and both viewers immediately, but not agent tools or Stop', async () => {
  const mac = await connectMac();
  const phone = await linkPhone(); const cookie = jar(phone.session, phone.deviceCookie);
  const watch = await openViewer(cookie, 'watch'), control = await openViewer(cookie, 'control');
  const closed = [once(watch.ws!, 'close'), once(control.ws!, 'close')];
  mac.ws.send(JSON.stringify({ type: 'remote-control', allowed: false }));
  await waitFor(() => !nativeLocal.remoteControlAllowed('a'));
  for (const promise of closed) { const [code, reason] = await promise; assert.equal(code, 4403); assert.match(String(reason), /Remote control is off/); }
  const status = await (await call('/status', cookie)).json(); assert.equal(status.remoteControl, false);
  for (const [url, body] of [['/input', { kind: 'tap', x: 0.5, y: 0.5 }], ['/open-app', { app: 'Notes' }], ['/open-url', { url: 'https://example.test' }], ['/runs', { botId: 'bot-a', text: 'Hello', submissionId: 'remote_off_run' }]] as const) {
    const res = await call(url, cookie, 'POST', body); assert.equal(res.status, 409, url); assert.equal((await res.json()).error, 'remote_off');
  }
  for (const mode of ['watch', 'control'] as const) { const result = await openViewer(cookie, mode); const [code] = await once(result.ws!, 'close'); assert.equal(code, 4403); }
  const screen = await nativeLocal.localProvider.screen('a', 'bot-a');
  await screen.click({ x: 12, y: 34 });
  assert.ok(mac.messages.some(m => m.method === 'click'), 'agent chat actions remain available');
  for (let i = 0; i < 5; i++) assert.equal((await call('/stop', cookie, 'POST')).status, 200, 'Stop is never limited');
  mac.ws.close(); await waitFor(() => !nativeLocal.companionConnected('a'));
  const reconnect = await startCompanion(mac.token, { remoteControl: false, resume: false });
  assert.equal(nativeLocal.remoteControlAllowed('a'), false); assert.ok(nativeLocal.haltState('a'), 'automatic reconnect never clears Stop');
  reconnect.ws.close(); await waitFor(() => !nativeLocal.companionConnected('a'));
});

test('Mac hand back resumes only own waiting Mac Bots; needs-you includes and then removes takeover', async () => {
  const { appendRow, getRow } = await import('../server/src/store.js');
  const { registerTakeoverWaiter, releaseTakeoverWaiter } = await import('../server/src/agent/takeover.js');
  const { needsYou } = await import('../server/src/routes-attention.js');
  const mac = await connectMac(), phone = await linkPhone(); const cookie = jar(phone.session, phone.deviceCookie);
  const add = (botId: string, computer: 'mac' | 'cloud') => appendRow(botId, 'card', { type: 'card', card: 'takeover', botId, computer, reason: 'Please review my screen', status: 'waiting' });
  const own = add('bot-a', 'mac'), cloud = add('bot-a', 'cloud'), other = add('bot-b', 'mac');
  let resumed = 0; registerTakeoverWaiter('bot-a', own.seq, () => resumed++);
  assert.ok(needsYou('a').some(i => i.type === 'takeover' && i.seq === own.seq));
  assert.ok(needsYou('a').every(i => i.botId !== 'bot-b'));
  const result = await (await call('/takeover/done', cookie, 'POST')).json();
  assert.deepEqual(result.resumed, [{ id: 'bot-a', name: 'Bot a' }]); assert.equal(resumed, 1);
  assert.equal((getRow('bot-a', cloud.seq)!.body as any).status, 'waiting');
  assert.equal((getRow('bot-b', other.seq)!.body as any).status, 'waiting');
  assert.ok(!needsYou('a').some(i => i.type === 'takeover' && i.seq === own.seq));
  assert.deepEqual((await (await call('/takeover/done', cookie, 'POST')).json()).resumed, []);
  releaseTakeoverWaiter('bot-a', own.seq);
  mac.ws.close(); await waitFor(() => !nativeLocal.companionConnected('a'));
});

test('inventory approvals keep their original computer, fold mirrors and exclude other accounts and resolved cards', async () => {
  const { appendRow } = await import('../server/src/store.js');
  const { selectLocalComputer } = await import('../server/src/computers/local-access.js');
  for (const [id, botId, computer, status] of [['inventory-mac', 'bot-a', 'mac', 'pending'], ['inventory-cloud', 'bot-a', 'cloud', 'pending'], ['inventory-other', 'bot-b', 'mac', 'pending'], ['inventory-done', 'bot-a', 'mac', 'allowed']] as const) {
    const row = appendRow(botId, 'card', { type: 'card', card: 'approval', computer, approvalId: id, tool: 'shell', title: 'Review action', args: {}, status: status === 'allowed' ? 'allowed' : 'pending' });
    db.prepare('INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at) VALUES (?,?,?,?,?,?,?)').run(id, botId, row.seq, id, 'mac-risk:shell', status, Date.now());
  }
  selectLocalComputer('a', false);
  const result = await (await inventory(sessionA)).json();
  assert.deepEqual(result.approvals.filter((a: any) => a.row.body.approvalId.startsWith('inventory-')).map((a: any) => [a.row.body.approvalId, a.computer]).sort(), [['inventory-cloud', 'cloud'], ['inventory-mac', 'mac']]);
  for (const cookie of [null, sessionB]) {
    const code = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`${wsOrigin}/api/bots/bot-a/screen?mode=control&computer=cloud`, { headers: cookie ? { cookie } : {} });
      sockets.add(ws); ws.on('unexpected-response', (_req, res) => { resolve(res.statusCode!); res.resume(); ws.terminate(); }); ws.on('error', () => {}); ws.on('open', () => reject(new Error('Cross-account screen opened')));
    });
    assert.equal(code, 401, 'existing screen route refuses both unsigned and other-account access');
  }
});
