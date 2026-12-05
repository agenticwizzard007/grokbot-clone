// FIX-E item 3: the plan usage summary keeps every connected plan row while a status check fails, so the
// sidebar Usage card never shows one row and grows a second later. A check that succeeds and reports the
// plan signed out still removes the row. Local CLI bridge stand-in, temporary database, no network.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { WebSocket } from 'ws';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-rows-e-'));
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', DB_PATH: path.join(root, 'test.db'),
  FILES_DIR: path.join(root, 'files'), COMPUTER_PROVIDER: 'local', SESSION_SECRET: 'usage-rows-fixture',
  SWARM_NO_SCHEDULER: '1', INKBOX_TUNNEL: '0', OPENROUTER_API_KEY: '', DIRECT_API_KEY: '', ADMIN_USER_IDS: '' });
const { createAccount } = await import('../server/src/accounts.js');
const { planUsageSummary } = await import('../server/src/plan-usage.js');
const { createCliPairing, selectCli } = await import('../server/src/cli/store.js');
const { attachCliSocket, refreshCli } = await import('../server/src/cli/bridge.js');
const { connectedCliProviders, usageCliProviders } = await import('../server/src/cli/catalog.js');
const { savePlanStatus } = await import('../server/src/cli/status-history.js');

const signedIn = { installed: true, authenticated: true, subscription: true };
const planRows = (userId: string) => planUsageSummary(userId).connections?.filter(row => row.billing === 'plan').map(row => row.id);

test('a failed Codex status check keeps its usage row; a signed-out check removes it', async t => {
  const user = createAccount({ email: 'rows@fixture.test' }).id;
  const server = http.createServer();
  attachCliSocket(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}/api/cli-bridge`);
  t.after(async () => { socket.terminate(); await new Promise<void>(resolve => server.close(() => resolve())); fs.rmSync(root, { recursive: true, force: true }); });
  let codex: Record<string, unknown> = signedIn;
  socket.on('message', raw => {
    const request = JSON.parse(String(raw));
    const respond = (result: unknown) => socket.send(JSON.stringify({ id: request.id, result }));
    if (request.method === 'status') respond({ claude: signedIn, codex });
    if (request.method === 'catalog') respond({ models: [], defaultModel: null, plan: null, usage: { available: false, checkedAt: Date.now(), windows: [] } });
  });
  await once(socket, 'open');
  const welcome = once(socket, 'message');
  socket.send(JSON.stringify({ type: 'hello', version: 1, codexExecOnly: true, codexUsage: true, token: createCliPairing(user) }));
  await welcome;
  selectCli(user, 'claude');

  // Both plans verified: two rows.
  await refreshCli(user);
  savePlanStatus(user, { claude: signedIn, codex: signedIn });
  assert.deepEqual(usageCliProviders(user), ['claude', 'codex']);
  assert.deepEqual(planRows(user), ['claude-cli', 'codex-cli']);

  // The Codex probe times out: routing drops it until a good check, usage keeps the verified row.
  codex = { installed: true, authenticated: false, subscription: false, error: 'Status check timed out' };
  await refreshCli(user);
  assert.deepEqual(connectedCliProviders(user), ['claude'], 'routing still uses fresh health only');
  assert.deepEqual(usageCliProviders(user), ['claude', 'codex']);
  assert.deepEqual(planRows(user), ['claude-cli', 'codex-cli'], 'the summary keeps both rows while a check fails');

  // A check that succeeds and says Codex is signed out removes the row.
  codex = { installed: true, authenticated: false, subscription: false };
  await refreshCli(user);
  assert.deepEqual(usageCliProviders(user), ['claude']);
  assert.deepEqual(planRows(user), ['claude-cli']);

  // A plan never verified before is not invented from a failed check.
  const fresh = createAccount({ email: 'fresh@fixture.test' }).id;
  assert.deepEqual(usageCliProviders(fresh), []);
});
