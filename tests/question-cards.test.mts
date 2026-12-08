import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { mockCliProvider, modelTools, usesCodeMode, codeModeAction, offeredTools as cliOfferedTools } from './fixtures/real-cli-provider.mjs';

// Isolated accounts and database. Official CLI binaries use an offline model
// fixture; these tests verify routing and persistence, not live model behavior.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'question-cards-'));
Object.assign(process.env, {
  NODE_ENV: 'test', SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1',
  DB_PATH: path.join(root, 'db'), FILES_DIR: path.join(root, 'files'), CLI_PROFILES_DIR: path.join(root, 'profiles'),
  SESSION_SECRET: 'question-fixture', COMPUTER_PROVIDER: 'local', INKBOX_TUNNEL: '0',
  COMPOSIO_API_KEY: 'fixture', DIRECT_API_KEY: 'fixture', OPENROUTER_API_KEY: '', LLM_PROVIDER: 'direct',
});
const { db, planAction, offeredTools, modelInputs } = await import('./fixtures/api-approval-backends.mjs');
const { createBot } = await import('../server/src/bots.js');
const { selectCli } = await import('../server/src/cli/store.js');
const { setCodexModelReader } = await import('../server/src/cli/codex-models.js');
// The current catalog no longer lists gpt-5.4. Supply test account metadata so
// Swarm does not replace that explicit legacy model before the official CLI runs.
setCodexModelReader(async () => ({ models: ['gpt-6.1-sol', 'gpt-5.4'].map(slug => ({
  slug, visibility: 'list', supported_reasoning_levels: [{ effort: 'medium' }], default_reasoning_level: 'medium',
})) }));
const { prepareCliRequest } = await import('../server/src/cli/responses.js');
const { systemPrompt } = await import('../server/src/agent/prompt.js');
const { functionSchemas, toolMap, allowedInGroupTurn } = await import('../server/src/agent/tools.js');
const { assembleToolCatalog } = await import('../server/src/agent/tool-catalog.js');
const { enqueue, runInBotQueue, settleAgentJobs } = await import('../server/src/agent/loop.js');
const { getRow, listRows } = await import('../server/src/store.js');
const { patchLearningSettings } = await import('../server/src/knowledge/settings.js');
const { api } = await import('../server/src/routes.js');
const { attentionApi } = await import('../server/src/routes-attention.js');
const { createRoom } = await import('../server/src/agent/rooms.js');
const { hub } = await import('../server/src/lib/hub.js');
const app = new Hono().route('/api', attentionApi).route('/api', api);
after(async () => { await settleAgentJobs(); setCodexModelReader(null); mock.restoreAll(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });

let serial = 0;
function account(provider: 'api' | 'codex' | 'claude', onboardingStatus: 'active' | 'interviewing' = 'active') {
  const userId = `question-${++serial}`;
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(userId, `${userId}@example.test`, 'Test account', Date.now());
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES(session_hash(?),?,?,?)').run(userId, userId, Date.now(), Date.now() + 3600000);
  const bot = createBot(userId, { name: 'Question fixture', isPrimary: true, onboardingStatus });
  if (provider !== 'api') {
    selectCli(userId, provider);
    db.prepare('UPDATE bots SET model=? WHERE id=?').run(`${provider}/default`, bot.id);
  }
  patchLearningSettings(userId, { expectedRevision: 0, settings: { automaticReview: false } });
  const request = async (url: string, body?: any) => {
    const response = await app.request(`/api${url}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { cookie: `swarm_session=${userId}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert.equal(response.status, 200, `${url}: ${await response.clone().text()}`);
    return response.json() as Promise<any>;
  };
  return { userId, bot, request };
}

for (const provider of ['api', 'codex', 'claude'] as const) {
  for (const stage of ['active', 'interviewing'] as const) {
    test(`${provider} ${stage}: ask_user is directly available through catalog and CLI transports`, () => {
      const a = account(provider, stage);
      const { tools } = assembleToolCatalog(functionSchemas(a.bot.id, { userId: a.userId, depth: 0 }));
      const question = tools.find(tool => tool.name === 'ask_user');
      assert.ok(question, 'ask_user must survive setup and deferred-tool filtering');
      assert.deepEqual(question.parameters.required, ['question', 'options']);
      if (provider === 'api') return;
      const body = { input: [], tools };
      const mcp = prepareCliRequest(body, true, a.userId, a.bot.id);
      assert.deepEqual(mcp.nativeTools?.find((tool: any) => tool.name === 'ask_user'), {
        name: question.name, description: question.description, parameters: question.parameters,
      });
      const fallback = prepareCliRequest(body, false, a.userId, a.bot.id);
      assert.ok(fallback.actionNames?.includes('ask_user'), 'JSON action transport also offers ask_user');
    });

    test(`${provider} ${stage}: prompt directs explicit questions to a card without forcing rhetorical questions`, async () => {
      const a = account(provider, stage);
      const prompt = await systemPrompt(a.userId, a.bot.id);
      assert.match(prompt, /user explicitly asks you to ask (?:them )?a question/i);
      assert.match(prompt, /call ask_user/i);
      assert.match(prompt, /options.*\["Yes", "No"\]/);
      assert.match(prompt, /before doing anything[\s\S]*first action/i);
      assert.match(prompt, /end (?:the|your) turn[\s\S]*wait for (?:the|their) answer/i);
      assert.match(prompt, /rhetorical questions[\s\S]*ordinary (?:prose|replies)/i);
      assert.doesNotMatch(prompt, /Use ask_user for real decisions only/);
      if (provider !== 'api') {
        const request = prepareCliRequest({ input: [{ role: 'system', content: prompt }], tools: functionSchemas(a.bot.id) }, true, a.userId, a.bot.id);
        assert.ok(request.prompt.includes(JSON.stringify(prompt)), 'CLI receives the same system guidance as API');
      }
    });
  }
}

test('ask_user description includes explicit requests, Yes/No options and the stop boundary', () => {
  const tool = toolMap.get('ask_user')!;
  assert.equal(tool.label, 'Waiting on you');
  assert.match(tool.description, /user explicitly asks.*question/i);
  assert.match(tool.description, /\["Yes", "No"\]/);
  assert.match(tool.description, /Ends your turn/);
});

for (const [provider, model] of [['api', null], ['codex', 'gpt-6.1-sol'], ['codex', 'gpt-5.4'], ['claude', null]] as const) {
  for (const options of [['Yes', 'No'], ['Short summary', 'Detailed report', 'Both']]) {
    test(`${provider}${model ? `/${model}` : ''}: ${options.length === 2 ? 'yes/no' : 'multiple-choice'} card ends the turn, enters needs-you and resumes on answer`, { timeout: 180000 }, async t => {
      const a = account(provider);
      if (model) db.prepare('UPDATE bots SET model=? WHERE id=?').run(`${provider}/${model}`, a.bot.id);
      const question = options.length === 2 ? 'Should I prepare a short summary?' : 'Which format should I prepare?';
      const action = { name: 'ask_user', args: { question, options } };
      let calls = 0;
      let fixture: Awaited<ReturnType<typeof mockCliProvider>> | undefined;
      if (provider === 'api') planAction(action.name, action.args);
      else {
        const directory = path.join(root, a.userId); fs.mkdirSync(directory);
        fixture = await mockCliProvider(directory, (p: string, body: any) => {
          if (!modelTools(p, body).length && !usesCodeMode(body)) return { text: 'Auxiliary fixture.' };
          calls++;
          if (calls > 1) return { text: 'Continuing with your selected format.' };
          if (p === 'claude') {
            assert.ok(modelTools(p, body).some((tool: any) => tool.name === 'ask_user'));
            return { ...action, name: 'mcp__swarm__ask_user' };
          }
          return usesCodeMode(body) ? codeModeAction(action) : action;
        });
        process.env[provider === 'codex' ? 'SWARM_CLI_CODEX_PATH' : 'SWARM_CLI_CLAUDE_PATH'] = fixture.install(provider, { codexModel: model });
        t.after(async () => { await settleAgentJobs(); await fixture!.close(); assert.deepEqual(fixture!.errors, []); });
      }
      const events: any[] = [];
      const unsubscribe = hub.subscribe(a.userId, event => events.push(event));
      t.after(unsubscribe);
      const before = offeredTools.length;
      assert.equal((await a.request('/needs-you')).count, 0);
      assert.deepEqual((await a.request('/needs-you')).items, []);
      await a.request(`/bots/${a.bot.id}/messages`, { text: `Before doing anything, ask me a ${options.length === 2 ? 'yes/no' : 'multiple choice'} question. Then prepare a summary after I answer.` });
      await runInBotQueue(a.bot.id, async () => {});
      const cards = listRows(a.bot.id).filter(row => row.body.type === 'card' && row.body.card === 'question');
      assert.equal(cards.length, 1);
      const card = cards[0];
      assert.equal(card.body.status, 'pending');
      assert.deepEqual(card.body.options, options);
      assert.ok(card.body.jobId, 'question is linked to its originating task');
      assert.equal(listRows(a.bot.id).filter(row => row.body.type === 'message' && row.body.role === 'assistant').length, 0, 'no continuation before the answer');
      if (provider === 'api') assert.equal(offeredTools.length - before, 1, 'API loop stops after ask_user');
      assert.deepEqual(listRows(a.bot.id).filter(row => row.body.type === 'tool-call').map(row => row.body.name), ['ask_user'], 'only the question action executes before the answer');
      if (fixture) {
        assert.ok(fixture.args(provider).length, 'official CLI binary ran');
        const first = fixture.requests.find(({ provider: p, body }: any) => p === provider && (modelTools(p, body).length || usesCodeMode(body)))?.body;
        assert.ok(first, 'capture the official binary model request');
        if (model) assert.equal(first.model, model, 'the requested model actually ran');
        if (model === 'gpt-6.1-sol') {
          assert.equal(usesCodeMode(first), true, 'exercise deferred MCP through exec');
          assert.equal(modelTools(provider, first).length, 0, 'MCP tool descriptions are not in the upfront tool list');
          assert.match(JSON.stringify(first.input), /Deferred tool namespaces.*mcp__swarm/);
        }
        if (model === 'gpt-5.4') assert.ok(modelTools(provider, first).some((tool: any) => tool.name === 'ask_user'), 'exercise the directly listed MCP tool');
        const strings = (value: any): string[] => typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];
        const supplied = strings(first.input ?? first.messages).find(text => text.startsWith('You are the reasoning engine for Swarm.'));
        assert.ok(supplied, 'Swarm instruction survives the official CLI request');
        const instruction = supplied.split('Conversation:\n')[0];
        assert.match(instruction, /text\(await tools\.mcp__swarm__ask_user\(/, 'code-mode call is explained before conversation data');
        assert.match(instruction, /mcp__swarm__ask_user/, 'direct Claude MCP spelling is explained');
        assert.match(instruction, /Do not put the question in.*text/);
        assert.match(instruction, /save_agent_setup.*before.*next question/);
        const tools = cliOfferedTools(first).flatMap((tool: any) => tool.tools ?? [tool]);
        for (const name of ['request_user_input', 'request_user_input_async', 'AskUserQuestion']) {
          assert.ok(!tools.some((tool: any) => tool.name === name), `${name} must not compete with Swarm question cards`);
        }
      }
      const waiting = await a.request('/needs-you');
      assert.equal(waiting.count, 1);
      assert.deepEqual(waiting.items.map(({ type, botId, seq, title }: any) => ({ type, botId, seq, title })), [
        { type: 'question', botId: a.bot.id, seq: card.seq, title: question },
      ]);
      assert.ok(events.some(event => event.type === 'rows' && event.rows.some((row: any) => row.body.card === 'question')), 'live chat receives the question card');
      const answer = await a.request(`/bots/${a.bot.id}/cards/${card.seq}/answer`, { answer: options[0] });
      await runInBotQueue(a.bot.id, async () => {});
      const answered = getRow(a.bot.id, card.seq)!.body as any;
      assert.equal(answered.status, 'answered');
      assert.equal(answered.answer, options[0]);
      assert.equal(answered.answerJobId, answer.jobId);
      const resumed = db.prepare('SELECT trigger FROM agent_jobs WHERE id=?').get(answer.jobId) as any;
      assert.equal(JSON.parse(resumed.trigger).parentJobId, card.body.jobId);
      assert.equal((await a.request('/needs-you')).count, 0);
      assert.deepEqual((await a.request('/needs-you')).items, []);
      assert.ok(listRows(a.bot.id).some(row => row.body.type === 'message' && row.body.role === 'assistant'), 'task continues after the answer');
      assert.ok(events.some(event => event.type === 'tasks'), 'answer refreshes the waiting list');
    });
  }
}

// Use the actual offered list, including the group-turn filter, rather than a
// prompt-only assumption that every call to systemPrompt is an ordinary chat.
test('question guidance follows the offered tools for group and tool-free turns', async () => {
  const a = account('api');
  const all = functionSchemas(a.bot.id, { userId: a.userId, depth: 0 });
  for (const tools of [[], all.filter(tool => allowedInGroupTurn(tool.name)), all.filter(tool => tool.name !== 'ask_user')]) {
    assert.ok(!tools.some(tool => tool.name === 'ask_user'));
    assert.doesNotMatch(await systemPrompt(a.userId, a.bot.id, undefined, tools), /Question cards|make ask_user your first action/);
    const cli = prepareCliRequest({ input: [], tools }, true, a.userId, a.bot.id);
    assert.doesNotMatch(cli.prompt, /tools\.mcp__swarm__ask_user|mcp__swarm__ask_user/);
  }
});

test('setup question guidance preserves saving substantive answers before the next question', async () => {
  const a = account('api', 'interviewing');
  const prompt = await systemPrompt(a.userId, a.bot.id);
  const questionSection = prompt.slice(prompt.indexOf('Question cards'), prompt.indexOf('Native Swarm account state'));
  assert.match(questionSection, /initial interview request[\s\S]*before doing anything[\s\S]*first action/);
  assert.match(questionSection, /substantive answer or correction[\s\S]*save_agent_setup[\s\S]*before asking the next question/);
});

test('CLI JSON-action fallback explains question cards without native tool calls', () => {
  const a = account('codex');
  const tools = functionSchemas(a.bot.id);
  const request = prepareCliRequest({ input: [], tools }, false, a.userId, a.bot.id);
  assert.match(request.prompt, /ask_user.*tool_calls/);
  assert.match(request.prompt, /Do not put the question in.*text/);
  assert.doesNotMatch(request.prompt, /tools\.mcp__swarm__ask_user/);
  for (const body of [{ input: [], tools, text: { format: { schema: { type: 'object' } } } }, { input: [], tools, swarm_management_review: true }]) {
    const request = prepareCliRequest(body, true, a.userId, a.bot.id);
    assert.doesNotMatch(request.prompt.split('Available Swarm tools:')[0], /tools\.mcp__swarm__ask_user|Show a Swarm question card/);
  }
});


test('a real group turn omits question-card guidance from the model request', async () => {
  const a = account('api');
  const room = createRoom(a.userId, 'Question test group', [a.bot.id]);
  const before = modelInputs.length;
  enqueue(a.bot.id, { type: 'user', text: 'Summarize this group discussion.', roomId: room });
  await runInBotQueue(a.bot.id, async () => {});
  const input = modelInputs[before];
  assert.ok(input, 'group turn reached the model');
  assert.doesNotMatch(input.find((item: any) => item.role === 'system').content, /Question cards:|make ask_user your first action/);
  assert.ok(!offeredTools[before].some(tool => tool.name === 'ask_user'));
});
