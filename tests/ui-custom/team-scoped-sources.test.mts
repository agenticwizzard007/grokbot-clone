import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { dashboardParams, seedDashboard } from '../fixtures/dashboard.seed.mts';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'team-scoped-sources-'));
Object.assign(process.env, {
  NODE_ENV: 'test', DB_PATH: path.join(temp, 'test.db'), FILES_DIR: path.join(temp, 'files'),
  CLI_PROFILES_DIR: path.join(temp, 'profiles'), SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1',
  SESSION_SECRET: 'fixture-session', COMPUTER_PROVIDER: 'local', INKBOX_TUNNEL: '0',
  DIRECT_API_KEY: '', OPENROUTER_API_KEY: '', COMPOSIO_API_KEY: '',
});
const { users: [a, b], at } = await seedDashboard();
const { db } = await import('../../server/src/db.js');
const { initSubagents } = await import('../../server/src/agent/subagents.js');
await import('../../server/src/handoffs/db.js');
initSubagents();
const { DataExecutor } = await import('../../server/src/ui/sources/executor.js');
const { SqliteUiConfigService } = await import('../../server/src/ui/service.js');
const { DEFAULT_CONFIG, previewPatch, SOURCE_PARAMS } = await import('../../server/src/ui-config/index.js');

const executor = new DataExecutor();
after(() => { executor.close(); db.close(); fs.rmSync(temp, { recursive: true, force: true }); });

const excluded = `${a.id}-bot-0`, first = `${a.id}-bot-1`, second = `${a.id}-bot-2`;
const foreign = `${b.id}-bot-0`, room = 'team-fixture-room';
const hidden = 'team-fixture-hidden', child = 'team-fixture-child';
const botIds = [second, first];
const read = (source: string, params: Record<string, unknown> = {}, userId: string = a.id) => executor.execute(userId, {
  key: source, source, params: { ...dashboardParams(source), botIds, ...params },
});
async function scoped(source: string, count: number, params?: Record<string, unknown>) {
  const result = await read(source, params);
  assert.ok(result.ok, JSON.stringify({ source, result }));
  assert.equal(result.count, count, source);
  return result;
}

