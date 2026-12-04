import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { Hono } from 'hono';
import type { AuthVars } from '../../server/src/lib/auth.js';
import type { DashboardGuideDependencies, DashboardGuideIntegrations } from '../../server/src/ui/dashboard-guide.js';
import type { DashboardGuideTurnInput } from '../../server/src/ui-config/dashboard-guide.js';
import type { IntegrationWidgetOptions } from '../../server/src/ui-config/integration-widget.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-guide-test-'));
Object.assign(process.env, {
  NODE_ENV: 'test', SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1', DB_PATH: ':memory:',
  FILES_DIR: path.join(temp, 'files'), CLI_PROFILES_DIR: path.join(temp, 'profiles'), SESSION_SECRET: 'guide-test',
  COMPUTER_PROVIDER: 'local', INKBOX_TUNNEL: '0', LLM_PROVIDER: 'direct',
  DIRECT_API_KEY: 'fixture-key', DIRECT_BASE_URL: 'https://mock-model.example.test/v1', OPENROUTER_API_KEY: '',
});
const { db } = await import('../../server/src/db.js');
const { initSubagents } = await import('../../server/src/agent/subagents.js');
const { initRooms } = await import('../../server/src/agent/rooms.js');
const { initUiDatabase } = await import('../../server/src/ui/db.js');
await import('../../server/src/handoffs/db.js');
initSubagents(); initRooms(); initUiDatabase(db);
const { DashboardBuilder } = await import('../../server/src/ui/dashboard-builder.js');
const { createDashboardGuide, DashboardGuide } = await import('../../server/src/ui/dashboard-guide.js');
const { createDashboardGuideApi } = await import('../../server/src/ui/dashboard-guide-routes.js');
const { dashboardGuideProposalSchema, dashboardGuideSourcePreferencesSchema, dashboardGuideTurnSchema } = await import('../../server/src/ui-config/dashboard-guide.js');
const { prepareCliRequest } = await import('../../server/src/cli/responses.js');
const { projectIntegrationResult } = await import('../../server/src/ui/integration-data.js');

const user = 'fixture-owner';
const foreignUser = 'fixture-outsider';
const lead = 'bot-editor';
const teammate = 'bot-design';
const foreignBot = 'bot-foreign';
const hidden = 'bot-hidden';
for (const id of [user, foreignUser]) {
  db.prepare('INSERT INTO users(id,name,email,created_at) VALUES(?,?,?,1)').run(id, id, `${id}@example.test`);
}
for (const [id, owner, name, isHidden] of [
  [lead, user, 'Editor', 0], [teammate, user, 'Design', 0], [foreignBot, foreignUser, 'PRIVATE_FOREIGN', 0], [hidden, user, 'PRIVATE_HIDDEN', 1],
] as const) {
  db.prepare(`
    INSERT INTO bots(id,user_id,name,description,instructions,model,hidden,created_at,updated_at)
    VALUES(?,?,?,'Make campaign content','PRIVATE_RAW_INSTRUCTIONS','fixture-selected-model',?,1,1)
  `).run(id, owner, name, isHidden);
}
db.prepare(`INSERT INTO bot_setups(bot_id,brief,source,updated_at) VALUES(?,?,'{}',1)`).run(lead, JSON.stringify({
  purpose: 'Review content and coordinate banners.',
  responsibilities: ['Create LinkedIn drafts.'],
  success_criteria: ['Supply final campaigns with accessible banners.'],
  context_summary: 'PRIVATE_CONTEXT',
}));
db.prepare(`INSERT INTO tasks(id,bot_id,title,state,created_at,updated_at) VALUES('task-editor',?,'Ready for edits','working',1,1)`).run(lead);
const builder = new DashboardBuilder(db);
after(() => { db.close(); fs.rmSync(temp, { recursive: true, force: true }); });

