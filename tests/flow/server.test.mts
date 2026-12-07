import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-server-'));
Object.assign(process.env, { DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'), SWARM_ROLE: 'standalone', NODE_ENV: 'test', SESSION_SECRET: 'flow-fixture', COMPUTER_PROVIDER: 'local', SWARM_NO_SCHEDULER: '1', INKBOX_TUNNEL: '0' });
for (const key of ['DIRECT_API_KEY','OPENROUTER_API_KEY','COMPOSIO_API_KEY','XAI_API_KEY']) delete process.env[key];
const { db } = await import('../../server/src/db.js');
const { seedFlow } = await import('./seed.mjs');
const { userId } = seedFlow();
const { getFlow, touchFlow, recordFlowConnections, clearFlowTimers } = await import('../../server/src/flow/cache.js');
const { flowStore, configureFlowRefresh, requestFlowRefresh } = await import('../../server/src/flow/summary.js');
const { flowApi } = await import('../../server/src/flow/routes.js');
const { hub } = await import('../../server/src/lib/hub.js');
const { Hono } = await import('hono');
const app = new Hono().route('/api', flowApi);
const request = (id: string, method = 'GET', body?: unknown, headers: Record<string,string> = {}) => app.request(`http://localhost/api/bots/${id}/flow${method === 'POST' ? '/refresh' : ''}`, { method, headers: { cookie: 'swarm_session=flow-test-token', 'Content-Type': 'application/json', ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
const previousFetch = globalThis.fetch;
globalThis.fetch = () => { throw new Error('Flow attempted a network request'); };
after(() => { globalThis.fetch = previousFetch; clearFlowTimers(); db.close(); fs.rmSync(temp, { recursive: true, force: true }); });

test('authenticated GET is byte stable with ETag and private caching', async () => {
  const first = await request('flow-rich'), second = await request('flow-rich');
  assert.equal(first.status, 200); assert.equal(await first.text(), await second.text());
  assert.equal(first.headers.get('cache-control'), 'private, no-cache');
  const unchanged = await request('flow-rich', 'GET', undefined, { 'If-None-Match': first.headers.get('etag')! }); assert.equal(unchanged.status, 304);
});
test('HEAD returns the run header without a body, with the same auth', async () => {
  const head = await request('flow-rich', 'HEAD');
  assert.equal(head.status, 200); assert.match(head.headers.get('x-flow-has-runs') ?? '', /^[01]$/); assert.equal(await head.text(), '');
  assert.equal((await app.request('http://localhost/api/bots/flow-rich/flow', { method: 'HEAD' })).status, 401);
});
test('auth, tenancy, hidden agents and rooms are uniformly refused', async () => {
  assert.equal((await app.request('http://localhost/api/bots/flow-rich/flow')).status, 401);
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run('other', 'other@example.test', 'Another test account', 1);
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES(?,?,?,?,?)').run('foreign', 'other', 'Other agent', 1, 1);
  db.prepare('INSERT INTO bots(id,user_id,name,kind,hidden,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run('room', userId, 'Test room', 'room', 0, 1, 1);
  db.prepare('INSERT INTO bots(id,user_id,name,hidden,created_at,updated_at) VALUES(?,?,?,?,?,?)').run('hidden', userId, 'Hidden helper', 1, 1, 1);
  const responses = await Promise.all(['foreign','missing','room','hidden'].map(async id => { const r = await request(id); assert.equal(r.status, 404); return r.text(); })); assert.equal(new Set(responses).size, 1);
});
test('warm under 15 ms and cold under 50 ms, 30 routines and 40 apps, offline', () => {
  const start = performance.now(); const model = getFlow(userId, 'flow-many'); const cold = performance.now() - start;
  const times = Array.from({ length: 30 }, () => { const t = performance.now(); assert.equal(getFlow(userId, 'flow-many').version, model.version); return performance.now() - t; });
  const warm = Math.max(...times); assert.ok(cold < 50, `${cold}ms`); assert.ok(warm < 15, `${warm}ms`);
  fs.mkdirSync('.context/flow', { recursive: true }); fs.writeFileSync('.context/flow/performance.json', JSON.stringify({ coldMs: cold, warmMaxMs: warm, samples: times }, null, 2));
  console.log(`FLOW PERF cold=${cold.toFixed(2)}ms warm_max=${warm.toFixed(2)}ms samples=30`);
});
test('cache rebuilds and emits one committed event for changes to each input class', () => {
  let current = getFlow(userId, 'flow-rich'); const events: unknown[] = []; const stop = hub.subscribe(userId, e => { if (e.type === 'flow') events.push(e); });
  const changes = [() => db.prepare('UPDATE bots SET instructions=instructions || ? WHERE id=?').run('\n4. Send report', 'flow-rich'), () => db.prepare('UPDATE skills SET body=body || ? WHERE bot_id=?').run(' Updated', 'flow-rich'), () => db.prepare('UPDATE routines SET schedule=? WHERE bot_id=?').run('Tuesdays 10:00', 'flow-rich'), () => db.prepare('UPDATE handoff_links SET mode=? WHERE id=?').run('auto', 'send'), () => recordFlowConnections(userId, [{ id: 'github', name: 'GitHub', attention: true }]), () => db.prepare('DELETE FROM mcp_servers WHERE user_id=?').run(userId), () => db.prepare('INSERT INTO memories(id,bot_id,text,created_at) VALUES(?,?,?,?)').run('flow-rich-new-memory', 'flow-rich', 'Placeholder reference', 2), () => db.prepare('UPDATE loops SET status=? WHERE id=?').run('succeeded', 'lp_fixture')];
  for (const change of changes) { change(); const next = getFlow(userId, 'flow-rich'); assert.notEqual(next.inputsHash, current.inputsHash); assert.equal(next.version, current.version + 1); current = next; }
  assert.equal(events.length, changes.length); getFlow(userId, 'flow-rich'); assert.equal(events.length, changes.length); stop();
});
test('an account app the bot never called is not drawn, and its connection change does not rebuild the flow', () => {
  const before = getFlow(userId, 'flow-rich');
  recordFlowConnections(userId, [{ id: 'github', name: 'GitHub', attention: true }, { id: 'gmail', name: 'Gmail' }]);
  const after = getFlow(userId, 'flow-rich');
  assert.equal(after.version, before.version); assert.doesNotMatch(JSON.stringify(after), /Gmail/);
});
test('200k transcript rows and 3k artifacts: bounded nodes and payload, reads under 50 ms', () => {
  db.prepare('INSERT INTO bots(id,user_id,name,instructions,created_at,updated_at) VALUES(?,?,?,?,?,?)').run('flow-big', userId, 'Busy agent', '# Steps\n1. Read the market data\n2. Write the report', 1, 1);
  getFlow(userId, 'flow-big');
  const insertRow = db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES(?,?,?,?,?,?,?)');
  const insertArtifact = db.prepare('INSERT INTO output_artifacts(id,user_id,bot_id,filename,mime_type,size,sha256,source_key,created_at) VALUES(?,?,?,?,?,?,?,?,?)');
  db.transaction(() => {
    for (let i = 0; i < 200_000; i++) {
      const body = i % 50 === 0 ? { type: 'message', role: i % 100 === 0 ? 'user' : 'assistant', text: 'Status update' } : { type: 'tool-call', callId: `big-${i}`, name: i % 7 === 0 ? 'web_search' : 'SWARM_APPS_EXECUTE', args: { tool_slug: `KIT${i % 30}_LIST_ITEMS` }, status: i % 13 === 0 ? 'error' : 'done', summary: 'Request failed' };
      insertRow.run('flow-big', 1, i + 1, i + 1, body.type, JSON.stringify(body), 1_000_000 + i);
    }
    for (let i = 0; i < 3000; i++) insertArtifact.run(`big-artifact-${i}`, userId, 'flow-big', `file-${i}.${i % 3 ? 'md' : 'png'}`, 'text/plain', 1, 'x', `big-${i}`, 1_000_000 + i);
  })();
  const time = (fn: () => unknown) => { const t = performance.now(); fn(); return performance.now() - t; };
  const changed = time(() => getFlow(userId, 'flow-big'));
  const warm = Math.max(...Array.from({ length: 10 }, () => time(() => getFlow(userId, 'flow-big'))));
  const model = getFlow(userId, 'flow-big'), size = Buffer.byteLength(JSON.stringify(model)), count = model.lanes.reduce((n, l) => n + l.nodes.length, 0);
  console.log(`FLOW 200K changed=${changed.toFixed(2)}ms warm_max=${warm.toFixed(2)}ms nodes=${count} bytes=${size}`);
  assert.ok(changed < 50, `rebuild ${changed}ms`); assert.ok(warm < 50, `warm ${warm}ms`);
  assert.ok(count <= 6 * 8 + 12, `${count} nodes`); assert.ok(size < 24 * 1024, `${size} bytes`);
  const outputs = model.lanes.find(l => l.id === 'outputs')!.nodes;
  assert.deepEqual(outputs.filter(n => n.kind === 'report' || n.kind === 'files').map(n => n.detail), ['2000 reports. Latest: file-2999.md', '1000 files. Latest: file-2997.png']);
  assert.equal(model.lanes.find(l => l.id === 'inputs')!.more, 30 + 1 - 8, '30 kits and built-ins');
  const plan = db.prepare("EXPLAIN QUERY PLAN SELECT body,created_at FROM rows WHERE bot_id=? AND kind='tool-call' ORDER BY created_at DESC LIMIT 500").all('flow-big').map((r: any) => r.detail).join(' ');
  assert.match(plan, /flow_rows_bot_kind/);
});
test('summary tool store uses context ownership, strict validation, current hash and Auto fallback', async () => {
  const ctx = { userId, botId: 'flow-rich', jobId: 'fixture-job', toolCallId: 'fixture-call' };
  await flowStore.writeFlowSummary(ctx, { steps: [{ label: 'Review the sources' }] });
  assert.equal(getFlow(userId, 'flow-rich').source, 'agent+auto');
  await assert.rejects(flowStore.writeFlowSummary({ ...ctx, userId: 'other' }, { steps: [{ label: 'Other' }] }));
  await assert.rejects(flowStore.writeFlowSummary(ctx, { steps: [{ label: 'x'.repeat(41) }] }));
  await assert.rejects(flowStore.writeFlowSummary(ctx, { steps: [{ label: 'Valid' }], userId: 'other' } as never));
  db.prepare('UPDATE bots SET instructions=? WHERE id=?').run('Draft a shorter report.', 'flow-rich');
  assert.equal(getFlow(userId, 'flow-rich').source, 'auto');
});
test('refresh enqueues exactly once per ten minutes; failed enqueue does not consume the slot', async () => {
  let calls = 0; configureFlowRefresh(() => { calls++; });
  const results = await Promise.all(Array.from({ length: 8 }, () => request('flow-empty', 'POST', {}).then(r => r.json())));
  assert.equal(results.filter(r => r.accepted).length, 1); assert.equal(calls, 1);
  configureFlowRefresh(() => { throw new Error('Queue unavailable'); }); assert.throws(() => requestFlowRefresh(userId, 'flow-suggestions'));
  configureFlowRefresh((_id, text, options) => { calls++; assert.match(text, /write_flow_summary once/); assert.equal(options.reply, false); });
  assert.equal(requestFlowRefresh(userId, 'flow-suggestions').accepted, true);
  assert.equal((await request('flow-empty', 'POST', { botId: 'foreign' })).status, 400);
});
test('touch emits a debounced per-user SSE invalidation', async () => {
  await new Promise(r => setTimeout(r, 550));
  const events: unknown[] = [], other: unknown[] = []; const stop = hub.subscribe(userId, e => events.push(e)), stopOther = hub.subscribe('other', e => other.push(e));
  touchFlow('flow-rich'); touchFlow('flow-rich'); touchFlow('flow-rich'); await new Promise(r => setTimeout(r, 550));
  assert.equal(events.length, 1); assert.equal(other.length, 0); stop(); stopOther();
});
test('kill switch and per-user flag disable reads and refresh', async () => {
  process.env.HANDOFFS_DISABLED = '1'; assert.equal((await request('flow-rich')).status, 503); assert.equal((await request('flow-rich', 'POST', {})).status, 503); delete process.env.HANDOFFS_DISABLED;
  db.prepare('INSERT INTO handoff_user_settings(user_id,enabled,updated_at) VALUES(?,0,?)').run(userId, 1);
  assert.equal((await request('flow-rich')).status, 503);
});
