// node --import tsx --test --test-concurrency=1 tests/native-review-subscription.test.mts
// Real subscription adapter + authenticated local bridge protocol. No model
// executor mocks, installed CLIs, paid inference or external business actions.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, test } from 'node:test';
import { WebSocket } from 'ws';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'native-review-subscription-'));
const paidRequests: string[] = [];
// Both API routes have credentials, so a mistaken fallback is observable here.
const server = createServer((req, res) => {
  paidRequests.push(`${req.method} ${req.url}`);
  res.writeHead(503, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message: 'Paid API inference is forbidden in this test' } }));
});
server.listen(0, '127.0.0.1'); await once(server, 'listening');
const address = server.address(); assert.ok(address && typeof address !== 'string');
const base = `http://127.0.0.1:${address.port}`;
Object.assign(process.env, {
  NODE_ENV: 'test', SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1',
  DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'),
  SESSION_SECRET: 'native-review-subscription-only', SERVER_URL: base, APP_URL: base,
  COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '', ADMIN_EMAILS: '', ADMIN_PHONES: '', INKBOX_TUNNEL: '0',
  DIRECT_API_KEY: 'configured-direct-test-key', DIRECT_BASE_URL: `${base}/direct`, DIRECT_MODEL: 'api-model',
  OPENROUTER_API_KEY: 'configured-openrouter-test-key', OPENROUTER_BASE_URL: `${base}/openrouter`,
  OPENROUTER_MODEL: 'api/default', LLM_PROVIDER: 'openrouter', XAI_API_KEY: '',
});
const { db } = await import('../server/src/db.js');
const { FLAGS } = await import('../server/src/lib/flags.js');
for (const name of Object.keys(FLAGS)) process.env[`SWARM_FLAG_${name.toUpperCase()}`] = 'on';
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
const { createCliPairing, selectCli, selectedCli } = await import('../server/src/cli/store.js');
const { attachCliSocket, disconnectCli, refreshCli } = await import('../server/src/cli/bridge.js');
// Hermetic: no bundled Codex model list, so the CLI alias path below is what runs.
(await import('../server/src/cli/codex-models.js')).setCodexModelReader(() => Promise.reject(new Error('Fixture: no bundled Codex model list')));
const { cliResponsesClient } = await import('../server/src/cli/responses.js');
const { withNativeTools, nativeToolHandler } = await import('../server/src/cli/native-tools.js');
const { withUsage } = await import('../server/src/usage-context.js');
const { llmClient, llmProvider } = await import('../server/src/lib/llm.js');
const { appendRow } = await import('../server/src/store.js');
const { LEARNING_TOOLS } = await import('../server/src/agent/learning-tools.js');
const { listMemories } = await import('../server/src/knowledge/memory.js');
const { withManagement } = await import('../server/src/knowledge/access.js');
attachCliSocket(server);

type Provider = 'claude' | 'codex';
type Rpc = { id: string; method: string; params?: any };
const HOLD = Symbol('await Swarm cancellation');
const bridges = new Set<ReviewBridge>();
let sequence = 0;
const envelope = (text: string, calls: { name: string; arguments: string }[] = []) => ({
  text: JSON.stringify({ text, tool_calls: calls }), model: 'review-model',
  usage: { input_tokens: 40, output_tokens: 12 },
});

