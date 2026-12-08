import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Hono } from 'hono';
import { WebSocket } from 'ws';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'walk-refresh-round2-'));
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', DB_PATH: path.join(root, 'test.db'), FILES_DIR: path.join(root, 'files'),
  COMPUTER_PROVIDER: 'local', SESSION_SECRET: 'walk-refresh-fixture', SWARM_NO_SCHEDULER: '1', INKBOX_TUNNEL: '0', OPENROUTER_API_KEY: '', DIRECT_API_KEY: '' });
const { db } = await import('../server/src/db.js');
const { createAccount } = await import('../server/src/accounts.js');
const { usageApi } = await import('../server/src/routes-usage.js');
const { createCliPairing, selectCli } = await import('../server/src/cli/store.js');
const { attachCliSocket, refreshCli } = await import('../server/src/cli/bridge.js');
const { refreshCliUsage } = await import('../server/src/cli/catalog.js');
const { planUsageSummary } = await import('../server/src/plan-usage.js');
const app = new Hono().route('/api/usage', usageApi);
after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
async function fixture(t: TestContext, email: string) {
  let now = Date.now(), reason: string | undefined, probes = 0;
  t.mock.method(Date, 'now', () => now);
  const user = createAccount({ email }).id, token = `fixture-${user}`;
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES(session_hash(?),?,?,?)').run(token, user, now, now + 86_400_000);
  const headers = { cookie: `swarm_session=${token}` };
  const server = http.createServer(); attachCliSocket(server); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as any).port}/api/cli-bridge`);
  t.after(async () => { socket.terminate(); await new Promise<void>(r => server.close(() => r())); });
  socket.on('message', raw => {
    const req = JSON.parse(String(raw)); const reply = (result: unknown) => socket.send(JSON.stringify({ id: req.id, result }));
    if (req.method === 'status') reply({ claude: { installed: true, authenticated: true, subscription: true }, codex: { installed: false, authenticated: false, subscription: false } });
    if (req.method === 'catalog') { probes++; reply({ models: [], defaultModel: null, plan: 'max', usage: reason
      ? { available: false, checkedAt: now, reason, windows: [] }
      : { available: true, checkedAt: now, windows: [{ label: 'Weekly limit', usedPercent: 30, resetsAt: now + 86_400_000 }] } }); }
  });
  await once(socket, 'open'); const welcome = once(socket, 'message');
  socket.send(JSON.stringify({ type: 'hello', version: 1, codexExecOnly: true, token: createCliPairing(user) })); await welcome;
  await refreshCli(user); selectCli(user, 'claude'); await refreshCliUsage(user, () => {});
  const summary = async () => { const response = await app.request('/api/usage/summary', { headers }); assert.equal(response.status, 200); return response.json(); };
  return { row: () => planUsageSummary(user).connections!.find(c => c.id === 'claude-cli')! as any,
    probes: () => probes, now: () => now, advance: (ms: number) => { now += ms; }, reason: (value?: string) => { reason = value; },
    background: () => refreshCliUsage(user, () => {}), summary,
    refresh: async () => {
      const response = await app.request('/api/usage/connections/refresh?force=1', { method: 'POST', headers }); assert.equal(response.status, 202);
      for (let i = 0; i < 100; i++) { await delay(5); if (!(await summary()).refreshing) return; }
      assert.fail('refresh did not complete');
    } };
}
for (const reason of ['not-reported', 'no-windows']) {
  test(`background ${reason} keeps the valid reading without a failed last check`, async t => {
    const f = await fixture(t, `background-${reason}@example.test`), checkedAt = f.row().checkedAt;
    f.reason(reason); f.advance(61_000); await f.background();
    assert.equal(f.probes(), 2);
    assert.equal(f.row().lastCheck, undefined);
    assert.equal(f.row().checkedAt, checkedAt);
    assert.deepEqual(f.row().windows.map((w: any) => w.percentUsed), [30]);
    f.advance(1000); await f.background(); assert.equal(f.probes(), 2, 'background backoff remains in effect');
  });
  test(`explicit ${reason} reports a fresh awaiting update check and keeps the valid reading`, async t => {
    const f = await fixture(t, `explicit-${reason}@example.test`), checkedAt = f.row().checkedAt;
    f.reason(reason); f.advance(1000); await f.refresh();
    assert.equal(f.probes(), 2);
    assert.deepEqual(f.row().lastCheck, { checkedAt: f.now(), reason: 'not-reported' });
    assert.equal(f.row().checkedAt, checkedAt);
    assert.deepEqual(f.row().windows.map((w: any) => w.percentUsed), [30]);
    f.reason(); f.advance(10_000); await f.refresh();
    assert.equal(f.probes(), 3);
    assert.equal(f.row().lastCheck, undefined);
    assert.equal(f.row().checkedAt, f.now());
  });
}
test('forced refresh has a ten second cooldown scoped to the user and still returns a readable summary', async t => {
  const f = await fixture(t, 'cooldown@example.test');
  f.reason('request-failed'); await f.refresh(); assert.equal(f.probes(), 2);
  f.advance(9999); await f.refresh(); assert.equal(f.probes(), 2, 'repeat 202 must not re-probe');
  assert.equal((await f.summary()).refreshing, undefined);
  assert.deepEqual(f.row().windows.map((w: any) => w.percentUsed), [30]);
  f.advance(1); await f.refresh(); assert.equal(f.probes(), 3, 'the cooldown expires at ten seconds');
  const other = await fixture(t, 'cooldown-other@example.test');
  await other.refresh(); assert.equal(other.probes(), 2, 'one account does not throttle another');
});