const input: DashboardGuideTurnInput = { leadBotId: lead, botIds: [lead, teammate], goal: 'Build my LinkedIn campaign dashboard', messages: [] };
const question = { id: 'strategy', prompt: 'Which campaign strategy should the gallery show?', options: ['Spring launch', 'All campaigns'] };
const clarification = { message: 'I can combine campaign work and banner images.', questions: [question], limitations: [] };
const widget = { type: 'list', title: 'Work in progress', span: 6, rows: 4, source: { id: 'tasks.list', params: { state: 'working' } }, options: { fields: ['title', 'botName'] } } as const;
const proposal = { name: 'Campaign delivery', widgets: [widget], widgetReasons: [{ index: 0, reason: 'Shows each agent’s current work.' }] };
const submission = (value: unknown = proposal) => ({ message: 'Review active work and published assets in one place.', questions: [], limitations: [], proposal: value });
const call = (name: string, args: unknown, callId = name) => ({
  type: 'function_call', name, call_id: callId, arguments: JSON.stringify(args),
});
const reply = (...calls: unknown[]) => ({ output: calls });
const signal = () => new AbortController().signal;

test('source preferences trim instructions and bound unique connection IDs', () => {
  const preferences = { agentData: false, connectionIds: Array.from({ length: 30 }, (_, index) => `conn-${index}`) };
  assert.deepEqual(dashboardGuideSourcePreferencesSchema.parse({ ...preferences, instructions: `  ${'x'.repeat(1000)} \n` }),
    { ...preferences, instructions: 'x'.repeat(1000) });
  for (const bad of [
    { ...preferences, instructions: 'x'.repeat(1001) }, { ...preferences, connectionIds: [...preferences.connectionIds, 'conn-extra'] },
    { ...preferences, connectionIds: ['conn-fixture', 'conn-fixture'] }, { ...preferences, connectionIds: ['bad/id'] },
    { connectionIds: [] }, { agentData: true },
  ]) assert.equal(dashboardGuideTurnSchema.safeParse({ ...input, sourcePreferences: bad }).success, false);
  assert.deepEqual(dashboardGuideTurnSchema.parse({ ...input, sourcePreferences: { agentData: true, connectionIds: [] } }).sourcePreferences,
    { agentData: true, connectionIds: [] });
  assert.equal(Object.hasOwn(dashboardGuideTurnSchema.parse(input), 'sourcePreferences'), false);
});

type Model = ReturnType<DashboardGuideDependencies['resolveModel']>;
function fixture(steps: Array<ReturnType<typeof reply> | Model['invoke']>, overrides: Partial<DashboardGuideDependencies> = {}, subscription = false) {
  const calls: Array<{ body: Parameters<Model['invoke']>[0]; signal: AbortSignal }> = [];
  const records: unknown[] = [];
  const selected: Array<[string, string]> = [];
  const guide = new DashboardGuide({
    builder,
    checkBudget: () => {},
    resolveModel: (owner, bot) => {
      selected.push([owner, bot]);
      return {
        model: subscription ? 'codex/fixture-subscription' : 'fixture-selected-model', subscription,
        invoke: async (body, requestSignal) => {
          calls.push({ body: structuredClone(body), signal: requestSignal });
          const step = steps.shift();
          assert.ok(step, 'model should only be called for scripted turns');
          return typeof step === 'function' ? step(body, requestSignal) : step;
        },
        async record(response) { records.push(response); },
      };
    },
    ...overrides,
  });
  return { guide, calls, records, selected };
}

function toolOutput(body: Parameters<Model['invoke']>[0], callId: string) {
  const message = body.input.find(item => item.type === 'function_call_output' && item.call_id === callId);
  assert.ok(message, `Expected tool result for ${callId}`);
  return JSON.parse(message.output);
}