class ReviewBridge {
  ws = new WebSocket(base.replace('http:', 'ws:') + '/api/cli-bridge');
  welcome = false;
  requests: Rpc[] = [];
  generate: (rpc: Rpc) => any = () => envelope('Review finished.');
  closed = new Promise<void>(resolve => this.ws.once('close', () => resolve()));
  constructor(readonly userId: string) {
    bridges.add(this); this.ws.on('error', () => {});
    this.ws.on('message', raw => {
      const message = JSON.parse(raw.toString());
      if (message.type === 'welcome') { this.welcome = true; return; }
      this.requests.push(message);
      if (message.method === 'status') this.reply(message.id, {
        claude: { installed: true, authenticated: true, subscription: true },
        codex: { installed: true, authenticated: true, subscription: true },
      });
      if (message.method === 'catalog') this.reply(message.id, {
        models: [{ id: `${message.params.provider}/review-model`, name: 'Selected review model', efforts: ['low', 'high'], defaultEffort: 'high', vision: false }],
        defaultModel: `${message.params.provider}/review-model`, plan: 'mock subscription',
        usage: { available: false, checkedAt: Date.now(), windows: [] },
      });
      if (message.method === 'generate') {
        try {
          const reply = this.generate(message);
          if (reply !== HOLD) this.reply(message.id, { ...reply, ...(message.params.provider === 'codex' ? { model: 'default' } : {}) });
        } catch (error) { this.ws.send(JSON.stringify({ id: message.id, error: (error as Error).message })); }
      }
    });
  }
  reply(id: string, result: unknown) { this.ws.send(JSON.stringify({ id, result })); }
  get generations() { return this.requests.filter(request => request.method === 'generate'); }
  async connect() {
    const token = createCliPairing(this.userId);
    await once(this.ws, 'open');
    this.ws.send(JSON.stringify({ type: 'hello', version: 1, token, nativeMcp: true, codexExecOnly: true, noGenerationDeadline: true, device: 'Review fixture computer' }));
    const deadline = Date.now() + 2000;
    while (!this.welcome && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(this.welcome, true, 'bridge must authenticate');
    await refreshCli(this.userId);
  }
}

afterEach(async () => {
  for (const bridge of bridges) {
    disconnectCli(bridge.userId);
    if (bridge.ws.readyState !== WebSocket.CLOSED) bridge.ws.terminate();
  }
  await Promise.all([...bridges].map(bridge => bridge.closed)); bridges.clear();
  assert.deepEqual(paidRequests, [], 'selected subscription review must never fall back to direct or OpenRouter APIs');
});
after(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  db.close(); fs.rmSync(temp, { recursive: true, force: true });
});

async function fixture(provider: Provider) {
  const userId = `review-${provider}-${++sequence}`, at = Date.now();
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(userId, `${userId}@example.test`, provider, at);
  const { createBot } = await import('../server/src/bots.js');
  const botId = createBot(userId, { name: provider }).id;
  db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(at, botId);
  const source = appendRow(botId, 'message', { type: 'message', role: 'user', text: 'I prefer daily reports with named owners and original source links.' });
  const bridge = new ReviewBridge(userId); await bridge.connect(); selectCli(userId, provider);
  const args = { action: 'add', expected_revision: 0, text: 'Prefers daily reports with named owners and original source links.', target: 'user',
    evidence: [{ botId, generation: source.generation, seq: source.seq }] };
  const tool = LEARNING_TOOLS.find(tool => tool.name === 'manage_memory')!;
  assert.ok(tool);
  const body = {
    model: provider === 'codex' ? 'codex/default' : 'claude/review-model', ...(provider === 'claude' ? { reasoning: { effort: 'high' } } : {}),
    input: [{ role: 'user', content: 'Review the sourced durable preference using the allowed management tools.' }],
    tools: [{ type: 'function', name: tool.name, description: tool.description, parameters: tool.parameters }],
    store: false, parallel_tool_calls: false, swarm_management_review: true,
  };
  return { userId, botId, bridge, args, tool, body };
}

