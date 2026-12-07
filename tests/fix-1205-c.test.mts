// FIX-C (owner request t217u, Dec 5): human labels for MCP approvals, the Tasks badge count,
// a stable Bot order, the exchange list call guard, and plan and model names in the composer.
// Isolated database, no network, no model.
//   node --import tsx --test tests/fix-1205-c.test.mts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after, mock } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-fix-c-'));
Object.assign(process.env, { DB_PATH: path.join(root, 'test.db'), FILES_DIR: path.join(root, 'files'), SESSION_SECRET: 'fix-c-secret', COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '', DIRECT_API_KEY: '', OPENROUTER_API_KEY: '', INKBOX_TUNNEL: '0' });
mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network request in FIX-C tests'); });

const { db } = await import('../server/src/db.js');
await import('../server/src/db-config.js');
const { initSubagents } = await import('../server/src/agent/subagents.js');
const { initRooms } = await import('../server/src/agent/rooms.js');
initSubagents(); initRooms();
const { createBot } = await import('../server/src/bots.js');
const { appendRow, updateRow, listBots, listAccountTasks } = await import('../server/src/store.js');
const { hub } = await import('../server/src/lib/hub.js');
const { needsYou, needsYouSummary } = await import('../server/src/routes-attention.js');
const { saveMcpServer, mcpToolName, getMcpServer } = await import('../server/src/mcp/store.js');
const { approvalKeyLabel } = await import('../server/src/agent/approval-labels.js');
const { mcpToolDisplay } = await import('../server/src/mcp/labels.js');
const { describeTool } = await import('../server/src/activity/describe.js');
const { compareBots, sortBots } = await import('../server/src/bot-order.js');
const { waitingCount } = await import('../server/src/needs-you-count.js');
const { stripInternalIds, INTERNAL_ID_PATTERN } = await import('../web/src/lib/stripInternalIds.ts');
const { liveStepText, sidebarStepLabel } = await import('../web/src/activity/liveStep.ts');
const { modelDisplayName } = await import('../web/src/lib/modelDisplay.ts');
const { selectedPlanLabel } = await import('../web/src/lib/planLabel.ts');
const { modelSelection } = await import('../web/src/lib/models.ts');