test('real Responses client uses the selected agent, records usage and asks then plans without saving work', async () => {
  const modelBodies: Record<string, any>[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (request, init) => {
    const url = String(request instanceof Request ? request.url : request);
    assert.equal(url, 'https://mock-model.example.test/v1/responses');
    const body = JSON.parse(String(init?.body));
    modelBodies.push(body);
    const action = modelBodies.length === 1 ? call('clarify_dashboard', clarification) : call('submit_dashboard', submission());
    return Response.json({ id: `guide-response-${modelBodies.length}`, output: [action], usage: { input_tokens: 40, output_tokens: 12, cost: 0.001 } });
  };
  const checkNoWrites = () => ['rows', 'agent_jobs', 'ui_config', 'ui_previews', 'ui_widget_runs'].map(table =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
  const before = checkNoWrites();
  try {
    const guide = createDashboardGuide(db);
    const first = await guide.turn(user, input, signal());
    assert.equal(first.status, 'clarification');
    assert.deepEqual(first.questions, [question]);
    const second = await guide.turn(user, { ...input, messages: [
      { role: 'assistant', content: first.message + ' ' + first.questions[0].prompt },
      { role: 'user', content: 'Spring launch.' },
    ] }, signal());
    assert.equal(second.status, 'proposal');
    assert.deepEqual(second.proposal.widgets[0].source?.params.botIds, [lead, teammate]);
    assert.deepEqual(second.proposal.widgetReasons, proposal.widgetReasons);
    assert.ok(dashboardGuideProposalSchema.safeParse(second.proposal).success);
    assert.equal(modelBodies.length, 2);
    assert.ok(modelBodies.every(body => body.model === 'fixture-selected-model' && body.store === false && body.max_output_tokens <= 4096));
    assert.ok(modelBodies.every(body => body.tools.every((tool: any) => tool.type === 'function' && !/shell|write|exec/.test(tool.name))));
    assert.match(JSON.stringify(modelBodies[1]), /Spring launch/);
    assert.doesNotMatch(JSON.stringify(modelBodies), /PRIVATE_RAW_INSTRUCTIONS|PRIVATE_FOREIGN/);
    assert.deepEqual(checkNoWrites(), before);
    const usage = db.prepare("SELECT user_id,bot_id,request_id FROM usage_events WHERE request_id LIKE 'guide-response-%' ORDER BY request_id").all();
    assert.deepEqual(usage, [1, 2].map(index => ({ user_id: user, bot_id: lead, request_id: `guide-response-${index}` })));
  } finally { globalThis.fetch = originalFetch; }
});

test('the subscription request exposes only guide actions and returns selected-agent grounding', async () => {
  const { guide, calls, records, selected } = fixture([
    reply(call('read_agent_context', {}), call('read_agent_work_suggestions', {})),
    reply(call('submit_dashboard', submission())),
  ], {}, true);
  const progress: string[] = [];
  const result = await guide.turn(user, input, signal(), { progress: message => progress.push(message) });
  assert.equal(result.status, 'proposal');
  assert.deepEqual(selected, [[user, lead]]);
  assert.equal(records.length, 2);
  assert.ok(progress.some(message => /Validating/.test(message)));
  assert.equal(calls[0].body.swarm_management_review, true);
  const cli = prepareCliRequest(calls[0].body, true);
  assert.equal(cli.nativeTools, undefined);
  assert.deepEqual(cli.actionNames, ['read_agent_context', 'read_agent_work_suggestions', 'clarify_dashboard', 'submit_dashboard']);
  const context = JSON.stringify(calls[1].body.input);
  assert.match(context, /Create LinkedIn drafts/);
  assert.match(context, /recorded task/);
  assert.doesNotMatch(context, /PRIVATE_FOREIGN|PRIVATE_HIDDEN|PRIVATE_CONTEXT|PRIVATE_RAW_INSTRUCTIONS/);
});

test('foreign/hidden selections and forged draft sources are rejected before the model', async () => {
  const { guide, calls, selected } = fixture([]);
  for (const bad of [foreignBot, hidden, 'missing-agent']) {
    await assert.rejects(guide.turn(user, { ...input, botIds: [lead, bad] }, signal()), /selected agents are unavailable/);
  }
  await assert.rejects(guide.turn(foreignUser, input, signal()), /selected agents are unavailable/);
  const draft = dashboardGuideTurnSchema.parse({ ...input, proposal: {
    ...proposal, widgets: [{ ...widget, source: { ...widget.source, params: { botIds: [foreignBot] } } }],
  } });
  await assert.rejects(guide.turn(user, draft, signal()), /selected team/);
  assert.deepEqual(calls, []);
  assert.deepEqual(selected, []);
});

test('invalid model proposals can be corrected through a bounded validation tool result', async () => {
  const fake = { ...proposal, widgets: [{ ...widget, options: { fields: ['unsupported_field'] } }] };
  const { guide, calls } = fixture([
    reply(call('submit_dashboard', submission(fake), 'invalid')),
    reply(call('submit_dashboard', submission(), 'fixed')),
  ]);
  const result = await guide.turn(user, input, signal());
  assert.equal(result.status, 'proposal');
  assert.equal(Object.hasOwn(JSON.parse(calls[0].body.input.find(item => item.role === 'user').content), 'sourcePreferences'), false);
  assert.match(JSON.stringify(calls[1].body.input), /Choose unique fields from this source/);
  const forbidden = fixture([reply(call('execute_shell', { command: 'false' }))]);
  await assert.rejects(forbidden.guide.turn(user, input, signal()), { code: 'invalid_model_response' });
});

const connection = { id: 'conn-fixture', revision: 2, label: 'Campaign board', toolkit: 'fixture' };
const toolSlug = 'FIXTURE_LIST_CAMPAIGNS';
const integrationOptions: IntegrationWidgetOptions = {
  connectionId: connection.id, connectionRevision: connection.revision, toolSlug, arguments: { limit: 10 },
  display: 'stat', aggregation: 'count', rowsPath: ['records'],
};
function connector(ownedConnections = () => [connection]) {
  const calls: Array<[string, string]> = [];
  const integrations: DashboardGuideIntegrations = {
    async listConnections(owner) { calls.push(['connections', owner]); return owner === user ? ownedConnections() : []; },
    async discover(owner) {
      calls.push(['discover', owner]);
      return { connection, tools: [{ slug: toolSlug, description: 'List campaign records', parameters: { type: 'object' }, readOnly: true, advanced: false }] };
    },
    async preview(owner, options) {
      calls.push(['preview', owner]);
      return projectIntegrationResult({ records: [{ name: 'PRIVATE_ROW_VALUE' }], nextPage: 'PRIVATE_CURSOR' }, options, 100, true);
    },
  };
  return { integrations, calls };
}

test('connected proposals require exact mapped previews from owned read discovery and disclose partial data', async () => {
  const { integrations, calls: reads } = connector();
  const dataWidget = { type: 'integration', title: 'Campaigns on this page', span: 4, rows: 1, options: integrationOptions };
  const { guide, calls } = fixture([
    reply(call('list_connected_apps', {})),
    reply(call('discover_connected_reads', { connectionId: connection.id })),
    reply(call('preview_connected_read', integrationOptions)),
    reply(call('submit_dashboard', submission({ name: 'Live campaigns', widgets: [
      dataWidget, { type: 'gallery', title: 'Campaign banners', span: 8, rows: 4, options: { query: 'LinkedIn' } },
    ] }))),
  ], { integrations });
  const result = await guide.turn(user, input, signal());
  assert.equal(result.status, 'proposal');
  assert.deepEqual(reads, [['connections', user], ['discover', user], ['preview', user], ['connections', user]]);
  assert.deepEqual(result.proposal.widgets[1].options.botIds, [lead, teammate]);
  assert.ok(result.limitations.some(text => /partial results/.test(text)));
  assert.ok(result.limitations.some(text => /refresh settings/.test(text)));
  assert.doesNotMatch(JSON.stringify(calls[3].body.input), /PRIVATE_ROW_VALUE|PRIVATE_CURSOR/);
});

test('explicit connected sources filter the owned list before its cap and reject other reads and proposals', async () => {
  const unselected = { ...connection, id: 'conn-unselected', label: 'Unselected account' };
  const { integrations, calls: reads } = connector(() => [
    ...Array.from({ length: 30 }, (_, index) => ({ ...connection, id: `conn-extra-${index}` })), unselected, connection,
  ]);
  const dataWidget = { type: 'integration', title: 'Campaigns on this page', span: 4, rows: 1, options: integrationOptions };
  const unselectedOptions = { ...integrationOptions, connectionId: unselected.id };
  const { guide, calls } = fixture([
    reply(call('list_connected_apps', {}, 'list')),
    reply(
      call('discover_connected_reads', { connectionId: unselected.id }, 'unselected-discovery'),
      call('preview_connected_read', unselectedOptions, 'unselected-preview'),
      call('discover_connected_reads', { connectionId: 'conn-foreign' }, 'foreign-discovery'),
    ),
    reply(call('discover_connected_reads', { connectionId: connection.id })),
    reply(call('preview_connected_read', integrationOptions)),
    reply(call('submit_dashboard', submission({ name: 'Wrong connection', widgets: [{ ...dataWidget, options: unselectedOptions }] }), 'unselected-proposal')),
    reply(call('submit_dashboard', submission({ name: 'Selected connection', widgets: [dataWidget] }), 'selected-proposal')),
  ], { integrations });
  const result = await guide.turn(user, { ...input, sourcePreferences: { agentData: false, connectionIds: [connection.id, 'conn-foreign'] } }, signal());
  assert.equal(result.status, 'proposal');
  assert.deepEqual(result.proposal.widgets[0].options, integrationOptions);
  const listed = toolOutput(calls[1].body, 'list');
  assert.deepEqual(listed.connections, [connection]);
  assert.match(listed.message, /Reconnect it or change Data sources/);
  for (const callId of ['unselected-discovery', 'unselected-preview', 'unselected-proposal']) {
    assert.match(toolOutput(calls.at(-1)!.body, callId).error, /connected account selected for this dashboard/);
  }
  assert.match(toolOutput(calls.at(-1)!.body, 'foreign-discovery').error, /List owned connected accounts/);
  assert.deepEqual(reads, [['connections', user], ['discover', user], ['preview', user], ['connections', user]]);
});

test('narrowed sources leave the current draft discussable and reject agent data and galleries in new proposals', async () => {
  const { integrations, calls: reads } = connector();
  let recommendations = 0;
  const gallery = { type: 'gallery', title: 'Campaign banners', span: 8, rows: 3, options: {} };
  const connected = { type: 'integration', title: 'Campaigns on this page', span: 4, rows: 1, options: integrationOptions };
  const note = { type: 'note', title: 'Scope reminders', span: 6, rows: 2, options: { text: 'Discuss the fields available for the next review.' } };
  const { guide, calls } = fixture([
    reply(call('read_agent_context', {}, 'roles'), call('read_agent_work_suggestions', {}, 'suggestions')),
    reply(call('submit_dashboard', submission({ name: 'Task results', widgets: [widget] }), 'source-proposal')),
    reply(call('submit_dashboard', submission({ name: 'Local images', widgets: [gallery] }), 'gallery-proposal')),
    reply(call('submit_dashboard', submission({ name: 'Reminders', widgets: [note] }), 'notes-proposal')),
  ], {
    integrations,
    builder: { context: owner => builder.context(owner), recommend: (owner, options) => { recommendations++; return builder.recommend(owner, options); } },
  });
  const instructions = 'Use the current quarter only. Ask if the provider has no matching date field.';
  const result = await guide.turn(user, {
    ...input, proposal: { name: 'Earlier draft', widgets: [widget, gallery, connected] },
    sourcePreferences: { agentData: false, connectionIds: [], instructions: `  ${instructions}  ` },
  }, signal());
  assert.equal(result.status, 'proposal');
  assert.deepEqual(result.proposal.widgets, [note]);
  const first = calls[0].body;
  const grounding = JSON.parse(first.input.find(item => item.role === 'user').content);
  assert.deepEqual(grounding.sourcePreferences, { agentData: false, connectionIds: [], instructions });
  assert.deepEqual(grounding.currentDraft.widgets.map((item: { type: string }) => item.type), ['list', 'gallery', 'integration']);
  assert.ok(grounding.selectedAgents.every((item: object) => !Object.hasOwn(item, 'evidence')));
  assert.match(first.input[0].content, /Follow sourcePreferences\.instructions within the allowed sources/);
  assert.match(first.input[0].content, /select the account in Data sources/);
  const advertised = JSON.parse(first.input[1].content);
  assert.deepEqual(advertised.registry.sources, []);
  assert.deepEqual(advertised.registry.widgets.map((item: { type: string }) => item.type), ['note']);
  assert.equal(advertised.connectedReadsAvailable, false);
  assert.ok(first.tools.every(tool => !tool.name.includes('connected')));
  const completed = calls.at(-1)!.body;
  const roles = toolOutput(completed, 'roles');
  assert.match(JSON.stringify(roles), /Create LinkedIn drafts/);
  assert.ok(roles.agents.every((item: object) => !Object.hasOwn(item, 'evidence')));
  assert.deepEqual(roles.relationships, []);
  assert.deepEqual(toolOutput(completed, 'suggestions').suggestions, []);
  for (const callId of ['source-proposal', 'gallery-proposal']) assert.match(toolOutput(completed, callId).error, /Agent data is turned off/);
  assert.equal(recommendations, 0);
  assert.deepEqual(reads, []);
});

test('agent-only preferences keep local suggestions and can ground a gallery query in source instructions', async () => {
  const { integrations, calls: reads } = connector();
  const gallery = { type: 'gallery', title: 'Campaign banners', span: 8, rows: 3, options: { query: 'Winter release' } };
  const { guide, calls } = fixture([
    reply(call('read_agent_work_suggestions', {}, 'local')),
    reply(call('submit_dashboard', submission({ name: 'Release assets', widgets: [gallery] }))),
  ], { integrations });
  const result = await guide.turn(user, {
    ...input, sourcePreferences: { agentData: true, connectionIds: [], instructions: 'Show only Winter release images.' },
  }, signal());
  assert.equal(result.status, 'proposal');
  assert.deepEqual(result.proposal.widgets[0].options, { query: 'Winter release', botIds: [lead, teammate] });
  assert.ok(toolOutput(calls[1].body, 'local').suggestions.length > 0);
  assert.ok(calls[0].body.tools.every(tool => !tool.name.includes('connected')));
  assert.deepEqual(reads, []);

  const unsupported = fixture([reply(call('list_connected_apps', {}))], { integrations });
  await assert.rejects(unsupported.guide.turn(user, { ...input, sourcePreferences: { agentData: true, connectionIds: [] } }, signal()),
    { code: 'invalid_model_response' });
  assert.deepEqual(reads, []);
});

for (const change of ['revoked', 'revised'] as const) {
  test(`rejects a connected proposal when the account is ${change} after the mapped preview`, async () => {
    let owned = [connection];
    const { integrations, calls: reads } = connector(() => owned);
    let generating!: () => void;
    let resume!: () => void;
    const paused = new Promise<void>(resolve => { generating = resolve; });
    const resumeGeneration = new Promise<void>(resolve => { resume = resolve; });
    const draft = submission({ name: 'Campaign count', widgets: [
      { type: 'integration', title: 'Campaigns on this page', span: 4, rows: 1, options: integrationOptions },
    ] });
    const { guide } = fixture([
      reply(call('list_connected_apps', {})),
      reply(call('discover_connected_reads', { connectionId: connection.id })),
      reply(call('preview_connected_read', integrationOptions)),
      async () => {
        generating();
        await resumeGeneration;
        return change === 'revoked' ? reply(call('submit_dashboard', draft))
          : reply({ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(draft) }] });
      },
    ], { integrations });
    const pending = guide.turn(user, input, signal());
    await paused;
    owned = change === 'revoked' ? [] : [{ ...connection, revision: connection.revision + 1 }];
    resume();
    await assert.rejects(pending, { code: 'connection_changed', status: 409, retryable: true });
    assert.deepEqual(reads, [['connections', user], ['discover', user], ['preview', user], ['connections', user]]);
  });
}

