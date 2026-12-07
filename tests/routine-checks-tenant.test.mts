// Tenant checks use the production adapter and gateway policy with private fixtures.
// Only provider/HTTP transport and the runtime credential file are replaced.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, mock, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'routine-check-tenant-'));
const user = 'usr_routine_check_fixture', connectionId = 'fixture-connection';
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'tenant', SWARM_TENANT_ID: user, SWARM_VOLUME_ID: 'fixture-volume',
  TENANT_MANIFEST_FILE: path.join(root, 'manifest.json'), TENANT_DATA_KEY_FILE: path.join(root, 'key'),
  DB_PATH: path.join(root, 'app.db'), FILES_DIR: path.join(root, 'files'), SESSION_SECRET: 'fixture-only',
  COMPUTER_PROVIDER: 'local', SWARM_NO_SCHEDULER: '1', SWARM_DURABLE_RUNS: '0',
  ROUTINE_MIN_INTERVAL_MIN: '0', ROUTINE_MAX_RUNS_PER_DAY: '0', ROUTINE_PAUSE_IF_USER_IDLE_DAYS: '0',
  COMPOSIO_GATEWAY_URL: 'https://gateway.fixture.test', RUNTIME_TOKEN_FILE: '/run/swarm/routine-check-fixture-token' });
fs.writeFileSync(process.env.TENANT_MANIFEST_FILE!, JSON.stringify({ tenantId: user, volumeId: 'fixture-volume' }));
fs.writeFileSync(process.env.TENANT_DATA_KEY_FILE!, Buffer.alloc(32));
const { platformCredentialNames } = await import('../server/src/deployment.js');
for (const key of platformCredentialNames) delete process.env[key];
const { FLAGS } = await import('../server/src/lib/flags.js');
for (const name of Object.keys(FLAGS)) process.env[`SWARM_FLAG_${name.toUpperCase()}`] = 'on';
const { db } = await import('../server/src/db.js');
await import('../server/src/db-config.js');
const { createBot } = await import('../server/src/bots.js');
const routines = await import('../server/src/routines.js');
const checks = await import('../server/src/routines/checks.js');
const { configureCheckSources, routineCheckConfiguration } = await import('../server/src/routines/check-config.js');
const { acceptJob } = await import('../server/src/agent/jobs.js');
const { ConnectionGateway, ConnectionNotFound } = await import('../server/src/platform/composio-policy.js');
let time = Date.parse('2026-12-07T05:00:00Z'), sequence = 0;
mock.method(Date, 'now', () => time);
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(user, 'fixture@example.test', 'Fixture', time);
routines.initRoutines((botId, trigger) => acceptJob(botId, trigger).id);

let revision = 2, owner = user, state = 'active', readOnly = true;
let returnedConnection = connectionId, returnedRevision: number | undefined;
let beforeExecute: (() => void) | undefined;
let providerRead: (args: Record<string, unknown>) => unknown = () => ({ messages: [{ id: 'old' }] });
const executions: { revision: number; arguments: Record<string, unknown> }[] = [];
const calls: { operation: string; input: Record<string, any> }[] = [];
const connection = () => ({ id: connectionId, tenant: owner, toolkit: 'gmail', revision, state, isDefault: true });
const gateway = new ConnectionGateway({
  identity: async () => 'fixture-provider-identity', list: async () => [connection()],
  get: async (_tenant, id) => id === connectionId ? connection() : undefined,
  revoke: async () => false, begin: async () => true, finish: async () => {},
}, {
  owned: async () => ({ toolkit: 'gmail', active: true }),
  tool: async () => ({ toolkit: 'gmail', version: '20261201', readOnly }),
  execute: async (_identity, id, slug, _version, args) => {
    assert.equal(id, connectionId); assert.equal(slug, 'GMAIL_FETCH_EMAILS');
    executions.push({ revision, arguments: { ...args } });
    return { successful: true, data: providerRead(args) };
  }, disconnect: async () => {}, refresh: async () => {},
});
const readFile = fsp.readFile;
mock.method(fsp, 'readFile', ((file: any, ...args: any[]) => file === process.env.RUNTIME_TOKEN_FILE
  ? Promise.resolve('fixture-runtime-token') : (readFile as any)(file, ...args)) as typeof fsp.readFile);
mock.method(globalThis, 'fetch', async (url: any, options: any) => {
  assert.equal(new URL(url).host, 'gateway.fixture.test', 'no external network');
  const { operation, input } = JSON.parse(options.body); calls.push({ operation, input });
  try {
    if (operation === 'connections') return Response.json((await gateway.list(user)).map(c => ({ ...c, status: 'ACTIVE', isDisabled: false })));
    assert.equal(input.connectionId, connectionId, 'never switch selected accounts');
    assert.equal(input.readOnly, true);
    if (operation === 'search') {
      const { row } = await gateway.own(user, input.connectionId);
      return Response.json({ connectionId: returnedConnection, revision: returnedRevision ?? row.revision,
        tools: [{ slug: 'GMAIL_FETCH_EMAILS', readOnly }] });
    }
    assert.equal(operation, 'execute');
    beforeExecute?.();
    return Response.json(await gateway.execute(user, input));
  } catch (e) { return Response.json({ error: 'Fixture gateway refused the operation.' }, { status: e instanceof ConnectionNotFound ? 404 : 400 }); }
});