db.transaction(() => {
  db.prepare("INSERT INTO bots(id,user_id,name,kind,created_at,updated_at) VALUES(?,?,?,'room',?,?)").run(room, a.id, 'Fixture Room', at, at);
  const addAgent = db.prepare('INSERT INTO bots(id,user_id,name,hidden,parent_bot_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?)');
  addAgent.run(hidden, a.id, 'Fixture Hidden', 1, null, at, at);
  addAgent.run(child, a.id, 'Fixture Child', 0, first, at, at);
  const addRoutine = db.prepare("INSERT INTO routines(id,bot_id,name,prompt,schedule,enabled,created_at) VALUES(?,?,?,'Fixture prompt',?,?,?)");
  addRoutine.run('team-routine-1', first, 'Team daily first', '0 9 * * *', 1, at);
  addRoutine.run('team-routine-2', second, 'Team daily second', '0 10 * * *', 1, at);
  addRoutine.run('team-routine-event', first, 'Team event', 'event:manual', 1, at);
  addRoutine.run('team-routine-disabled', second, 'Team disabled', '0 11 * * *', 0, at);
  const addQuestion = db.prepare("INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES(?,1,1,1,'card',?,?)");
  addQuestion.run(first, JSON.stringify({ card: 'question', status: 'pending', question: 'Team first question' }), at - 10_000);
  addQuestion.run(second, JSON.stringify({ card: 'question', status: 'pending', question: 'Team second question' }), at - 20_000);

  const addJob = db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at,started_at) VALUES(?,?,?,'{}',?,?,?)");
  addJob.run('team-job', a.id, first, 'completed', at - 5000, at - 4000);
  addJob.run('team-followup', a.id, first, 'running', at - 5000, at - 3000);
  addJob.run('team-failure', a.id, second, 'uncertain', at - 5000, at - 2000);
  addJob.run('foreign-job-mismatched-owner', b.id, second, 'completed', at - 5000, at);
  const addReceipt = db.prepare(`INSERT INTO routine_executions(id,user_id,bot_id,routine_id,routine_name,fire_key,kind,job_id,status,created_at,started_at,finished_at)
    VALUES('team-receipt',?,?,'team-routine-1','Team daily first','fixture','manual','team-job','completed',?,?,?)`);
  addReceipt.run(a.id, first, at - 5000, at - 4000, at - 3500);
  db.prepare("INSERT INTO routine_execution_jobs(job_id,run_id) VALUES('team-followup','team-receipt')").run();

  const addOutput = db.prepare(`INSERT INTO run_outputs(id,user_id,bot_id,source,status,title,summary,manifest,provenance,content_hash,created_at)
    VALUES(?,?,?,'run',?,'Fixture title','Fixture summary','[]','{}','fixture',?)`);
  addOutput.run('team-output-1', a.id, first, 'final', 1);
  addOutput.run('team-output-2', a.id, second, 'final', 2);
  addOutput.run('outside-output', a.id, excluded, 'final', 3);
  addOutput.run('team-draft', a.id, first, 'draft', 4);
  addOutput.run('foreign-output', b.id, foreign, 'final', 5);
  addOutput.run('foreign-output-mismatched-agent', a.id, foreign, 'final', 6);
  addOutput.run('hidden-output', a.id, hidden, 'final', 7);

  const addHandoff = db.prepare(`INSERT INTO handoffs(id,user_id,from_bot_id,to_bot_id,source_output_id,initiated_by,instruction,status,idempotency_key,fingerprint,created_at,updated_at)
    VALUES(?,?,?,?,?,'user','Fixture instruction','running',?,'fixture',1,?)`);
  for (const [id, from, to, output, updated] of [
    ['team-sent', first, excluded, 'team-output-1', 1],
    ['team-received', excluded, second, 'outside-output', 2],
    ['team-internal', first, second, 'team-output-1', 3],
    ['outside-handoff', excluded, excluded, 'outside-output', 4],
    ['foreign-endpoint', first, foreign, 'team-output-1', 5],
    ['foreign-source-output', first, second, 'foreign-output', 6],
    ['foreign-source-output-agent', first, second, 'foreign-output-mismatched-agent', 7],
    ['hidden-sender', hidden, first, 'hidden-output', 8],
    ['hidden-recipient', first, hidden, 'team-output-1', 9],
    ['room-recipient', first, room, 'team-output-1', 10],
    ['child-recipient', first, child, 'team-output-1', 11],
    ['incorrect-sender-output', first, second, 'team-output-2', 12],
  ] as const) addHandoff.run(id, a.id, from, to, output, id, updated);

  const addLoop = db.prepare(`INSERT INTO loops(id,user_id,owner_bot_id,name,spec,status,initiated_by,idempotency_key,created_at,updated_at)
    VALUES(?,?,?,?,?,'running','user',?,1,?)`);
  for (const [id, owner, updated] of [
    ['team-loop-1', first, 1], ['team-loop-2', second, 2], ['outside-loop', excluded, 3], ['foreign-owner', foreign, 4],
  ] as const) addLoop.run(id, a.id, owner, id, JSON.stringify({ steps: [{ botId: first }] }), id, updated);
})();

test('all team sources reject invalid scopes and require ownership of every selected agent', async () => {
  const sources = Object.keys(SOURCE_PARAMS).filter(source =>
    SOURCE_PARAMS[source as keyof typeof SOURCE_PARAMS].safeParse({ ...dashboardParams(source), botIds }).success);
  assert.deepEqual(sources.sort(), [
    'bots.list', 'bots.status', 'handoffs.list', 'loops.list', 'needsYou.list', 'outputs.recent', 'routines.list',
    'routines.upcoming', 'runs.counts', 'runs.recent', 'runs.series', 'tasks.counts', 'tasks.list', 'tasks.series',
  ]);
  for (const source of sources) {
    for (const params of [
      { botId: first }, { botIds: [] }, { botIds: [first, first] },
      { botIds: Array.from({ length: 13 }, (_, n) => `${a.id}-bot-${n}`) }, { botIds: [first, 'invalid ID'] },
    ]) {
      const result = await read(source, params);
      assert.ok(!result.ok && result.code === 'invalid_value', JSON.stringify({ source, params, result }));
    }
    for (const unowned of [foreign, room, 'missing-agent']) {
      const result = await read(source, { botIds: [first, unowned] });
      assert.ok(!result.ok && result.code === 'not_found', JSON.stringify({ source, unowned, result }));
    }
    const crossTenant = await read(source, {}, b.id);
    assert.ok(!crossTenant.ok && crossTenant.code === 'not_found', JSON.stringify({ source, crossTenant }));
  }
});