for (const id of ['owner', 'other']) db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.com`, id, Date.now());
const active = (botId: string) => db.prepare("UPDATE bot_setups SET onboarding_status='active' WHERE bot_id=?").run(botId);
after(() => { mock.restoreAll(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });

// The exact strings seen in the live QA (approval key and generated tool name).
const QA_KEY = 'mcp_3422d08748ae_1_ask_wiki_question_073cec47:bot:bot_gfjwoj8d30ax';
const QA_HUMANIZED = 'mcp: 3422d08748ae 1 ask wiki question 073cec47:bot:bot gfjwoj8d30ax';
const RAW = /mcp_[0-9a-f]{6,}|:bot:|\bbot_[A-Za-z0-9]{6,}|[0-9a-f]{12}/;

test('item 1: generated MCP names and approval keys become the tool name, without ids or hashes', () => {
  // Without the account's server, keys read as "MCP: <tool>".
  assert.equal(approvalKeyLabel(QA_KEY), 'MCP: ask_wiki_question');
  // Safety net for text stored before this fix: raw keys and the old humanized form.
  for (const text of [QA_KEY, QA_HUMANIZED, `Waiting: ${QA_KEY}.`, 'MCP: 1 ask wiki question 073cec47']) {
    const clean = stripInternalIds(text);
    assert.doesNotMatch(clean, /mcp_[0-9a-f]{6,}|:bot:|[0-9a-f]{12}/, `${text} -> ${clean}`);
  }
  assert.equal(stripInternalIds(QA_KEY), 'ask_wiki_question');
  assert.equal(stripInternalIds(QA_HUMANIZED), 'ask wiki question');
  assert.doesNotMatch(stripInternalIds(QA_KEY), INTERNAL_ID_PATTERN);
  // Ordinary text is untouched.
  for (const text of ['Calling GitHub: list pull requests', 'Use mcp_fixture tools', 'Remember: bot names']) assert.equal(stripInternalIds(text), text);
});

test('item 1: waiting reason, run log step and notifications use the MCP server and tool names', () => {
  const bot = createBot('owner', { name: 'QA Test Bot' });
  active(bot.id);
  const server = saveMcpServer('owner', { name: 'DeepWiki', transport: 'http', url: 'https://mcp.deepwiki.example/mcp', botIds: null });
  db.prepare('UPDATE mcp_servers SET tools=? WHERE id=?').run(JSON.stringify([{ name: 'ask_wiki_question', description: 'Ask', inputSchema: { type: 'object' } }]), server.id);
  const tool = mcpToolName(getMcpServer('owner', server.id)!, 'ask_wiki_question');
  const key = `${tool}:bot:${bot.id}`;
  assert.equal(mcpToolDisplay(tool, 'owner')!.label, 'DeepWiki: ask_wiki_question');
  // Waiting reason and the chat notification ("Action: ...") read the same label.
  assert.equal(approvalKeyLabel(key, { userId: 'owner' }), 'DeepWiki: ask_wiki_question');
  // A removed server still never shows the generated name; the card's stored server name wins.
  assert.equal(approvalKeyLabel(QA_KEY, { userId: 'owner', toolkitName: 'DeepWiki' }), 'DeepWiki: ask_wiki_question');
  assert.equal(approvalKeyLabel(QA_KEY, { userId: 'owner' }), 'MCP: ask_wiki_question');
  // Other per-Bot keys read as words; Composio slugs keep their existing wording.
  assert.equal(approvalKeyLabel(`deliver_artifact:bot:${bot.id}`), 'Deliver artifact');
  assert.equal(approvalKeyLabel('GMAIL_SEND_EMAIL'), null);
  // Run log and sidebar step.
  const described = describeTool(tool, { message: 'How does auth work?' }, 'Using a custom MCP tool', 'owner');
  assert.equal(described.app, 'DeepWiki');
  assert.equal(described.action, 'ask_wiki_question');
  assert.equal(described.stepText, 'Calling DeepWiki: ask_wiki_question');
  assert.equal(sidebarStepLabel(described.stepText), 'DeepWiki: ask_wiki_question');
  const fallback = describeTool('mcp_3422d08748ae_1_ask_wiki_question_073cec47', {}, '');
  assert.equal(fallback.stepText, 'Calling MCP: ask_wiki_question');
  for (const value of [described.app, described.action, described.stepText, fallback.stepText]) assert.doesNotMatch(value, RAW);
  // A live step recorded by an older server is cleaned on the client.
  assert.equal(liveStepText({ isRunning: true, step: { callId: 'c', app: 'MCP', text: 'Calling MCP: 1 ask wiki question 073cec47', since: 2 }, startedAt: 1 } as any), 'Calling MCP: ask wiki question');
  assert.equal(liveStepText({ isRunning: true, step: { callId: 'c', app: 'MCP', text: `Calling ${QA_KEY}`, since: 2 }, startedAt: 1 } as any), 'Calling ask_wiki_question');
});

test('item 2: the badge counts each waiting card once', () => {
  const items = [{ id: 'approval:apr_1', type: 'approval', botId: 'a' }];
  assert.equal(waitingCount(items, [{ id: 't1', botId: 'a', state: 'needs_input' }]), 2, 'a separate task on the same Bot is its own card');
  assert.equal(waitingCount(items, [{ id: 't1', botId: 'b', state: 'working' }, { id: 't2', botId: 'b', state: 'done' }]), 1, 'open work that does not need the user is not counted');
  assert.equal(waitingCount([...items, ...items], []), 1, 'a repeated item counts once');
  assert.equal(waitingCount([], [{ id: 't1', botId: 'a', state: 'needs_input' }, { id: 't1', botId: 'a', state: 'needs_input' }]), 1, 'a repeated task counts once');
  assert.equal(waitingCount([], []), 0);
});

test('item 2: GET /api/needs-you returns one count, live through answer and completion', () => {
  const bot = createBot('owner', { name: 'Badge Bot' });
  const other = createBot('owner', { name: 'Other Bot' });
  active(bot.id); active(other.id);
  // The board lists needs-you items plus the needs-input tasks of GET /api/tasks.
  const board = () => needsYou('owner').length + (db.prepare("SELECT COUNT(*) AS n FROM tasks t JOIN bots b ON b.id=t.bot_id WHERE b.user_id='owner' AND t.state='needs_input'").get() as { n: number }).n;
  const before = needsYouSummary('owner').count;
  assert.equal(before, board());
  const events: any[] = [];
  const off = hub.subscribe('owner', ev => { if (ev.type === 'tasks') events.push(ev); });
  const card = appendRow(bot.id, 'card', { type: 'card', card: 'approval', approvalId: 'apr_badge', title: 'Allow Badge Bot to use ask_wiki_question on DeepWiki?', detail: '', tool: QA_KEY, toolkitName: 'DeepWiki', args: {}, status: 'pending' } as any);
  db.prepare("INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at) VALUES ('apr_badge',?,?,?,?,'pending',?)").run(bot.id, card.seq, 'call_badge', QA_KEY, Date.now());
  assert.equal(events.length, 1, 'a new pending card announces a Tasks change');
  let summary = needsYouSummary('owner');
  assert.equal(summary.count, before + 1, JSON.stringify(summary));
  assert.equal(summary.items.filter(i => i.botId === bot.id).length, 1, 'one approval is one item');
  assert.doesNotMatch(summary.items.find(i => i.botId === bot.id)!.title, RAW);
  // A task on another Bot that needs the user is a second card.
  db.prepare("INSERT INTO tasks(id,bot_id,title,state,created_at,updated_at) VALUES ('task_other',?,?,'needs_input',?,?)").run(other.id, 'Pick a banner', Date.now(), Date.now());
  assert.equal(needsYouSummary('owner').count, before + 2);
  assert.equal(needsYouSummary('owner').count, board(), 'the badge equals the board');
  // Answering the approval announces the change and drops the approval.
  db.prepare("UPDATE approvals SET status='allowed' WHERE id='apr_badge'").run();
  updateRow(bot.id, card.seq, { ...(card.body as any), status: 'allowed' });
  assert.equal(events.length, 2, 'a status change announces a Tasks change');
  updateRow(bot.id, card.seq, { ...(card.body as any), status: 'allowed', detail: 'same status' });
  assert.equal(events.length, 2, 'a rewrite without a status change does not');
  summary = needsYouSummary('owner');
  assert.equal(summary.count, before + 1, 'the answered approval no longer counts');
  db.prepare("UPDATE tasks SET state='done' WHERE id='task_other'").run();
  assert.equal(needsYouSummary('owner').count, before, 'nothing left once answered and done');
  assert.equal(needsYouSummary('owner').count, board());
  off();
});

test('item 3: Bot order is Primary, pinned, created time, then id, on the server and in the client', () => {
  const rows = [
    { id: 'b', name: 'Brand Banner Studio', createdAt: 200, pinned: false },
    { id: 'a', name: 'QA Test Bot', createdAt: 100, pinned: false },
    { id: 'p', name: 'Chief of Staff', createdAt: 300, isPrimary: true },
    { id: 'c', name: 'Same time, later id', createdAt: 200 },
    { id: 'z', name: 'Pinned', createdAt: 999, pinned: true },
  ];
  const expected = ['p', 'z', 'a', 'b', 'c'];
  assert.deepEqual(sortBots(rows).map(b => b.id), expected);
  // Any input order gives the same result (no dependence on activity or arrival order).
  for (let n = 0; n < 20; n++) assert.deepEqual(sortBots([...rows].sort(() => Math.random() - 0.5)).map(b => b.id), expected);
  assert.equal(compareBots(rows[0], rows[0]), 0);
  // Server roster: activity does not reorder; two reads agree.
  const first = createBot('owner', { name: 'Order First' });
  const second = createBot('owner', { name: 'Order Second' });
  db.prepare('UPDATE bots SET created_at=? WHERE id=?').run(1000, first.id);
  db.prepare('UPDATE bots SET created_at=? WHERE id=?').run(2000, second.id);
  appendRow(second.id, 'message', { type: 'message', role: 'user', text: 'newest activity' } as any);
  const a = listBots('owner').map(b => b.id), b = listBots('owner').map(b => b.id);
  assert.deepEqual(a, b, 'two loads give one order');
  assert.ok(a.indexOf(first.id) < a.indexOf(second.id), 'older Bot stays first despite newer activity');
  assert.deepEqual(a, sortBots(listBots('owner')).map(bot => bot.id), 'server order equals the client comparator');
});

test('item 7: Codex names use one spelling and the pill names the plan the model really uses', () => {
  assert.equal(modelDisplayName('codex/gpt-6.1-terra', 'GPT-6.1 Terra'), 'GPT-6.1-Terra');
  assert.equal(modelDisplayName('codex/gpt-6.1-sol', 'GPT-6.1-Sol'), 'GPT-6.1-Sol');
  assert.equal(modelDisplayName('codex/gpt-5.6-terra', 'GPT-5.6-Terra'), 'GPT-5.6-Terra');
  assert.equal(modelDisplayName('codex/gpt-5.5', 'GPT-5.5'), 'GPT-5.5');
  assert.equal(modelDisplayName('claude/opus', 'Opus 5.5'), 'Opus 5.5');
  assert.equal(modelDisplayName('openai/gpt-5.5'), 'GPT 5.5', 'API model names are unchanged');
  const codexModel = { id: 'codex/gpt-6.1-sol', name: 'GPT-6.1-Sol', short: 'GPT-6.1-Sol', author: 'openai', efforts: ['medium'], defaultEffort: 'medium', reasoning: true, vision: true, context: 0, billing: 'plan' };
  const claudeModel = { ...codexModel, id: 'claude/opus', name: 'Opus 5.5', short: 'Opus 5.5', author: 'anthropic' };
  const catalog = { provider: 'claude-cli', billing: 'plan', defaultModel: 'claude/opus', byId: new Map<string, any>([[claudeModel.id, claudeModel], [codexModel.id, codexModel]]), plans: [{ provider: 'codex' as const, models: [codexModel as any], defaultModel: codexModel.id }] };
  const codexBot = modelSelection({ model: 'codex/gpt-6.1-sol', effort: 'medium' }, catalog as any);
  assert.equal(codexBot.planProvider, 'codex');
  assert.equal(selectedPlanLabel(codexBot, 'claude-cli', 'max'), 'Codex plan', 'a Codex model never says it uses the Claude plan');
  const claudeBot = modelSelection({ model: 'claude/opus', effort: 'medium' }, catalog as any);
  assert.equal(selectedPlanLabel(claudeBot, 'claude-cli', 'max'), 'Claude Max plan');
  assert.equal(selectedPlanLabel(modelSelection({ model: null, effort: 'medium' }, catalog as any), 'claude-cli', 'max'), 'Claude Max plan');
});

test('web-1: every waiting task survives capped history and active tasks lead, scoped to the account', () => {
  const bot = createBot('owner', { name: 'Busy board' });
  const stranger = createBot('other', { name: 'Other account' });
  const put = db.prepare('INSERT INTO tasks(id,bot_id,title,state,note,created_at,updated_at) VALUES(?,?,?,?,?,?,?)');
  for (let i = 0; i < 205; i++) put.run(`waiting-${i}`, bot.id, `Review ${i}`, 'needs_input', '', 1, 1);
  put.run('working-old', bot.id, 'Still running', 'working', '', 1, 1);
  for (let i = 0; i < 220; i++) put.run(`done-${i}`, bot.id, `Done ${i}`, 'done', '', 2, i + 2);
  put.run('private-task', stranger.id, 'Private', 'needs_input', '', 3, 3);
  const tasks = listAccountTasks('owner');
  assert.equal(tasks.filter(t => t.botId === bot.id && t.state === 'needs_input').length, 205);
  assert.equal(tasks.filter(t => t.state === 'done').length, 200);
  assert.ok(tasks.findIndex(t => t.id === 'working-old') < tasks.findIndex(t => t.state === 'done'));
  assert.equal(tasks.some(t => t.id === 'private-task'), false);
  assert.equal(waitingCount(needsYou('owner'), tasks), needsYouSummary('owner').count);
});
