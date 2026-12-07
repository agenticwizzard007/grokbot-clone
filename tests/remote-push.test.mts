// S28 (PAR-58): remote push for needs-you items, with the fake sender only.
//   node --import tsx --test tests/remote-push.test.mts
// - one push per needs-you item per device, none after the item is resolved
// - registration rejects another account's token (MPR-33.3); tenant isolation
// - remote_push off (the default): no sends, no rows, and the routes answer exactly as main does
// - log records what it would send and sends nothing; no sender means nothing is sent or recorded
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, it, mock } from 'node:test';
import { Hono } from 'hono';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-s28-'));
Object.assign(process.env, { SWARM_ROLE: 'standalone', DB_PATH: path.join(temp, 'test.db'), FILES_DIR: path.join(temp, 'files'), SESSION_SECRET: 's28-secret', COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '', DIRECT_API_KEY: '', OPENROUTER_API_KEY: '', INKBOX_TUNNEL: '0' });
process.env.SWARM_FLAG_REMOTE_PUSH = 'off';
mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network request in S28 tests'); });
after(() => fs.rmSync(temp, { recursive: true, force: true }));

const root = path.resolve(import.meta.dirname, '..');
const { seedHelpers } = await import('./fixtures/parity-scenarios/helpers.mts');
const h = await seedHelpers();
const { FLAGS, flagMode, setOverride } = await import('../server/src/lib/flags.js');
const { needsYou } = await import('../server/src/routes-attention.js');
const devices = await import('../server/src/push/devices.js');
const { pushPassFor, tickRemotePush, remotePushOffEverywhere, MAX_PER_PASS } = await import('../server/src/push/dispatch.js');
const { FakePushSender, setPushSender, activePushSender, pushMessageFor, collapseIdFor } = await import('../server/src/push/sender.js');
const { tickProactive, settleProactive } = await import('../server/src/proactive.js');
const { api } = await import('../server/src/routes.js');
const app = new Hono().route('/api', api);

const tokenA = 'a1'.repeat(32);
const tokenA2 = 'a2'.repeat(32);
const tokenB = 'b1'.repeat(32);
const alice = await h.createUser({ id: 'push-alice', email: 'alice@example.test', name: 'Alice Demo' });
const bob = await h.createUser({ id: 'push-bob', email: 'bob@example.test', name: 'Bob Demo' });
const aliceBot = h.createBot(alice.userId, { name: 'Alice Bot', isPrimary: true });
h.activateBot(aliceBot.id);
const bobBot = h.createBot(bob.userId, { name: 'Bob Bot', isPrimary: true });
h.activateBot(bobBot.id);