test('tasks, agent status and attention scope before counting and limiting', async () => {
  const counts = await scoped('tasks.counts', 4);
  assert.deepEqual(counts.value, { working: 0, needs_input: 2, done: 2, total: 4 });
  const tasks = await scoped('tasks.list', 2, { state: 'done', limit: 1 });
  assert.deepEqual(tasks.rows!.map(row => row.botId), [second]);
  const series = await scoped('tasks.series', 4);
  assert.equal(series.rows!.reduce((sum, row) => sum + Number(row.done), 0), 2);
  const bots = await scoped('bots.list', 2, { limit: 1 });
  assert.deepEqual(bots.rows!.map(row => row.id), [first]);
  const status = await scoped('bots.status', 2, { limit: 1 });
  assert.deepEqual(status.rows, [{ id: first, name: 'Fixture A Bot 1', openTasks: 2, status: 'needs_you' }]);
  const attention = await scoped('needsYou.list', 2, { limit: 1 });
  assert.deepEqual(attention.rows!.map(row => row.title), ['Team first question']);
});

test('team routine projections and run aggregates retain scheduling and receipt semantics', async () => {
  const routines = await scoped('routines.list', 4);
  assert.deepEqual(routines.rows!.map(row => row.id).sort(), ['team-routine-1', 'team-routine-2', 'team-routine-disabled', 'team-routine-event']);
  const upcoming = await scoped('routines.upcoming', 2, { days: 1 });
  assert.deepEqual(upcoming.rows!.map(row => row.routineId).sort(), ['team-routine-1', 'team-routine-2']);
  const recent = await scoped('runs.recent', 2, { limit: 1 });
  assert.deepEqual(recent.rows!.map(row => row.id), ['team-failure']);
  const counts = await scoped('runs.counts', 2);
  assert.deepEqual(counts.value, { completed: 1, failed: 1, running: 0, queued: 0 });
  const states = await scoped('runs.series', 2, { group: 'state' });
  assert.deepEqual(states.rows, ['completed', 'failed', 'running', 'queued'].map((state, i) => ({ state, value: i < 2 ? 1 : 0 })));
  const days = await scoped('runs.series', 2);
  assert.equal(days.rows!.reduce((sum, row) => sum + Number(row.value), 0), 2);
});

test('handoffs match either same-account endpoint once, while loops and outputs match their agent', async () => {
  const limited = await scoped('handoffs.list', 3, { limit: 1 });
  assert.deepEqual(limited.rows!.map(row => row.id), ['team-internal']);
  const handoffs = await scoped('handoffs.list', 3);
  assert.deepEqual(handoffs.rows!.map(row => row.id), ['team-internal', 'team-received', 'team-sent']);
  const loops = await scoped('loops.list', 2, { limit: 1 });
  assert.deepEqual(loops.rows!.map(row => row.id), ['team-loop-2']);
  const outputs = await scoped('outputs.recent', 2, { limit: 1 });
  assert.deepEqual(outputs.rows!.map(row => row.id), ['team-output-2']);
});

test('team handoffs require eligible endpoints and sender-owned output; legacy requests retain their filters', async () => {
  for (const params of [{}, { botId: first }]) {
    const result = await executor.execute(a.id, { key: 'legacy', source: 'handoffs.list', params });
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(result.count, 'botId' in params ? 8 : 10);
    const ids = result.rows!.map(row => row.id);
    for (const id of ['hidden-sender', 'hidden-recipient', 'room-recipient', 'child-recipient', 'incorrect-sender-output']) {
      assert.ok(ids.includes(id), id);
    }
    assert.ok(!ids.includes('foreign-endpoint') && !ids.includes('foreign-source-output'));
  }
  const result = await scoped('handoffs.list', 3, { botIds: [first, second, hidden, child] });
  assert.deepEqual(result.rows!.map(row => row.id), ['team-internal', 'team-received', 'team-sent']);
});