for (const provider of ['claude', 'codex'] as const) {
  test(`${provider}: gated CLI preview never publishes a rejected claim, while progress remains live`, { timeout: 15000 }, async () => {
    const f = await fixture(provider);
    const { enqueue, settleAgentJobs } = await import('../server/src/agent/loop.js');
    const { hub } = await import('../server/src/lib/hub.js');
    const rejected = 'I sent the weekly report.', accepted = 'The weekly report has not been sent.';
    const events: any[] = [];
    db.prepare('UPDATE bots SET model=? WHERE id=?').run(f.body.model, f.botId);
    const unsubscribe = hub.subscribe(f.userId, event => { if (('botId' in event && event.botId === f.botId) || (event.type === 'live' && event.state.botId === f.botId)) events.push(structuredClone(event)); });
    f.bridge.generate = rpc => {
      const text = f.bridge.generations.length === 1 ? rejected : accepted;
      f.bridge.ws.send(JSON.stringify({ id: rpc.id, type: 'delta', text }));
      f.bridge.ws.send(JSON.stringify({ id: rpc.id, type: 'progress', status: 'writing' }));
      setTimeout(() => f.bridge.reply(rpc.id, { ...envelope(text), ...(provider === 'codex' ? { model: 'default' } : {}) }), 100);
      return HOLD;
    };
    try {
      enqueue(f.botId, { type: 'user', text: 'Send the weekly report.' });
      await settleAgentJobs();
      assert.equal(f.bridge.generations.length, 2);
      assert.ok(!events.some(e => e.type === 'draft' && e.text.includes(rejected)));
      const visible = events.filter(e => e.type === 'rows').flatMap(e => e.rows).filter(r => r.body.type === 'message' && r.body.role === 'assistant' && r.audience !== 'internal' && r.body.audience !== 'internal');
      assert.deepEqual(visible.map(r => r.body.text), [accepted]);
      assert.ok(events.some(e => JSON.stringify(e).includes('Writing the reply')), 'plain transport progress must remain available before final acceptance');
    } finally { unsubscribe(); }
  });

  test(`${provider}: completed chat reaches automatic review through the real settlement outbox`, { timeout: 15000 }, async () => {
    const f = await fixture(provider);
    const { enqueue, settleAgentJobs } = await import('../server/src/agent/loop.js');
    const { learningSettings, patchLearningSettings } = await import('../server/src/knowledge/settings.js');
    const { runLearningReview } = await import('../server/src/agent/learning.js');
    const current = learningSettings(f.userId, f.botId);
    patchLearningSettings(f.userId, { botId: f.botId, expectedRevision: current.revision, settings: { memoryTurnInterval: 1 } });
    db.prepare('UPDATE bots SET model=? WHERE id=?').run(f.body.model, f.botId);
    const jobId = enqueue(f.botId, { type: 'user', text: 'Please use named owners and source links in my daily reports.' });
    await settleAgentJobs();
    const review = db.prepare('SELECT * FROM knowledge_learning_reviews WHERE parent_job_id=?').get(jobId) as any;
    assert.ok(review, 'eligible CLI chat must create review intent through settlement, without invoking onLearningTurn by hand');
    assert.equal(review.provider, `${provider}-cli`);
    assert.equal((db.prepare('SELECT COUNT(*) n FROM knowledge_learning_turns WHERE job_id=?').get(jobId) as any).n, 1);
    const result = await runLearningReview(review.id);
    assert.equal(result?.status, 'completed', result?.error);
    assert.equal(f.bridge.generations.length, 2);
    assert.ok(f.bridge.generations[1].params.actionNames.includes('manage_memory'));
    assert.deepEqual(paidRequests, []);
  });

  test(`${provider}: oversized detached review completes through the actual CLI transport and stages a correction`, { timeout: 15000 }, async () => {
    const f = await fixture(provider);
    const { acceptJob, beginJob, finishJob } = await import('../server/src/agent/jobs.js');
    const { onLearningTurn, runLearningReview } = await import('../server/src/agent/learning.js');
    const { patchLearningSettings } = await import('../server/src/knowledge/settings.js');
    const { saveMemory, listMemoryChanges } = await import('../server/src/knowledge/memory.js');
    patchLearningSettings(f.userId, { expectedRevision: 0, settings: { memoryTurnInterval: 1, skillIterationInterval: 1, maxInputTokens: 32000 } });
    const prior = saveMemory(f.userId, f.botId, { text: 'Prefers reports without source links.', evidence: f.args.evidence }).memory!;
    const parent = acceptJob(f.botId, { type: 'user', text: 'Review the report preference.' });
    assert.equal(beginJob(parent.id), true); finishJob(parent.id, true);
    const snapshot = [{ role: 'system', content: 'Preserve the account policy.' },
      ...Array.from({ length: 50 }, (_, n) => ({ role: 'user', content: `OLD_${n}: ${'historic observation '.repeat(250)}` })),
      { role: 'user', content: 'RECENT: I prefer daily reports with named owners and original source links.' }];
    assert.ok(JSON.stringify(snapshot).length > 200000);
    const review = onLearningTurn({ userId: f.userId, botId: f.botId, jobId: parent.id, triggerType: 'user', depth: 0,
      generation: f.args.evidence[0].generation, model: f.body.model, provider: `${provider}-cli`, finalText: 'Observed the preference.',
      iterations: 1, status: 'completed', messagesSnapshot: snapshot, contextWindow: 0 });
    assert.ok(review);
    let estimatedTotal = 0;
    f.bridge.generate = rpc => {
      assert.match(rpc.params.prompt, /RECENT:/); assert.doesNotMatch(rpc.params.prompt, /OLD_0:/);
      assert.equal(Object.hasOwn(rpc.params, 'nativeTools'), false);
      estimatedTotal += Math.ceil((rpc.params.prompt.length + JSON.stringify(rpc.params.schema).length) / 4);
      assert.ok(estimatedTotal <= 32000);
      return f.bridge.generations.length === 1 ? envelope('', [{ name: 'manage_memory', arguments: JSON.stringify({
        action: 'replace', memory_id: prior.id, expected_revision: 1, text: f.args.text, evidence: f.args.evidence,
      }) }]) : envelope('Staged the sourced correction.');
    };
    const result = await runLearningReview(review.id);
    assert.equal(result?.status, 'completed', result?.error); assert.equal(f.bridge.generations.length, 2);
    assert.equal(listMemoryChanges(f.userId, f.botId).length, 1);
    assert.equal(listMemories(f.userId, f.botId)[0].text, prior.text);
    assert.ok(result!.budgetInputTokens > 0 && result!.budgetInputTokens <= 32000);
    assert.deepEqual(paidRequests, []);
  });

  for (const target of ['memory', 'skill'] as const) test(`${provider}: three-step ${target} review completes through CLI with 194k history and 40k system context`, { timeout: 15000 }, async () => {
    const f = await fixture(provider);
    const { acceptJob, beginJob, finishJob } = await import('../server/src/agent/jobs.js');
    const { onLearningTurn, runLearningReview } = await import('../server/src/agent/learning.js');
    const { patchLearningSettings } = await import('../server/src/knowledge/settings.js');
    const { saveMemory, listMemoryChanges } = await import('../server/src/knowledge/memory.js');
    const { createSkill, listSkillProposals } = await import('../server/src/knowledge/skills.js');
    patchLearningSettings(f.userId, { expectedRevision: 0, settings: { memoryTurnInterval: 1, skillIterationInterval: 1 } });
    const prior = saveMemory(f.userId, f.botId, { text: 'Prefers reports without source links.', evidence: f.args.evidence }).memory!;
    const skill = createSkill(f.userId, f.botId, { name: 'Reporting', description: 'Prepare source reports', body: 'Summarize the observations.' });
    const parent = acceptJob(f.botId, { type: 'user', text: 'Review the reporting preference.' });
    assert.equal(beginJob(parent.id), true); finishJob(parent.id, true);
    const review = onLearningTurn({ userId: f.userId, botId: f.botId, jobId: parent.id, triggerType: 'user', depth: 0,
      generation: f.args.evidence[0].generation, model: f.body.model, provider: `${provider}-cli`, finalText: 'Observed the preference.',
      iterations: 1, status: 'completed', contextWindow: 0, messagesSnapshot: [
        { role: 'system', content: 'Account context. ' + 's'.repeat(40000) },
        { role: 'user', content: 'Historical background. ' + 'h'.repeat(194000) },
        { role: 'user', content: 'RECENT: I prefer daily reports with named owners and original source links.' },
      ] });
    assert.ok(review);
    let total = 0;
    f.bridge.generate = rpc => {
      assert.match(rpc.params.prompt, /RECENT:/);
      total += Math.ceil((rpc.params.prompt.length + JSON.stringify(rpc.params.schema).length) / 4);
      assert.ok(total <= 32000);
      const step = f.bridge.generations.length;
      if (step === 1) return envelope('', [{ name: target === 'memory' ? 'recall' : 'read_skill', arguments: JSON.stringify(target === 'memory' ? { query: 'reports' } : { skill_id: skill.id }) }]);
      if (step === 2) return envelope('', [{ name: target === 'memory' ? 'manage_memory' : 'manage_skill', arguments: JSON.stringify(target === 'memory'
        ? { action: 'replace', memory_id: prior.id, expected_revision: 1, text: f.args.text, evidence: f.args.evidence }
        : { action: 'update', skill_id: skill.id, expected_revision: 1, body: 'Include named owners and original source links in reports.', reason: 'Apply the sourced reporting preference.', evidence: f.args.evidence }) }]);
      return envelope('Staged the sourced improvement.');
    };
    const result = await runLearningReview(review.id);
    assert.equal(result?.status, 'completed', result?.error); assert.equal(f.bridge.generations.length, 3, result?.summary);
    assert.equal(listMemoryChanges(f.userId, f.botId).length, target === 'memory' ? 1 : 0);
    assert.equal(listSkillProposals(f.userId, f.botId).length, target === 'skill' ? 1 : 0);
    assert.ok(result!.budgetInputTokens <= 32000); assert.deepEqual(paidRequests, []);
  });

  test(`${provider}: partial read rejects replacement and allows a visible patch through CLI`, { timeout: 15000 }, async () => {
    const f = await fixture(provider);
    const { acceptJob, beginJob, finishJob } = await import('../server/src/agent/jobs.js');
    const { onLearningTurn, runLearningReview } = await import('../server/src/agent/learning.js');
    const { patchLearningSettings } = await import('../server/src/knowledge/settings.js');
    const { createSkill, listSkillProposals } = await import('../server/src/knowledge/skills.js');
    patchLearningSettings(f.userId, { expectedRevision: 0, settings: { memoryTurnInterval: 1, skillIterationInterval: 1 } });
    const body = 'Include source links.\n' + 'x'.repeat(3000) + '\nPRESERVE_MIDDLE_RULE\n' + 'y'.repeat(3000);
    const skill = createSkill(f.userId, f.botId, { name: 'Reporting', description: 'Prepare sourced reports', body });
    const parent = acceptJob(f.botId, { type: 'user', text: 'Improve the reporting rule.' });
    assert.equal(beginJob(parent.id), true); finishJob(parent.id, true);
    const review = onLearningTurn({ userId: f.userId, botId: f.botId, jobId: parent.id, triggerType: 'user', depth: 0,
      generation: f.args.evidence[0].generation, model: f.body.model, provider: `${provider}-cli`, finalText: 'Observed the preference.',
      iterations: 1, status: 'completed', contextWindow: 0, messagesSnapshot: [{ role: 'user', content: f.args.text }] });
    assert.ok(review);
    f.bridge.generate = rpc => {
      const step = f.bridge.generations.length;
      if (step === 1) return envelope('', [{ name: 'read_skill', arguments: JSON.stringify({ skill_id: skill.id }) }]);
      if (step === 2) {
        assert.match(rpc.params.prompt, /Review tool result truncated/); assert.doesNotMatch(rpc.params.prompt, /PRESERVE_MIDDLE_RULE/);
        return envelope('', [{ name: 'manage_skill', arguments: JSON.stringify({ action: 'update', skill_id: skill.id, expected_revision: 1, body: 'Short replacement.', reason: 'Improve reporting.', evidence: f.args.evidence }) }]);
      }
      if (step === 3) {
        assert.match(rpc.params.prompt, /Only part of the current target/);
        return envelope('', [{ name: 'manage_skill', arguments: JSON.stringify({ action: 'patch', skill_id: skill.id, expected_revision: 1, old_text: 'Include source links.', new_text: 'Include named owners and original source links.', reason: 'Improve reporting.', evidence: f.args.evidence }) }]);
      }
      return envelope('Staged a targeted improvement.');
    };
    const result = await runLearningReview(review.id);
    assert.equal(result?.status, 'completed', result?.error); assert.equal(f.bridge.generations.length, 4, result?.summary);
    const proposals = listSkillProposals(f.userId, f.botId); assert.equal(proposals.length, 1);
    const snapshot = JSON.parse((db.prepare('SELECT snapshot FROM knowledge_skill_proposals WHERE id=?').get(proposals[0].id) as any).snapshot);
    assert.equal(snapshot.body, body.replace('Include source links.', 'Include named owners and original source links.'));
    assert.ok(result!.budgetInputTokens <= 32000); assert.deepEqual(paidRequests, []);
  });

  test(`${provider}: production reviewer keeps its five-minute deadline after an unbounded foreground request`, { timeout: 10000 }, async () => {
    const f = await fixture(provider);
    const { acceptJob, beginJob, finishJob } = await import('../server/src/agent/jobs.js');
    const { onLearningTurn, runLearningReview } = await import('../server/src/agent/learning.js');
    const { learningSettings, patchLearningSettings } = await import('../server/src/knowledge/settings.js');
    await withUsage({ userId: f.userId, botId: f.botId, kind: 'chat' }, () =>
      llmClient(360_000, { subscriptionTimeoutMs: 0 }).responses.create({ ...f.body, swarm_management_review: false } as any));
    assert.equal(f.bridge.generations[0].params.timeoutMs, 0);

    const current = learningSettings(f.userId, f.botId);
    patchLearningSettings(f.userId, { botId: f.botId, expectedRevision: current.revision, settings: { memoryTurnInterval: 1 } });
    const parent = acceptJob(f.botId, { type: 'user', text: 'Complete the sourced task.' });
    assert.equal(beginJob(parent.id), true); finishJob(parent.id, true);
    const { generation } = db.prepare('SELECT generation FROM bots WHERE id=?').get(f.botId) as { generation: number };
    const review = onLearningTurn({ userId: f.userId, botId: f.botId, jobId: parent.id,
      triggerType: 'user', depth: 0, generation, model: f.body.model, provider: `${provider}-cli`,
      finalText: 'The sourced task is complete.', iterations: 1, status: 'completed',
      messagesSnapshot: f.body.input, contextWindow: 100000 });
    assert.ok(review, 'the completed parent should create a real detached review');
    // Keep the production executor intact: inspect the request it actually sends.
    const result = await runLearningReview(review.id);
    assert.equal(result?.status, 'completed', result?.error ?? 'review did not complete');
    assert.equal(f.bridge.generations.length, 2);
    const request = f.bridge.generations[1];
    assert.equal(request.params.timeoutMs, 300_000);
    assert.equal(request.params.provider, provider);
    assert.equal(Object.hasOwn(request.params, 'nativeTools'), false);
    assert.ok(request.params.actionNames.includes('manage_memory'));
    assert.deepEqual(paidRequests, []);
  });

  test(`${provider}: management envelope returns calls to Swarm and continues on the same selected route in exactly two requests`, { timeout: 10000 }, async () => {
    const f = await fixture(provider); let nativeCallbacks = 0, dispatched = 0;
    const client = cliResponsesClient(f.userId, provider, 2000);
    f.bridge.generate = rpc => f.bridge.generations.length === 1
      ? envelope('', [{ name: 'manage_memory', arguments: JSON.stringify(f.args) }])
      : envelope('Recorded the sourced preference through Swarm.');
    await withUsage({ userId: f.userId, botId: f.botId, kind: 'background_review' }, () =>
      withNativeTools(f.userId, async () => {
        nativeCallbacks++; throw new Error('Review actions must return to the Swarm management dispatcher');
      }, async () => {
        assert.equal(typeof nativeToolHandler(f.userId), 'function', 'native tool scope must really be active');
        assert.equal(llmProvider(), `${provider}-cli`);
        const first = await client.responses.create(f.body);
        assert.equal(f.bridge.generations.length, 1, 'adapter must not run its own management loop');
        assert.equal(first.billing, 'subscription'); assert.equal(first.provider, `${provider}-cli`); assert.equal(first.model, f.body.model);
        assert.equal(first.output.length, 1);
        const call = first.output[0];
        assert.equal(call.type, 'function_call'); assert.equal(call.name, 'manage_memory'); assert.match(call.call_id, /^cli_/);
        assert.deepEqual(JSON.parse(call.arguments), f.args);
        assert.equal(nativeCallbacks, 0); assert.equal(dispatched, 0);
        assert.deepEqual(listMemories(f.userId, f.botId), [], 'CLI transport must not execute the management operation');
        // This is the Swarm-owned dispatch boundary, using the real management
        // tool and source/revision checks, after the Responses item is returned.
        dispatched++;
        const result = await withManagement({ userId: f.userId, botId: f.botId, actor: 'background_review', unattended: true, reads: new Map() }, () =>
          f.tool.impl(JSON.parse(call.arguments), { userId: f.userId, botId: f.botId, depth: 0,
            enqueueBotMessage: () => { throw new Error('Business actions are forbidden in management review'); } }));
        assert.ok(!result.isError, String(result.output));
        const memory = listMemories(f.userId, f.botId)[0];
        assert.equal(memory.text, f.args.text); assert.equal(memory.scope, 'private');
        const managementResult = { type: 'function_call_output', call_id: call.call_id, output: result.output };
        // The normal selected-client router must retain this subscription route
        // when Swarm explicitly submits the next review iteration.
        const second = await llmClient(2000).responses.create({ ...f.body, input: [...f.body.input, ...first.output, managementResult] } as any);
        assert.equal(second.output_text, 'Recorded the sourced preference through Swarm.');
        assert.equal(second.provider, first.provider); assert.equal(second.model, first.model); assert.equal(second.billing, 'subscription');
        assert.deepEqual(second.output.map((item: any) => item.type), ['message']);
        assert.equal(nativeCallbacks, 0); assert.equal(dispatched, 1);
        assert.equal(listMemories(f.userId, f.botId).length, 1);
        const turns = f.bridge.generations;
        assert.equal(turns.length, 2, 'one returned call plus one Swarm-supplied result require exactly two CLI generations');
        for (const turn of turns) {
          assert.equal(Object.hasOwn(turn.params, 'nativeTools'), false, 'review must send no native MCP manifest despite withNativeTools');
          assert.equal(turn.params.provider, provider); assert.equal(turn.params.model, provider === 'codex' ? 'default' : 'review-model'); assert.equal(turn.params.effort, provider === 'codex' ? undefined : 'high');
          assert.deepEqual(turn.params.actionNames, ['manage_memory']);
          assert.deepEqual(turn.params.schema.properties.tool_calls.items.properties.name.enum, ['manage_memory']);
          assert.match(turn.params.prompt, /Do not use native CLI tools/);
        }
        const conversation = JSON.parse(turns[1].params.prompt.split('Conversation:\n')[1]);
        assert.deepEqual(conversation.at(-2), call);
        assert.deepEqual(conversation.at(-1), managementResult, 'second request must contain the exact correlated Swarm result');
        assert.equal(conversation.at(-1).output, `Saved to memory: ${memory.text}`);
        assert.ok(!conversation.at(-1).output.includes(memory.id));
      }));
  });

  test(`${provider}: a bridge cannot invoke native callbacks during management review`, { timeout: 10000 }, async () => {
    const f = await fixture(provider); let dispatched = 0;
    f.bridge.generate = rpc => {
      f.bridge.ws.send(JSON.stringify({ id: rpc.id, type: 'tool_call', call: { id: 'forbidden-native-call', name: 'manage_memory', arguments: f.args } }));
      return HOLD;
    };
    await withNativeTools(f.userId, async () => { dispatched++; return { output: 'Must not execute' }; }, async () => {
      await assert.rejects(cliResponsesClient(f.userId, provider, 2000).responses.create(f.body), /Native CLI tool callback is unavailable/);
    });
    assert.equal(f.bridge.generations.length, 1);
    assert.equal(Object.hasOwn(f.bridge.generations[0].params, 'nativeTools'), false);
    assert.equal(dispatched, 0); assert.deepEqual(listMemories(f.userId, f.botId), []);
  });

  test(`${provider}: invalid route and offline review fail without changing the selected subscription or using paid APIs`, { timeout: 10000 }, async t => {
    const f = await fixture(provider); let dispatched = 0;
    if (provider === 'codex') {
      const { setCodexModelReader } = await import('../server/src/cli/codex-models.js');
      setCodexModelReader(async () => ({ models: [{ slug: 'review-model', display_name: 'Review model' }] }));
      t.after(() => setCodexModelReader(() => Promise.reject(new Error('Fixture: no bundled Codex model list'))));
    }
    await withUsage({ userId: f.userId, botId: f.botId, kind: 'background_review' }, () =>
      withNativeTools(f.userId, async () => { dispatched++; return { output: 'Must not execute' }; }, async () => {
        const client = llmClient(2000);
        await assert.rejects(client.responses.create({ ...f.body, model: `${provider === 'claude' ? 'codex' : 'claude'}/review-model` } as any), /not part of the selected subscription.*No API fallback/);
        await assert.rejects(client.responses.create({ ...f.body, model: `${provider}/not-in-account-catalog` } as any), /no longer offered.*No API fallback/);
        assert.equal(f.bridge.generations.length, 0);
        disconnectCli(f.userId); await f.bridge.closed;
        await assert.rejects(cliResponsesClient(f.userId, provider, 2000).responses.create(f.body), /offline.*No API fallback/);
        await assert.rejects(llmClient(2000).responses.create(f.body as any), /offline.*No API fallback/);
        assert.equal(llmProvider(), `${provider}-cli`); assert.equal(selectedCli(f.userId), provider);
      }));
    assert.equal(f.bridge.generations.length, 0); assert.equal(dispatched, 0);
    assert.deepEqual(listMemories(f.userId, f.botId), []); assert.deepEqual(paidRequests, []);
  });
}

