import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Hono } from 'hono';
import { WebSocket } from 'ws';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'walk-usage-'));
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', DB_PATH: path.join(root, 'test.db'), FILES_DIR: path.join(root, 'files'),
  COMPUTER_PROVIDER: 'local', SESSION_SECRET: 'walk-usage-fixture', SWARM_NO_SCHEDULER: '1', INKBOX_TUNNEL: '0', OPENROUTER_API_KEY: '', DIRECT_API_KEY: '' });
const { db } = await import('../server/src/db.js');
const { createAccount } = await import('../server/src/accounts.js');
const { usageApi } = await import('../server/src/routes-usage.js');
const { createCliPairing, selectCli } = await import('../server/src/cli/store.js');
const { attachCliSocket, refreshCli } = await import('../server/src/cli/bridge.js');
const { refreshCliUsage } = await import('../server/src/cli/catalog.js');
const { planUsageSummary } = await import('../server/src/plan-usage.js');
const app = new Hono().route('/api/usage', usageApi);

test('manual refresh probes Claude again and reports unreported usage without rewriting its last reading', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const user = createAccount({ email: 'walk-usage@example.test' }).id;
  const token = 'walk-fixture';
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES(session_hash(?),?,?,?)').run(token, user, Date.now(), Date.now() + 86_400_000);
  const server = http.createServer(); attachCliSocket(server); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as any).port}/api/cli-bridge`);
  t.after(async () => { socket.terminate(); await new Promise<void>(r => server.close(() => r())); db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  let probes = 0, readable = true;
  const old = Date.now() - 10 * 3_600_000;
  socket.on('message', raw => {
    const req = JSON.parse(String(raw)); const reply = (result: unknown) => socket.send(JSON.stringify({ id: req.id, result }));
    if (req.method === 'status') reply({ claude: { installed: true, authenticated: true, subscription: true }, codex: { installed: false, authenticated: false, subscription: false } });
    if (req.method === 'catalog') { probes++; reply({ models: [], defaultModel: null, plan: 'max', usage: readable
      ? { available: true, checkedAt: probes === 1 ? old : Date.now(), windows: [{ label: 'Weekly limit', usedPercent: 30, resetsAt: Date.now() + 86_400_000 }] }
      : { available: false, checkedAt: Date.now(), reason: 'not-reported', windows: [] } }); }
  });
  await once(socket, 'open'); const welcome = once(socket, 'message');
  socket.send(JSON.stringify({ type: 'hello', version: 1, codexExecOnly: true, token: createCliPairing(user) })); await welcome;
  await refreshCli(user); selectCli(user, 'claude'); await refreshCliUsage(user, () => {});
  const row = () => planUsageSummary(user).connections!.find(c => c.id === 'claude-cli')!;
  assert.equal(row().checkedAt, old);
  const refresh = async () => {
    const response = await app.request('/api/usage/connections/refresh?force=1', { method: 'POST', headers: { cookie: `swarm_session=${token}` } });
    assert.equal(response.status, 202);
    for (let i = 0; i < 100; i++) { await delay(10); const r = await app.request('/api/usage/summary', { headers: { cookie: `swarm_session=${token}` } }); if (!(await r.json()).refreshing) break; }
  };
  readable = false; const started = Date.now(); await refresh();
  assert.equal(probes, 2, 'explicit refresh bypasses the fresh catalog');
  const failed = row() as any;
  assert.equal(failed.checkedAt, old, 'never invent a fresh successful reading');
  assert.equal(failed.lastCheck.reason, 'not-reported');
  assert.deepEqual(failed.windows.map((window: any) => window.percentUsed), [30]);
  assert.ok(failed.lastCheck.checkedAt >= started);
  readable = true; now += 10_000; await refresh();
  assert.equal(probes, 3, 'explicit refresh bypasses not-reported backoff');
  assert.ok(row().checkedAt! >= started);
  assert.equal((row() as any).lastCheck, undefined, 'a successful reading clears the failure');
});