test('team ownership is checked on warm cache hits', async () => {
  await scoped('bots.list', 2, { limit: 2 });
  const reassign = db.prepare('UPDATE bots SET user_id=? WHERE id=?');
  reassign.run(b.id, second);
  try {
    const result = await read('bots.list', { limit: 2 });
    assert.ok(!result.ok && result.code === 'not_found', JSON.stringify(result));
  } finally { reassign.run(a.id, second); }
});

test('saved dashboard contexts and team-source references require owned agents', () => {
  const service = new SqliteUiConfigService(db, { flag: () => 'on', clock: () => at, metrics: () => {} });
  const doc = structuredClone(DEFAULT_CONFIG);
  const dashboard = {
    id: 'd_teamdata', name: 'Team fixture', icon: 'layout-dashboard' as const,
    context: { leadBotId: first, botIds, goal: 'Review project tasks' },
    widgets: [
      { id: 'w_teamdata', type: 'stat' as const, span: 4 as const, rows: 1 as const,
        source: { id: 'tasks.counts' as const, params: { botIds } }, options: { field: 'total' } },
    ],
  };
  const paths = ['/dashboards/0/context/botIds/0', '/dashboards/0/widgets/0/source/params/botIds/0'];
  const saved = service.replace(a.id, { ...doc, dashboards: [dashboard] }, 0, 'user');
  assert.ok(saved.ok, JSON.stringify(saved));
  assert.deepEqual(saved.doc.dashboards[0].context, dashboard.context);
  for (const path of paths) {
    const operation = [{ op: 'replace' as const, path, value: foreign }];
    const preview = previewPatch(saved.doc, operation, { ctx: { botIds } });
    assert.ok(!preview.ok && preview.errors[0].code === 'not_found');
    const rejected = service.patch(a.id, operation, saved.revision, 'user');
    assert.ok(!rejected.ok && rejected.errors[0].code === 'not_found');
    const roomRejected = service.patch(a.id, [{ op: 'replace', path, value: room }], saved.revision, 'user');
    assert.ok(!roomRejected.ok && roomRejected.errors[0].code === 'not_found');
  }

  const exported = service.export(a.id);
  assert.deepEqual(exported.dashboards[0].context, {
    leadBotId: 'Fixture A Bot 1', botIds: ['Fixture A Bot 2', 'Fixture A Bot 1'], goal: 'Review project tasks',
  });
  assert.deepEqual(exported.dashboards[0].widgets[0].source?.params, { botIds: ['Fixture A Bot 2', 'Fixture A Bot 1'] });
  const own = service.importPreview(a.id, exported);
  assert.ok(own.ok, JSON.stringify(own));
  assert.deepEqual(service.getPreview(a.id, own.previewId)?.result, saved.doc);

  const rename = db.prepare('UPDATE bots SET name=? WHERE id=?');
  const firstPeer = `${b.id}-bot-1`, secondPeer = `${b.id}-bot-2`;
  const missing = service.importPreview(b.id, exported);
  assert.ok(missing.ok, JSON.stringify(missing));
  assert.deepEqual(missing.warnings.map(warning => warning.code), ['not_found', 'not_found']);
  rename.run('Fixture A Bot 1', firstPeer);
  const partial = service.importPreview(b.id, exported);
  assert.ok(partial.ok, JSON.stringify(partial));
  assert.deepEqual(partial.warnings.map(warning => warning.code), ['not_found', 'not_found']);
  const partialDashboard = service.getPreview(b.id, partial.previewId)?.result.dashboards[0];
  assert.equal(partialDashboard?.context, undefined);
  assert.deepEqual(partialDashboard?.widgets, []);

  rename.run('Fixture A Bot 2', secondPeer);
  const remapped = service.importPreview(b.id, exported);
  assert.ok(remapped.ok, JSON.stringify(remapped));
  const remappedDashboard = service.getPreview(b.id, remapped.previewId)?.result.dashboards[0];
  assert.deepEqual(remappedDashboard?.context, { ...dashboard.context, leadBotId: firstPeer, botIds: [secondPeer, firstPeer] });
  assert.deepEqual(remappedDashboard?.widgets[0].source?.params, { botIds: [secondPeer, firstPeer] });
});