const cookie = (u: { session: string }) => `swarm_session=${u.session}`;
const call = (u: { session: string } | null, method: string, url: string, body?: unknown) => app.request(`/api${url}`, {
  method,
  headers: { ...(u ? { Cookie: cookie(u) } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const question = (botId: string, text: string) => h.appendRow(botId, 'card', { type: 'card', card: 'question', jobId: `job_${text.length}`, question: text, options: ['Yes', 'No'], status: 'pending' } as any);
const resolve = (botId: string, seq: number) => h.db.prepare("UPDATE rows SET body=json_set(body,'$.status','answered') WHERE bot_id=? AND seq=?").run(botId, seq);
const rows = (table: string) => (h.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const resolveAllPending = () => h.db.prepare("UPDATE rows SET body=json_set(body,'$.status','answered') WHERE kind='card' AND json_extract(body,'$.status')='pending'").run();
const clearPush = () => { h.db.prepare('DELETE FROM push_sent').run(); h.db.prepare('DELETE FROM push_devices').run(); };

beforeEach(() => {
  for (const u of [alice, bob]) setOverride(u.userId, 'remote_push', null);
  setPushSender(null);
  resolveAllPending();
  clearPush();
});

describe('remote_push flag', () => {
  it('explicit off is respected and startup is required to install a sender', () => {
    assert.equal(flagMode('remote_push'), 'off');
    assert.equal(flagMode('remote_push', alice.userId), 'off');
    assert.equal(activePushSender(), null, 'startup has not installed a sender');
  });
});

describe('off equals main', () => {
  it('registration routes answer exactly as an unknown API route does, and write nothing', async () => {
    const unknown = await call(alice, 'GET', '/push-route-that-never-existed');
    for (const [method, url, body] of [['GET', '/push/config'], ['POST', '/push/devices', { token: tokenA }], ['DELETE', '/push/devices', { token: tokenA }]] as const) {
      const res = await call(alice, method, url, body);
      assert.equal(res.status, unknown.status, `${method} ${url}`);
      assert.equal(await res.text(), await (await call(alice, 'GET', '/push-route-that-never-existed')).text());
    }
    assert.equal(unknown.status, 404);
    assert.equal(rows('push_devices'), 0);
    // Signed out stays 401, as for every session route on main.
    assert.equal((await call(null, 'POST', '/push/devices', { token: tokenA })).status, 401);
  });

  it('the pass reads nothing and sends nothing, even with a sender, a device row and a waiting item', async () => {
    const fake = new FakePushSender();
    setPushSender(fake);
    // A row left from a time the flag was on.
    devices.registerPushDevice(alice.userId, { token: tokenA }, Date.now() - 60_000);
    question(aliceBot.id, 'Off question?');
    assert.equal(remotePushOffEverywhere(), true);
    await tickRemotePush();
    assert.deepEqual(await pushPassFor(alice.userId), { sent: 0, logged: 0, skipped: 0, gone: 0 });
    tickProactive();
    await settleProactive();
    assert.equal(fake.sent.length, 0);
    assert.equal(rows('push_sent'), 0);
  });
});

describe('registration (flag on)', () => {
  beforeEach(() => { setOverride(alice.userId, 'remote_push', 'on'); setOverride(bob.userId, 'remote_push', 'on'); });

  it('config tells the app to register; register, refresh and unregister', async () => {
    const config = await call(alice, 'GET', '/push/config');
    assert.equal(config.status, 200);
    assert.equal((await config.json() as any).remotePush, 'on');
    const first = await call(alice, 'POST', '/push/devices', { token: tokenA.toUpperCase(), platform: 'ios', environment: 'sandbox' });
    assert.equal(first.status, 201);
    const text = JSON.stringify(await first.json());
    assert.ok(!text.toLowerCase().includes(tokenA), 'the token is never echoed back');
    assert.equal((await call(alice, 'POST', '/push/devices', { token: tokenA, environment: 'production' })).status, 200);
    const list = devices.pushDevices(alice.userId);
    assert.equal(list.length, 1);
    assert.equal(list[0].environment, 'production');
    assert.equal((await call(alice, 'DELETE', '/push/devices', { token: tokenA })).status, 200);
    assert.equal(devices.pushDevices(alice.userId).length, 0);
  });

  it('rejects malformed input', async () => {
    for (const body of [{ token: 'not-hex' }, { token: 'ab'.repeat(10) }, { token: tokenA, platform: 'android' }, { token: tokenA, environment: 'dev' }]) {
      assert.equal((await call(alice, 'POST', '/push/devices', body)).status, 400, JSON.stringify(body));
    }
    const res = await app.request('/api/push/devices', { method: 'POST', headers: { Cookie: cookie(alice), 'content-type': 'application/json' }, body: '[1]' });
    assert.equal(res.status, 400);
    assert.equal(rows('push_devices'), 0);
  });

  it("rejects another account's token (MPR-33.3) and leaves the owner's registration intact", async () => {
    assert.equal((await call(alice, 'POST', '/push/devices', { token: tokenA })).status, 201);
    const taken = await call(bob, 'POST', '/push/devices', { token: tokenA });
    assert.equal(taken.status, 409);
    assert.equal((await taken.json() as any).error, devices.TOKEN_TAKEN);
    assert.throws(() => devices.registerPushDevice(bob.userId, { token: tokenA }), (e: any) => e instanceof devices.PushRegistrationError && e.status === 409);
    // Bob cannot remove it either; it looks absent to him.
    assert.equal((await call(bob, 'DELETE', '/push/devices', { token: tokenA })).status, 404);
    assert.deepEqual(devices.pushDevices(alice.userId).map((d) => d.token), [tokenA]);
    assert.deepEqual(devices.pushDevices(bob.userId), []);
    // Once Alice unregisters, Bob can register the same phone.
    assert.equal((await call(alice, 'DELETE', '/push/devices', { token: tokenA })).status, 200);
    assert.equal((await call(bob, 'POST', '/push/devices', { token: tokenA })).status, 201);
  });

  it('off for one account while on for another: off account routes still fall through', async () => {
    setOverride(bob.userId, 'remote_push', 'off');
    assert.equal((await call(bob, 'POST', '/push/devices', { token: tokenB })).status, 404);
    assert.equal((await call(alice, 'POST', '/push/devices', { token: tokenA })).status, 201);
    assert.equal(devices.pushDevices(bob.userId).length, 0);
  });

  it('keeps at most MAX_DEVICES_PER_ACCOUNT devices per account', () => {
    for (let i = 0; i < devices.MAX_DEVICES_PER_ACCOUNT + 2; i++) devices.registerPushDevice(alice.userId, { token: i.toString(16).padStart(2, '0').repeat(32) }, Date.now() + i);
    assert.equal(devices.pushDevices(alice.userId).length, devices.MAX_DEVICES_PER_ACCOUNT);
  });
});

describe('sending with the fake sender (flag on)', () => {
  let fake: InstanceType<typeof FakePushSender>;
  beforeEach(() => {
    setOverride(alice.userId, 'remote_push', 'on');
    setOverride(bob.userId, 'remote_push', 'on');
    fake = new FakePushSender();
    setPushSender(fake);
  });

  it('one push per needs-you item, none after resolve', async () => {
    devices.registerPushDevice(alice.userId, { token: tokenA }, Date.now() - 60_000);
    const first = question(aliceBot.id, 'Which venue should I book?');
    const second = question(aliceBot.id, 'Send the draft to the team?');
    assert.equal(needsYou(alice.userId).length, 2);

    assert.equal((await pushPassFor(alice.userId)).sent, 2);
    assert.equal(fake.sent.length, 2);
    assert.deepEqual(new Set(fake.sent.map((s) => s.message.payload.needsYouItem)), new Set(needsYou(alice.userId).map((i) => i.id)));
    for (const s of fake.sent) {
      assert.equal(s.message.payload.aps.alert.title, 'Alice Bot needs you');
      assert.equal(s.message.payload.botId, aliceBot.id);
      assert.equal(typeof s.message.payload.seq, 'number');
    }

    // Later passes send nothing more for the same items.
    await pushPassFor(alice.userId);
    await pushPassFor(alice.userId);
    assert.equal(fake.sent.length, 2);

    // Resolved: nothing is sent for it, then or later.
    resolve(aliceBot.id, first.seq);
    resolve(aliceBot.id, second.seq);
    assert.equal(needsYou(alice.userId).length, 0);
    fake.clear();
    await pushPassFor(alice.userId);
    assert.equal(fake.sent.length, 0);

    // A new item gets exactly one.
    const third = question(aliceBot.id, 'Approve the budget?');
    await pushPassFor(alice.userId);
    await pushPassFor(alice.userId);
    assert.equal(fake.sent.length, 1);
    assert.equal(fake.sent[0].message.payload.needsYouItem, `question:${aliceBot.id}:${third.seq}`);
    // Resolved before the next pass: nothing.
    const fourth = question(aliceBot.id, 'Book the flight?');
    resolve(aliceBot.id, fourth.seq);
    await pushPassFor(alice.userId);
    assert.equal(fake.sent.length, 1);
  });

  it('runs on the one periodic pass (tickProactive), not a timer of its own', async () => {
    devices.registerPushDevice(alice.userId, { token: tokenA }, Date.now() - 60_000);
    question(aliceBot.id, 'From the tick?');
    assert.equal(remotePushOffEverywhere(), false);
    tickProactive();
    await settleProactive();
    assert.equal(fake.sent.length, 1);
    tickProactive();
    await settleProactive();
    assert.equal(fake.sent.length, 1);
  });

  it('each device of the account gets its one push', async () => {
    devices.registerPushDevice(alice.userId, { token: tokenA }, Date.now() - 60_000);
    devices.registerPushDevice(alice.userId, { token: tokenA2 }, Date.now() - 60_000);
    question(aliceBot.id, 'Two phones?');
    await pushPassFor(alice.userId);
    await pushPassFor(alice.userId);
    assert.equal(fake.sent.length, 2);
    assert.equal(new Set(fake.sent.map((s) => s.deviceId)).size, 2);
  });

  it('tenant isolation: an account only gets its own items on its own devices', async () => {
    devices.registerPushDevice(alice.userId, { token: tokenA }, Date.now() - 60_000);
    devices.registerPushDevice(bob.userId, { token: tokenB }, Date.now() - 60_000);
    question(aliceBot.id, 'For Alice only?');
    question(bobBot.id, 'For Bob only?');
    await tickRemotePush();
    assert.equal(fake.sent.length, 2);
    const byUser = Object.fromEntries(fake.sent.map((s) => [s.userId, s]));
    assert.equal(byUser[alice.userId].message.payload.botId, aliceBot.id);
    assert.equal(byUser[bob.userId].message.payload.botId, bobBot.id);
    const aliceDevice = devices.pushDevices(alice.userId)[0];
    assert.equal(byUser[alice.userId].deviceId, aliceDevice.id);
    assert.equal((h.db.prepare('SELECT COUNT(*) AS n FROM push_sent WHERE user_id=? AND device_id<>?').get(alice.userId, aliceDevice.id) as any).n, 0);
    // Bob off: Alice still gets hers, Bob gets nothing more.
    setOverride(bob.userId, 'remote_push', 'off');
    fake.clear();
    question(aliceBot.id, 'Second for Alice?');
    question(bobBot.id, 'Second for Bob?');
    await tickRemotePush();
    assert.deepEqual(fake.sent.map((s) => s.userId), [alice.userId]);
  });

  it('a tenant process refuses another account (assertTenant)', () => {
    const tenant = 'usr_pushtenant01';
    const script = `
      const devices = await import(${JSON.stringify(path.join(root, 'server/src/push/devices.ts'))});
      const { db } = await import(${JSON.stringify(path.join(root, 'server/src/db.ts'))});
      db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run('${tenant}','t@example.test','T',Date.now());
      devices.registerPushDevice('${tenant}', { token: '${tokenA}' });
      for (const fn of [() => devices.registerPushDevice('usr_otheraccount1', { token: '${tokenB}' }), () => devices.pushDevices('usr_otheraccount1'), () => devices.unregisterPushDevice('usr_otheraccount1', '${tokenA}')]) {
        try { fn(); console.log('NOT REFUSED'); } catch (e) { if (!/Tenant identity mismatch/.test(e.message)) console.log('WRONG ' + e.message); }
      }
      console.log('tenant push verified ' + devices.pushDevices('${tenant}').length);
    `;
    const manifest = path.join(temp, 'tenant-manifest.json');
    fs.writeFileSync(manifest, JSON.stringify({ tenantId: tenant, volumeId: 'test-volume' }));
    const env: Record<string, string | undefined> = { ...process.env, SWARM_ROLE: 'tenant', SWARM_TENANT_ID: tenant, SWARM_VOLUME_ID: 'test-volume',
      TENANT_MANIFEST_FILE: manifest, TENANT_DATA_KEY_FILE: path.join(temp, 'unused-key'), DB_PATH: path.join(temp, 'tenant.db'), FILES_DIR: path.join(temp, 'tenant-files') };
    for (const name of ['COMPOSIO_API_KEY', 'COMPOSIO_WEBHOOK_SECRET', 'FLY_API_TOKEN', 'DATABASE_URL', 'MIGRATION_DATABASE_URL', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'BACKUP_S3_ACCESS_KEY_ID', 'BACKUP_S3_SECRET_ACCESS_KEY', 'BACKUP_S3_SESSION_TOKEN', 'INKBOX_ADMIN_API_KEY', 'INKBOX_API_KEY', 'DIRECT_API_KEY', 'OPENROUTER_API_KEY', 'XAI_API_KEY', 'GOOGLE_CLIENT_SECRET', 'APPLE_PRIVATE_KEY']) delete env[name];
    const out = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { env: env as NodeJS.ProcessEnv, encoding: 'utf8', timeout: 30_000, cwd: root });
    assert.match(out, /tenant push verified 1/);
    assert.doesNotMatch(out, /NOT REFUSED|WRONG/);
  });

  it('items waiting before the device registered are not pushed; at most MAX_PER_PASS per pass', async () => {
    question(aliceBot.id, 'Old question?');
    devices.registerPushDevice(alice.userId, { token: tokenA }, Date.now() + 1);
    await new Promise((r) => setTimeout(r, 5));
    for (let i = 0; i < MAX_PER_PASS + 2; i++) question(aliceBot.id, `New question ${i}?`);
    const result = await pushPassFor(alice.userId);
    assert.equal(result.sent, MAX_PER_PASS);
    assert.equal(result.skipped, 3);
    await pushPassFor(alice.userId);
    assert.equal(fake.sent.length, MAX_PER_PASS);
    assert.ok(!fake.sent.some((s) => s.message.payload.aps.alert.body === 'Old question?'));
  });

  it('retry tries again next pass; a thrown send is never repeated; gone removes the device', async () => {
    devices.registerPushDevice(alice.userId, { token: tokenA }, Date.now() - 60_000);
    question(aliceBot.id, 'Retry me?');
    fake.outcome = () => 'retry';
    await pushPassFor(alice.userId);
    assert.equal(fake.sent.length, 0);
    fake.outcome = () => 'sent';
    await pushPassFor(alice.userId, Date.now() + 61_000);
    assert.equal(fake.sent.length, 1);

    let calls = 0;
    setPushSender({ name: 'throws', async send() { calls++; throw new Error('socket closed after write'); } });
    question(aliceBot.id, 'Uncertain?');
    await pushPassFor(alice.userId);
    await pushPassFor(alice.userId);
    assert.equal(calls, 1, 'an uncertain send is not replayed');

    setPushSender(fake);
    fake.outcome = () => 'gone';
    question(aliceBot.id, 'Gone?');
    assert.equal((await pushPassFor(alice.userId)).gone, 1);
    assert.equal(devices.pushDevices(alice.userId).length, 0);
    assert.equal((h.db.prepare('SELECT COUNT(*) AS n FROM push_sent WHERE user_id=?').get(alice.userId) as any).n, 0);
  });

  it('on without a sender: nothing is sent or recorded, so items get their push once a sender exists', async () => {
    setPushSender(null);
    devices.registerPushDevice(alice.userId, { token: tokenA }, Date.now() - 60_000);
    question(aliceBot.id, 'Waiting for a sender?');
    await pushPassFor(alice.userId);
    assert.equal(rows('push_sent'), 0);
    setPushSender(fake);
    await pushPassFor(alice.userId);
    assert.equal(fake.sent.length, 1);
  });

  it('log: records what it would send, sends nothing, one observation', async () => {
    setOverride(alice.userId, 'remote_push', 'log');
    devices.registerPushDevice(alice.userId, { token: tokenA }, Date.now() - 60_000);
    question(aliceBot.id, 'Log only?');
    const before = (h.db.prepare("SELECT COUNT(*) AS n FROM gate_observations WHERE flag='remote_push'").get() as any).n;
    assert.equal((await pushPassFor(alice.userId)).logged, 1);
    await pushPassFor(alice.userId);
    assert.equal(fake.sent.length, 0);
    const obs = h.db.prepare("SELECT decision, detail FROM gate_observations WHERE flag='remote_push'").all() as { decision: string; detail: string }[];
    assert.equal(obs.length - before, 1);
    assert.equal(obs.at(-1)!.decision, 'would_send');
    assert.ok(!obs.at(-1)!.detail.includes(tokenA), 'observations never hold the token');
  });
});

describe('payload', () => {
  it('redacts and shortens the lock screen text and carries the tap keys', () => {
    const msg = pushMessageFor({ id: 'question:bot_x:4', type: 'question', botId: 'bot_x', botName: 'Ops Bot', title: `Use key sk-ant-${'z'.repeat(30)} and ${'long '.repeat(40)}`, createdAt: 1, seq: 4 });
    assert.equal(msg.payload.aps.alert.title, 'Ops Bot needs you');
    assert.ok(msg.payload.aps.alert.body.length <= 140);
    assert.ok(!msg.payload.aps.alert.body.includes('zzzzzzzzzz'));
    assert.equal(msg.payload.aps['thread-id'], 'needs-you.bot_x');
    assert.deepEqual([msg.payload.needsYouItem, msg.payload.botId, msg.payload.type, msg.payload.seq], ['question:bot_x:4', 'bot_x', 'question', 4]);
    assert.equal(msg.collapseId, 'needs-you.question:bot_x:4');
    assert.ok(Buffer.byteLength(collapseIdFor('x'.repeat(300))) <= 64);
  });
});

describe('static checks', () => {
  const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
  it('one mount line in routes.ts and one tick line in proactive.ts', () => {
    assert.equal(read('server/src/routes.ts').split('\n').filter((l) => l.includes('push/routes.js')).length, 1);
    assert.equal(read('server/src/proactive.ts').split('\n').filter((l) => l.includes('push/dispatch.js')).length, 1);
  });
});

describe('LR waits-1: push respects the account notification preference', () => {
  it('suppresses sends and observations for the opted-out account, then resumes without duplicates', async () => {
    const { saveNeedsYouNotifications } = await import('../server/src/notification-preferences.js');
    for (const user of [alice, bob]) setOverride(user.userId, 'remote_push', 'on');
    const sender = new FakePushSender(); setPushSender(sender);
    devices.registerPushDevice(alice.userId, { token: tokenA }, Date.now() - 60_000);
    devices.registerPushDevice(bob.userId, { token: tokenB }, Date.now() - 60_000);
    question(aliceBot.id, 'Alice question'); question(bobBot.id, 'Bob question');
    saveNeedsYouNotifications(alice.userId, false);
    await tickRemotePush();
    assert.deepEqual(sender.sent.map(push => push.userId), [bob.userId]);
    assert.equal(h.db.prepare('SELECT COUNT(*) FROM push_sent WHERE user_id=?').pluck().get(alice.userId), 0);
    const observations = rows('gate_observations');
    setOverride(alice.userId, 'remote_push', 'log');
    assert.deepEqual(await pushPassFor(alice.userId), { sent: 0, logged: 0, skipped: 0, gone: 0 });
    assert.equal(rows('gate_observations'), observations);
    setOverride(alice.userId, 'remote_push', 'on');
    saveNeedsYouNotifications(alice.userId, true);
    await tickRemotePush(); await tickRemotePush();
    assert.deepEqual(sender.sent.map(push => push.userId), [bob.userId, alice.userId]);
  });
});

describe('activation delivery lifecycle', () => {
  beforeEach(() => setOverride(alice.userId, 'remote_push', 'on'));
  it('reports missing transport and retains eligible work', async () => {
    const config = await (await call(alice, 'GET', '/push/config')).json() as any;
    assert.equal(config.senderReady, false);
    assert.equal(config.blocker, 'no_sender');
  });
  it('bounds rejected retries and never calls an uncertain delivery successful', async () => {
    devices.registerPushDevice(alice.userId, { token: tokenA }, Date.now() - 60_000);
    question(aliceBot.id, 'Bounded?');
    let attempts = 0;
    setPushSender({ name: 'test', async send() { attempts++; return 'retry'; } });
    const time = Date.now();
    for (let pass = 0; pass < 6; pass++) await pushPassFor(alice.userId, time + pass * 180_000);
    assert.equal(attempts, 3);
    assert.equal(h.db.prepare('SELECT status FROM push_sent').pluck().get(), 'rejected');
    question(aliceBot.id, 'Unknown?');
    setPushSender({ name: 'test', async send() { throw new Error('transport lost'); } });
    assert.equal((await pushPassFor(alice.userId)).sent, 0);
    assert.equal(h.db.prepare("SELECT count(*) FROM push_sent WHERE status='uncertain'").pluck().get(), 1);
  });
  it('revoked session cannot receive pushes and its token can move to another account', async () => {
    const temporary = await h.createUser({ id: 'push-session-fixture', email: 'session@example.test', name: 'Session fixture' });
    setOverride(temporary.userId, 'remote_push', 'on');
    assert.equal((await call(temporary, 'POST', '/push/devices', { token: tokenB })).status, 201);
    h.db.prepare('DELETE FROM auth_sessions WHERE user_id=?').run(temporary.userId);
    assert.equal(devices.pushDevices(temporary.userId).length, 0);
    assert.equal((await call(alice, 'POST', '/push/devices', { token: tokenB })).status, 201);
  });
  it('log observations do not consume later on-mode delivery', async () => {
    devices.registerPushDevice(alice.userId, { token: tokenA }, Date.now() - 60_000);
    question(aliceBot.id, 'Promote this observation?');
    setOverride(alice.userId, 'remote_push', 'log');
    assert.equal((await pushPassFor(alice.userId)).logged, 1);
    setOverride(alice.userId, 'remote_push', 'on');
    setPushSender(new FakePushSender());
    assert.equal((await pushPassFor(alice.userId)).sent, 1);
    assert.equal((await pushPassFor(alice.userId)).sent, 0);
  });
  it('local and remote delivery share one atomic receipt across off/on', async () => {
    await call(alice, 'POST', '/push/devices', { token: tokenA });
    const seq = question(aliceBot.id, 'One channel?');
    const itemId = needsYou(alice.userId).find(item => item.seq === seq.seq)!.id;
    setOverride(alice.userId, 'remote_push', 'off');
    assert.deepEqual(await (await call(alice, 'POST', '/push/claim', { token: tokenA, itemId })).json(), { claimed: true });
    assert.deepEqual(await (await call(alice, 'POST', '/push/claim', { token: tokenA, itemId })).json(), { claimed: false });
    setOverride(alice.userId, 'remote_push', 'on');
    setPushSender(new FakePushSender());
    assert.equal((await pushPassFor(alice.userId)).sent, 0);
    const second = question(aliceBot.id, 'Remote won?');
    assert.equal((await pushPassFor(alice.userId)).sent, 1);
    const secondId = needsYou(alice.userId).find(item => item.seq === second.seq)!.id;
    assert.deepEqual(await (await call(alice, 'POST', '/push/claim', { token: tokenA, itemId: secondId })).json(), { claimed: false });
    assert.equal((await call(bob, 'POST', '/push/claim', { token: tokenA, itemId })).status, 404);
  });
  it('registration carries local receipts even at the exact time boundary', async () => {
    const seq = question(aliceBot.id, 'Already shown locally?');
    const itemId = needsYou(alice.userId).find(item => item.seq === seq.seq)!.id;
    await call(alice, 'POST', '/push/devices', { token: tokenA, notified: [itemId] });
    assert.equal(h.db.prepare('SELECT status FROM push_sent WHERE item_id=?').pluck().get(itemId), 'local');
    setPushSender(new FakePushSender());
    assert.equal((await pushPassFor(alice.userId)).sent, 0);
  });
  it('a definite local post failure releases only the local reservation', async () => {
    await call(alice, 'POST', '/push/devices', { token: tokenA });
    const row = question(aliceBot.id, 'Retry local failure?');
    const itemId = needsYou(alice.userId).find(item => item.seq === row.seq)!.id;
    await call(alice, 'POST', '/push/claim', { token: tokenA, itemId });
    assert.deepEqual(await (await call(alice, 'POST', '/push/claim', { token: tokenA, itemId, release: true })).json(), { released: true });
    setPushSender(new FakePushSender());
    assert.equal((await pushPassFor(alice.userId)).sent, 1);
    assert.deepEqual(await (await call(alice, 'POST', '/push/claim', { token: tokenA, itemId, release: true })).json(), { released: false });
  });
  it('account canary survives the process-wide off shortcut', () => {
    assert.equal(flagMode('remote_push'), 'off');
    assert.equal(remotePushOffEverywhere(), false);
  });
});