const source = { source: 'app_new', connectionId, toolSlug: 'GMAIL_FETCH_EMAILS', itemsPath: 'messages' };
function fixture() {
  const botId = createBot(user, { name: 'Tenant check fixture' }).id, id = `tenant-check-${++sequence}`;
  db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at,discovered_through) VALUES(?,?,?,?,?,?,1,?,?)')
    .run(id, botId, 'Read fixture', 'Summarize new items.', '0 23 * * *', 'UTC', time, time);
  return { id, botId };
}
async function fire(id: string) {
  time += 60000;
  routines.runRoutine(id, 'schedule', { fireKey: `tenant-check-slot-${++sequence}` });
  await checks.settleRoutineChecks();
}
const cursor = (id: string) => (db.prepare('SELECT cursor FROM routine_check_state WHERE routine_id=?').get(id) as any).cursor;
const config = (id: string) => (db.prepare('SELECT checks FROM routines WHERE id=?').get(id) as any).checks;
beforeEach(() => {
  revision = 2; owner = user; state = 'active'; readOnly = true; returnedConnection = connectionId; returnedRevision = undefined;
  beforeExecute = undefined; providerRead = () => ({ messages: [{ id: 'old' }] }); executions.length = 0; calls.length = 0;
});
after(async () => { await checks.settleRoutineChecks(); mock.restoreAll(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });

for (const rev of [1, 2]) test(`owned attested tenant revision ${rev} executes through the gateway`, async () => {
  revision = rev; const f = fixture();
  await configureCheckSources(user, f.id, [source]); await fire(f.id);
  assert.equal(routineCheckConfiguration(user, f.id).state.status, 'checked');
  assert.deepEqual(executions.map(e => e.revision), [rev]);
  assert.deepEqual(calls.filter(c => c.operation === 'execute').map(c => c.input.revision), [rev]);
  assert.equal(calls.filter(c => c.operation === 'search').length, 2, 'authoring and execution both attest');
});

test('existing configuration re-attests a reconnected account without resetting its cursor', async () => {
  const f = fixture(); await configureCheckSources(user, f.id, [source]); await fire(f.id);
  const originalConfig = config(f.id), originalCursor = cursor(f.id);
  revision = 3; providerRead = () => ({ messages: [{ id: 'old' }, { id: 'new-after-reconnect' }] });
  await fire(f.id);
  assert.equal(config(f.id), originalConfig);
  assert.equal(cursor(f.id), originalCursor, 'the original cursor stays until the new item settles');
  assert.equal(routineCheckConfiguration(user, f.id).state.status, 'handling_items');
  const jobs = db.prepare('SELECT trigger FROM agent_jobs WHERE bot_id=?').all(f.botId) as any[];
  assert.equal(jobs.length, 1); assert.match(jobs[0].trigger, /new-after-reconnect/);
  assert.deepEqual(executions.map(e => e.revision), [2, 3]);
});

for (const change of ['foreign', 'revoked', 'write-only'] as const) test(`${change} connection refuses authoring and the next check without advancing the cursor`, async () => {
  const f = fixture(); await configureCheckSources(user, f.id, [source]); await fire(f.id);
  const originalConfig = config(f.id), originalCursor = cursor(f.id);
  if (change === 'foreign') owner = 'another-tenant';
  if (change === 'revoked') state = 'revoked';
  if (change === 'write-only') readOnly = false;
  await assert.rejects(configureCheckSources(user, f.id, [source]));
  await fire(f.id);
  assert.equal(routineCheckConfiguration(user, f.id).state.status, 'trouble');
  assert.match(routineCheckConfiguration(user, f.id).state.error!, /edit this check to verify access/);
  assert.equal(config(f.id), originalConfig); assert.equal(cursor(f.id), originalCursor);
  assert.equal(executions.length, 1, 'no read after access changed');
});

for (const change of ['revision', 'foreign', 'revoked', 'write-only'] as const) test(`gateway fences ${change} changes after read attestation`, async () => {
  const f = fixture(); await configureCheckSources(user, f.id, [source]); await fire(f.id);
  const originalCursor = cursor(f.id);
  beforeExecute = () => {
    if (change === 'revision') revision++;
    if (change === 'foreign') owner = 'another-tenant';
    if (change === 'revoked') state = 'revoked';
    if (change === 'write-only') readOnly = false;
  };
  await fire(f.id);
  assert.equal(routineCheckConfiguration(user, f.id).state.status, 'trouble');
  assert.match(routineCheckConfiguration(user, f.id).state.error!, /edit this check/);
  assert.equal(cursor(f.id), originalCursor); assert.equal(executions.length, 1);
});

test('pagination retains the first attested revision and commits no partial progress', async () => {
  const f = fixture(); await configureCheckSources(user, f.id, [source]); await fire(f.id);
  const originalCursor = cursor(f.id);
  providerRead = () => { revision++; return { messages: [{ id: 'unsettled' }], nextPageToken: 'second-page' }; };
  await fire(f.id);
  assert.equal(routineCheckConfiguration(user, f.id).state.status, 'trouble');
  assert.equal(cursor(f.id), originalCursor);
  assert.equal(executions.length, 2, 'second page is refused after the revision changes');
  assert.deepEqual(calls.filter(c => c.operation === 'execute').map(c => c.input.revision), [2, 2, 2]);
  assert.equal((db.prepare('SELECT count(*) n FROM agent_jobs WHERE bot_id=?').get(f.botId) as any).n, 0);
});

for (const invalid of ['identity', 'revision'] as const) test(`invalid attested ${invalid} cannot replace a saved source`, async () => {
  const f = fixture(); await configureCheckSources(user, f.id, [source]); const originalConfig = config(f.id);
  if (invalid === 'identity') returnedConnection = 'another-connection'; else returnedRevision = 0;
  await assert.rejects(configureCheckSources(user, f.id, [source]), /connection changed/);
  assert.equal(config(f.id), originalConfig); assert.equal(executions.length, 0);
});