test('forged connection IDs and altered widget mappings never execute or emit unverified configurations', async () => {
  const { integrations, calls: reads } = connector();
  const configuration = { ...integrationOptions, arguments: { limit: 20 } };
  const fake = submission({ name: 'Forged connected proposal', widgets: [
    { type: 'integration', title: 'Number of campaigns', span: 4, rows: 1, options: configuration },
  ] });
  const { guide, calls } = fixture([
    reply(call('discover_connected_reads', { connectionId: 'conn-foreign' }, 'foreign')),
    reply(call('list_connected_apps', {})),
    reply(call('discover_connected_reads', { connectionId: connection.id }, 'owned')),
    reply(call('preview_connected_read', integrationOptions)),
    reply(call('submit_dashboard', fake)),
    reply({ type: 'message', content: [{ type: 'output_text', text: 'Unstructured fallback not accepted.' }] }),
  ], { integrations });
  await assert.rejects(guide.turn(user, input, signal()), { code: 'invalid_model_response' });
  assert.deepEqual(reads, [['connections', user], ['discover', user], ['preview', user]]);
  assert.match(JSON.stringify(calls.at(-1)?.body.input), /Preview the exact mapped options/);
});

test('gallery strategies must come from the user or saved role context', async () => {
  const gallery = { type: 'gallery', title: 'Banners', span: 8, rows: 4, options: { query: 'Invented campaign' } };
  const { guide, calls } = fixture([
    reply(call('submit_dashboard', submission({ name: 'Campaign images', widgets: [gallery] }), 'invented')),
    reply(call('submit_dashboard', submission({ name: 'Campaign images', widgets: [{ ...gallery, options: { query: 'Spring launch' } }] }), 'grounded')),
  ]);
  const outcome = await guide.turn(user, { ...input, messages: [{ role: 'user', content: 'Show Spring launch banners.' }] }, signal());
  assert.equal(outcome.status, 'proposal');
  assert.match(JSON.stringify(calls[1].body.input), /Use a gallery search phrase from the user/);
  assert.deepEqual(outcome.proposal.widgets[0].options, { query: 'Spring launch', botIds: [lead, teammate] });
  assert.ok(outcome.limitations.some(message => /saved metadata/.test(message)));
});

