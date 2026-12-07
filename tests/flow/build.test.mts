import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import { buildFlowModel, flowInputsHash, stepHash, scheduleLabel, type FlowInputs } from '../../server/src/flow/build.js';
import { fixtures } from './fixtures.mjs';

for (const [name, input] of Object.entries(fixtures)) test(`golden model: ${name}`, () => {
  const actual = JSON.stringify(buildFlowModel(input), null, 2) + '\n';
  assert.equal(actual, fs.readFileSync(new URL(`golden/${name}.json`, import.meta.url), 'utf8'));
  assert.ok(Buffer.byteLength(actual) < 12 * 1024);
  const model = buildFlowModel(input);
  assert.equal(model.v, 2);
  assert.deepEqual(model.lanes.map(l => l.id), ['triggers','inputs','sources','steps','memory','handoffs','outputs']);
  for (const lane of model.lanes) { assert.ok(lane.nodes.length <= (lane.id === 'steps' ? 12 : 8), lane.id); assert.ok(lane.emptyText, lane.id); }
  assert.equal(model.lanes[0].nodes[0].kind, 'message');
});
test('100 shuffled row orders produce byte identical models', () => {
  const expected = JSON.stringify(buildFlowModel(fixtures.rich));
  for (let i = 0; i < 100; i++) {
    const input = structuredClone(fixtures.rich);
    for (const key of ['routines','skills','apps','mcp','suggestions','links','loops'] as const) input[key].sort(() => Math.random() - 0.5);
    input.outputs.channels.reverse();
    assert.equal(JSON.stringify(buildFlowModel(input)), expected);
  }
});
test('every input class changes the hash; exact output counts invalidate cached copy', () => {
  const base = fixtures.rich, hash = flowInputsHash(base);
  const mutations: ((i: FlowInputs) => void)[] = [i => i.bot.instructions += '\n4. Send results', i => i.bot.name += ' updated', i => i.bot.avatar += 'green', i => i.skills[0].body += ' Updated', i => i.skills[0].name += ' Updated', i => i.routines[0].schedule = 'Daily', i => i.routines[0].enabled = false, i => i.apps[0].attention = true, i => i.mcp[0].enabled = false, i => i.suggestions.pop(), i => i.links[0].mode = 'auto', i => i.loops.pop(), i => i.knowledge = 0, i => i.outputs.channels.push('SMS'), i => i.outputs.files = 5, i => i.outputs.reports = 2, i => i.outputs.tasks = 4, i => i.outputs.purpose = 'A report'];
  for (const mutate of mutations) { const input = structuredClone(base); mutate(input); assert.notEqual(flowInputsHash(input), hash); }
  const noise = structuredClone(base); noise.knowledge = 5;
  assert.equal(flowInputsHash(noise), hash); assert.deepEqual(buildFlowModel(noise), buildFlowModel(base));
});
test('agent summary expires only when instructions or skills change', () => {
  const summary = { steps: [{ label: 'Check the sources', detail: 'Use the reference library' }] }, hash = stepHash(fixtures.rich);
  const model = (input: FlowInputs) => buildFlowModel(input, { version: 2, generatedAt: 1, summary, summaryHash: hash });
  assert.equal(model(fixtures.rich).source, 'agent+auto');
  const unrelated = structuredClone(fixtures.rich); unrelated.apps = []; assert.equal(model(unrelated).source, 'agent+auto');
  const stale = structuredClone(fixtures.rich); stale.skills[0].body += ' Updated';
  const steps = model(stale).lanes.find(l => l.id === 'steps')!.nodes;
  assert.equal(model(stale).source, 'auto'); assert.equal(steps[0].badge, 'From instructions');
  assert.ok(!steps.some(n => n.badge === 'Agent summary'));
});
test('all emitted node kinds have the specified destinations and stable ids', () => {
  const nodes = buildFlowModel(fixtures.rich).lanes.flatMap(l => l.nodes);
  // Definition nodes only. Runtime nodes (memory, sources, outputs) come from the reader, see server.test.mts.
  const targets: Record<string, RegExp> = { routine: /settings\/routines$/, event: /settings\/routines$/, message: /^#bot\/flow-rich$/, inbound_handoff: /details\/flow\?link=/, app: /^#settings\/apps$/, mcp: /^#settings\/mcp$/, step: /details\/setup\/responsibilities$/, skill: /settings\/skills$/, handoff_to: /details\/flow\?link=/, handoff_from: /details\/flow\?link=/, loop: /^#loop\// };
  assert.equal(new Set(nodes.map(n => n.id)).size, nodes.length);
  for (const node of nodes) { assert.match(node.target.hash, targets[node.kind], node.kind); assert.ok(node.label.length <= 60); assert.ok((node.detail?.length ?? 0) <= 240); for (const key of ['state','lastRun','nextRun','lastError']) assert.ok(Object.hasOwn(node, key), key); }
  for (const kind of Object.keys(targets)) assert.ok(nodes.some(n => n.kind === kind), kind);
});
test('no network or model calls in pure generation', () => {
  const previous = globalThis.fetch; globalThis.fetch = () => { throw new Error('Offline guard'); };
  try { for (const input of Object.values(fixtures)) buildFlowModel(input); } finally { globalThis.fetch = previous; }
});
test('new flow sources contain no forbidden punctuation or provider imports', () => {
  for (const dir of ['../../server/src/flow','../../web/src/flow']) for (const file of fs.readdirSync(new URL(dir, import.meta.url)).filter(f => /\.(ts|tsx|css)$/.test(f))) {
    const text = fs.readFileSync(new URL(`${dir}/${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(text, /[\u2013\u2014]/, file);
    if (file === 'build.ts' || file === 'cache.ts') assert.doesNotMatch(text, /from ['"].*(composio|llm|openai|agent\/loop)/);
  }
});

test('routine schedules use plain deterministic labels', () => {
  assert.equal(scheduleLabel('0 8 * * 1-5'), 'Weekdays 08:00');
  assert.equal(scheduleLabel('30 9 * * 1'), 'Mondays 09:30');
  assert.equal(scheduleLabel('event:GITHUB_NEW_ISSUE'), 'When github new issue');
});

// v2: outputs are recorded facts from the reader. Definition counts and the purpose never invent nodes.
test('Outputs lane holds only recorded output nodes; the purpose is a header, not an output', () => {
  for (const count of [0, 1, 8]) {
    const input = structuredClone(fixtures.rich);
    input.outputs = { files: count, reports: count, tasks: count, channels: ['chat'], purpose: 'Write weekly reports' };
    const model = buildFlowModel(input);
    assert.deepEqual(model.lanes.find(lane => lane.id === 'outputs')!.nodes, []);
    assert.equal(model.purpose, 'Write weekly reports');
  }
  const input = structuredClone(fixtures.rich);
  input.runtime = { outputs: [{ id: 'outputs:report:reports', kind: 'report', label: 'Reports', detail: '1 report. Latest: weekly.md', state: 'ok', target: { hash: '#bot/flow-rich/details/files/reports' } }] };
  assert.deepEqual(buildFlowModel(input).lanes.find(lane => lane.id === 'outputs')!.nodes.map(n => n.detail), ['1 report. Latest: weekly.md']);
});

test('lanes keep at most eight nodes and count the rest; the chat trigger is never cut', () => {
  const model = buildFlowModel(fixtures.many), lane = (id: string) => model.lanes.find(l => l.id === id)!;
  assert.equal(lane('triggers').nodes.length, 8); assert.equal(lane('triggers').more, 31 - 8); assert.equal(lane('triggers').nodes[0].kind, 'message');
  assert.equal(lane('inputs').nodes.length, 8); assert.equal(lane('inputs').more, 40 - 8);
  assert.deepEqual(lane('triggers').nodes.map(n => n.order), [0,1,2,3,4,5,6,7]);
});

test('empty and missing timezones read as UTC', () => {
  const input = structuredClone(fixtures.rich);
  input.routines[0].timezone = ''; input.routines[2].timezone = undefined;
  const routines = buildFlowModel(input).lanes[0].nodes.filter(n => n.kind === 'routine');
  assert.deepEqual(routines.map(n => n.detail), ['Mondays 09:00 · UTC', 'Weekdays 08:00 · UTC']);
});

test('safeText memo keys by hash, keeps only short inputs and stays bounded', async () => {
  const { safeText, safeTextMemoSize } = await import('../../server/src/flow/facts.js');
  const long = 'x '.repeat(4000) + 'password=private-value';
  const before = safeTextMemoSize();
  assert.doesNotMatch(safeText(long, 8000), /private-value/);
  assert.equal(safeTextMemoSize(), before, 'inputs over 512 characters are not memoized');
  assert.equal(safeText('token=abc123 done'), safeText('token=abc123 done'));
  for (let i = 0; i < 9000; i++) safeText(`label ${i}`);
  assert.ok(safeTextMemoSize() <= 4000);
});