for (const provider of ['claude', 'codex'] as const) {
  for (const action of ['wait_until', 'read_only', 'invalid_wait', 'none', 'silent'] as const) test(`${provider}: empty final after ${action} respects confirmed effects and silent boundaries`, { timeout: 15000 }, async () => {
    const f = await fixture(provider);
    const { enqueue, settleAgentJobs } = await import('../server/src/agent/loop.js');
    const { listRows } = await import('../server/src/store.js');
    db.prepare('UPDATE bots SET model=? WHERE id=?').run(f.body.model, f.botId);
    const results: any[] = [];
    f.bridge.ws.on('message', raw => {
      const message = JSON.parse(raw.toString());
      if (message.type !== 'tool_result') return;
      results.push(message);
      if (action === 'silent' && results.length === 1) {
        f.bridge.ws.send(JSON.stringify({ id: message.id, type: 'tool_call', call: { id: 'fixture-silent', name: 'stay_silent', arguments: {} } }));
      } else f.bridge.reply(message.id, { ...envelope(''), ...(provider === 'codex' ? { model: 'default' } : {}) });
    });
    f.bridge.generate = rpc => {
      if (action === 'none') return envelope('');
      f.bridge.ws.send(JSON.stringify({ id: rpc.id, type: 'tool_call', call: { id: 'fixture-action',
        name: action === 'read_only' ? 'tool_search' : 'wait_until',
        arguments: action === 'read_only' ? { query: 'list follow-ups' } : { kind: 'time', in_minutes: action === 'invalid_wait' ? -1 : 30, reason: 'Remind me to stretch' } } }));
      return HOLD;
    };
    const job = enqueue(f.botId, { type: 'user', text: 'Remind me to stretch in 30 minutes.' }); await settleAgentJobs();
    const status = (db.prepare('SELECT state FROM agent_jobs WHERE id=?').get(job) as any).state;
    const rows = listRows(f.botId, { limit: 500 });
    const replies = rows.filter(r => r.body.type === 'message' && r.body.role === 'assistant' && r.audience !== 'internal');
    if (action === 'wait_until' || action === 'silent') {
      assert.equal(status, 'completed', JSON.stringify(results));
      assert.equal((db.prepare('SELECT COUNT(*) n FROM bot_waits WHERE bot_id=?').get(f.botId) as any).n, 1);
      assert.equal(replies.length, action === 'silent' ? 0 : 1);
      if (action === 'wait_until') assert.match((replies[0].body as any).text, /will follow up at .* UTC/);
      assert.ok(!JSON.stringify(rows).includes('neither a reply nor an action'));
    } else {
      assert.notEqual(status, 'completed');
      assert.ok(JSON.stringify(rows).includes('neither a reply nor an action'), JSON.stringify(rows));
      assert.equal(replies.length, 0);
    }
    assert.equal(f.bridge.generations.length, 1, 'empty completion must not replay dispatched tools');
  });
}

for (const provider of ['claude', 'codex'] as const) test(`${provider}: management reviews cannot borrow a foreground action confirmation`, async () => {
  const f = await fixture(provider);
  f.bridge.generate = () => envelope('');
  await withNativeTools(f.userId, async () => ({ output: 'unused' }), async () => {
    await assert.rejects(cliResponsesClient(f.userId, provider, 2000).responses.create(f.body), /neither a reply nor an action/);
  }, () => 'Foreground action confirmation');
});