test('provider errors are honest, retries keep history, and the account cap runs before invocation', async () => {
  const { guide, calls } = fixture([
    async () => { throw new Error('PRIVATE_PROVIDER_ERROR'); },
    reply(call('clarify_dashboard', clarification)),
  ]);
  const prior = { ...input, messages: [{ role: 'user', content: 'Keep my existing work.' }] } satisfies DashboardGuideTurnInput;
  await assert.rejects(guide.turn(user, prior, signal()), (error: any) =>
    error.code === 'provider_unavailable' && error.retryable && !/PRIVATE_PROVIDER_ERROR/.test(error.message));
  assert.equal((await guide.turn(user, prior, signal())).status, 'clarification');
  assert.match(JSON.stringify(calls[1].body.input), /Keep my existing work/);
  const limited = fixture([], { checkBudget() { throw new Error('Budget was checked'); } });
  await assert.rejects(limited.guide.turn(user, input, signal()), /Budget was checked/);
  assert.equal(limited.calls.length, 0);
});

test('abort stops waiting for the model, suppresses late replies, and frees the account to retry', async () => {
  let started!: () => void;
  let finish!: (value: ReturnType<typeof reply>) => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const { guide, calls, records } = fixture([
    async () => { started(); return new Promise(resolve => { finish = resolve; }); },
    reply(call('clarify_dashboard', clarification)),
  ]);
  const controller = new AbortController();
  const running = guide.turn(user, input, controller.signal);
  await ready;
  await assert.rejects(guide.turn(user, input, signal()), { code: 'turn_in_progress' });
  controller.abort();
  await assert.rejects(running, { code: 'cancelled', status: 499 });
  assert.equal(calls[0].signal.aborted, true);
  finish(reply(call('submit_dashboard', submission())));
  assert.equal((await guide.turn(user, input, signal())).status, 'clarification');
  assert.equal(records.length, 1);
});

test('turn API streams progress and result and contains provider failures', async () => {
  const { guide } = fixture([
    reply(call('clarify_dashboard', clarification)),
    async () => { throw new Error('PRIVATE_PROVIDER_ERROR'); },
  ]);
  const api = new Hono<AuthVars>();
  api.use('*', async (c, next) => {
    c.set('user', { id: user, name: 'Fixture', email: 'fixture@example.test', avatarUrl: null });
    await next();
  });
  api.route('/dashboard-guide', createDashboardGuideApi(db, guide));
  const response = await api.request('/dashboard-guide/turn', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' }, body: JSON.stringify(input),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
  const events = (await response.text()).split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
  assert.equal(events[0].type, 'progress');
  assert.equal(events.at(-1).type, 'result');
  assert.equal(events.at(-1).response.requestId, response.headers.get('x-request-id'));
  const retry = await api.request('/dashboard-guide/turn', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  });
  assert.equal(retry.status, 503);
  const error = await retry.json();
  assert.equal(error.code, 'provider_unavailable');
  assert.equal(error.retryable, true);
  assert.doesNotMatch(JSON.stringify(error), /PRIVATE_PROVIDER_ERROR/);
});

test('closing the progress stream cancels an in-flight connector read', async () => {
  let started!: (signal: AbortSignal) => void;
  const inPreview = new Promise<AbortSignal>(resolve => { started = resolve; });
  const { integrations } = connector();
  integrations.preview = async (_owner, _options, requestSignal) => {
    started(requestSignal);
    return new Promise((_, reject) => requestSignal.addEventListener('abort', () => reject(requestSignal.reason), { once: true }));
  };
  const { guide } = fixture([
    reply(call('list_connected_apps', {})),
    reply(call('discover_connected_reads', { connectionId: connection.id })),
    reply(call('preview_connected_read', integrationOptions)),
  ], { integrations });
  const api = new Hono<AuthVars>();
  api.use('*', async (c, next) => {
    c.set('user', { id: user, name: 'Fixture', email: 'fixture@example.test', avatarUrl: null });
    await next();
  });
  api.route('/', createDashboardGuideApi(db, guide));
  const response = await api.request('/turn', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' }, body: JSON.stringify(input),
  });
  const previewSignal = await inPreview;
  await response.body?.cancel();
  assert.equal(previewSignal.aborted, true);
});

test('a bounded planning timeout returns a distinct retryable error', async () => {
  const { guide } = fixture([async () => new Promise(() => {})], { timeoutMs: () => 10 });
  const keepAlive = setTimeout(() => {}, 100);
  try { await assert.rejects(guide.turn(user, input, signal()), { code: 'timeout', status: 504, retryable: true }); }
  finally { clearTimeout(keepAlive); }
});
