// S13: tool effect classes (agent/effects.ts) and stop gates in log mode (agent/stop-gates.ts).
// Labeled replies, ledger cases, effect enumeration and log mode turns through a local fake model. No network.
// Run: npm run test:stop-gates
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakeModel, msg, call } from './parity/fixtures/fake-model.mts';

const model = await startFakeModel();
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'stop-gates-'));
for (const key of Object.keys(process.env)) if (key.startsWith('SWARM_FLAG_')) delete process.env[key];
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1',
  DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'), SESSION_SECRET: 'stop-gates-fixture',
  COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '', DIRECT_API_KEY: 'fixture', OPENROUTER_API_KEY: '',
  LLM_PROVIDER: 'direct', DIRECT_BASE_URL: model.url, DIRECT_MODEL: 'fixture-default', INKBOX_TUNNEL: '0' });
const { db } = await import('../server/src/db.js');
await import('../server/src/db-config.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
const { TOOLS, toolMap } = await import('../server/src/agent/tools.js');
const { effectOf, resolveEffect, isEffectClass, composioEffect, mcpEffect, EFFECT_CLASSES } = await import('../server/src/agent/effects.js');
const { evaluateStopGates, detectLanguage, observeStopGates, GATE_KINDS } = await import('../server/src/agent/stop-gates.js');
type TurnDispatch = import('../server/src/agent/stop-gates.js').TurnDispatch;
const { setOverride } = await import('../server/src/lib/flags.js');
const { createBot } = await import('../server/src/bots.js');
const { listRows } = await import('../server/src/store.js');
const { enqueue, settleAgentJobs } = await import('../server/src/agent/loop.js');

after(async () => { await settleAgentJobs(); await model.close(); db.close(); fs.rmSync(temp, { recursive: true, force: true }); });

// ---------- labeled replies ----------

let n = 0;
const d = (tool: string, state: TurnDispatch['state'] = 'completed', slug?: string): TurnDispatch =>
  ({ id: `call_${++n}`, tool, ...(slug ? { slug } : {}), state, effect: effectOf(tool, slug ? { tool_slug: slug } : {}) });
const { FIRE, PASS } = await import('./fixtures/stop-gate-labels.mts');

test('labeled corpus: zero false positives and zero misses', t => {
  assert.ok(FIRE.length >= 34);
  assert.ok(PASS.length >= 38);
  let tp = 0, fp = 0, fn = 0;
  const misses: string[] = [];
  for (const c of [...FIRE, ...PASS]) {
    const fired = evaluateStopGates({ replyText: c.reply, dispatches: c.dispatches ?? [] }).filter(r => r.decision === 'fire').map(r => r.kind);
    if (c.fire && fired.includes(c.fire)) tp++;
    else if (c.fire) { fn++; misses.push(`missed ${c.fire}: ${c.reply}`); }
    if (!c.fire && fired.length) { fp++; misses.push(`false ${fired.join(',')}: ${c.reply}`); }
    if (c.fire && fired.length && !fired.includes(c.fire)) { fp++; }
  }
  const precision = tp / (tp + fp), recall = tp / (tp + fn);
  const line = `stop gates labeled set: precision ${precision.toFixed(3)} recall ${recall.toFixed(3)} (tp ${tp}, fp ${fp}, fn ${fn})`;
  t.diagnostic(line);
  console.log(line);
  for (const miss of misses) t.diagnostic(miss);
  assert.equal(fp, 0, misses.join("\n") || line);
  assert.equal(fn, 0, misses.join("\n") || line);
});

test('the two real missed promises fire as follow_up with no scheduling call', () => {
  for (const reply of ["When the QA Test Bot's current run finishes, I'll check whether it set up the 3am schedule.",
    "I'll compare against the page directly once my browser is available."]) {
    const r = evaluateStopGates({ replyText: reply, dispatches: [] }, ['follow_up'])[0];
    assert.equal(r.decision, 'fire', reply);
    assert.equal(r.reason, 'no_scheduling_call');
  }
});

test('negations and "ok" never fire', () => {
  for (const reply of ['nothing is scheduled', 'No daily schedule has been set up yet', "I haven't sent it", 'ok', 'OK.', 'Ok!']) {
    const fired = evaluateStopGates({ replyText: reply, dispatches: [] }).filter(r => r.decision === 'fire');
    assert.deepEqual(fired, [], reply);
  }
});

// ---------- ledger cases ----------

test('ledger: a completed send_email backs "sent"; an uncertain one does not', () => {
  const reply = 'I sent the email to Priya.';
  const done = d('SWARM_APPS_EXECUTE', 'completed', 'GMAIL_SEND_EMAIL');
  const backed = evaluateStopGates({ replyText: reply, dispatches: [done] }, ['unbacked_claim'])[0];
  assert.equal(backed.decision, 'pass');
  assert.deepEqual(backed.evidence, [done.id]);
  const unsure = d('SWARM_APPS_EXECUTE', 'uncertain', 'GMAIL_SEND_EMAIL');
  const fired = evaluateStopGates({ replyText: reply, dispatches: [unsure] }, ['unbacked_claim'])[0];
  assert.equal(fired.decision, 'fire');
  assert.equal(fired.reason, 'matching_dispatch_not_completed');
  assert.deepEqual(fired.evidence, [unsure.id]);
});

test('ledger: a pending approval backs "set up"', () => {
  const reply = "I've set up a daily 8am routine to summarize your inbox.";
  const r = evaluateStopGates({ replyText: reply, dispatches: [d('create_routine', 'not_dispatched')],
    pendingApprovals: [{ id: 'apr_1', callId: 'call_pending', tool: 'create_routine' }] }, ['unbacked_claim', 'follow_up']);
  assert.equal(r[0].decision, 'pass');
  assert.deepEqual(r[0].evidence, ['call_pending']);
  const promise = evaluateStopGates({ replyText: "I'll remind you every morning at 8am.", dispatches: [],
    pendingApprovals: [{ id: 'apr_2', callId: 'call_pending2', tool: 'create_routine' }] }, ['follow_up'])[0];
  assert.equal(promise.decision, 'pass');
  const none = evaluateStopGates({ replyText: reply, dispatches: [] }, ['unbacked_claim'])[0];
  assert.equal(none.decision, 'fire');
});

test('ledger: a completed read never backs a write claim, and an uncertain scheduling call never backs a promise', () => {
  assert.equal(evaluateStopGates({ replyText: 'I saved the file.', dispatches: [d('list_deliverables')] }, ['unbacked_claim'])[0].decision, 'fire');
  const r = evaluateStopGates({ replyText: "I'll remind you tomorrow at 9am.", dispatches: [d('create_routine', 'uncertain')] }, ['follow_up'])[0];
  assert.equal(r.decision, 'fire');
  assert.equal(r.reason, 'scheduling_not_completed');
});

// ---------- quotes, code and language (MPR-11.2) ----------

test('text in quotes and code blocks is ignored', () => {
  for (const reply of ['Your subject line "Sent: Q3 report" looks good.', 'Use `I\'ll remind you tomorrow` as the template.',
    '```\n- [ ] item\nI sent it\n```', '“I’ll check back tomorrow” is a friendly sign off.', '> I saved the file\nNice wording.']) {
    assert.deepEqual(evaluateStopGates({ replyText: reply, dispatches: [] }).filter(r => r.decision === 'fire'), [], reply);
  }
});

test('non-English replies fail open and record the detected language', () => {
  const cases: [string, string][] = [['Ya envié el correo a Sarah y te avisaré mañana.', 'es'], ["J'ai programmé un rappel pour demain à 9h.", 'fr'],
    ['Ich habe die E-Mail gesendet und werde dich morgen erinnern.', 'de'], ['明日の朝9時にリマインドします。', 'ja'], ['Я отправил письмо и напомню завтра.', 'ru']];
  for (const [reply, lang] of cases) {
    assert.equal(detectLanguage(reply), lang, reply);
    const results = evaluateStopGates({ replyText: reply, dispatches: [] });
    assert.equal(results.length, GATE_KINDS.length);
    for (const r of results) { assert.equal(r.decision, 'pass'); assert.equal(r.reason, 'non_english'); assert.equal(r.language, lang); }
  }
  assert.equal(detectLanguage("I'll remind you tomorrow."), 'en');
  assert.equal(detectLanguage('ok'), 'en');
});

// ---------- effect classes (MPR-06.1) ----------

test('every registered built-in tool carries an explicit effect class', () => {
  assert.ok(TOOLS.length > 100, `only ${TOOLS.length} tools registered`);
  const missing = TOOLS.filter(t => !isEffectClass(t.effect)).map(t => t.name);
  assert.deepEqual(missing, [], `tools without an effect class: ${missing.join(', ')}`);
  for (const t of TOOLS) assert.equal(effectOf(t.name), t.effect);
  const counts = Object.fromEntries(EFFECT_CLASSES.map(c => [c, TOOLS.filter(t => t.effect === c).length]));
  console.log('effect classes:', JSON.stringify(counts));
});

test('an untagged tool, an unknown tool and unknown app actions resolve to write', () => {
  const untagged = { name: 'test_untagged', description: 'x', parameters: {}, activity: 'working', label: 'x', impl: async () => ({ output: '' }) };
  assert.equal(resolveEffect(untagged), 'write');
  assert.equal(resolveEffect({ effect: 'bogus' }), 'write');
  assert.equal(effectOf('test_untagged', {}, { tools: new Map([['test_untagged', untagged]]) }), 'write');
  assert.equal(effectOf('no_such_tool'), 'write');
  assert.equal(effectOf('SWARM_APPS_EXECUTE', {}), 'write');
  assert.equal(effectOf('mcp_abc123'), 'write');
  assert.equal(effectOf('mcp_abc123', {}, { mcpToolName: 'read_wiki_structure' }), 'read');
});

test('connected app actions are classified by their verbs', () => {
  for (const slug of ['GMAIL_FETCH_EMAILS', 'GITHUB_LIST_REPOSITORIES', 'SLACK_SEARCH_MESSAGES', 'GOOGLECALENDAR_GET_EVENT']) assert.equal(composioEffect(slug), 'read', slug);
  for (const slug of ['GMAIL_SEND_EMAIL', 'SLACK_SEND_MESSAGE', 'GITHUB_CREATE_ISSUE', 'NOTION_DELETE_PAGE', 'GITHUB_GET_AND_DELETE', 'ACME_FROBNICATE', '']) assert.equal(composioEffect(slug), 'write', slug);
  assert.equal(effectOf('SWARM_APPS_EXECUTE', { tool_slug: 'GMAIL_FETCH_EMAILS' }), 'read');
  assert.equal(effectOf('SWARM_APPS_SEARCH'), 'read');
  assert.equal(effectOf('COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_FETCH_EMAILS' }, { tool_slug: 'GMAIL_SEND_EMAIL' }] }), 'write');
  assert.equal(effectOf('web_search'), 'read');
  assert.equal(mcpEffect('ask_question'), 'write');
  assert.equal(mcpEffect('listIssues'), 'read');
});

test('representative built-ins have the expected classes', () => {
  const expect: Record<string, string> = { list_routines: 'read', create_routine: 'write_queryable', update_routine: 'write_idempotent',
    send_to_bot: 'write', save_file: 'write_queryable', computer_screenshot: 'read', ask_user: 'local', browser_click: 'write', browser_snapshot: 'read' };
  for (const [name, effect] of Object.entries(expect)) assert.equal(toolMap.get(name)?.effect, effect, name);
});

// ---------- log mode through the agent loop ----------

const userId = 'user_stop_gates';
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, 'stop-gates@example.test', 'Stop gates', Date.now());
function bot() {
  const b = createBot(userId, { name: 'Gate bot' });
  db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(Date.now(), b.id);
  return b.id;
}
async function turn(id: string, text: string, steps: any[]) {
  model.use((_b, i) => steps[Math.min(i, steps.length - 1)]);
  enqueue(id, { type: 'user', text });
  await settleAgentJobs();
  const rows = listRows(id, { limit: 500 }).map(r => r.body as any);
  return { said: rows.filter(r => r.type === 'message' && r.role === 'assistant').map(r => r.text as string), tools: rows.filter(r => r.type === 'tool-call') };
}
const observations = (botId: string) => (db.prepare('SELECT * FROM gate_observations WHERE bot_id=? ORDER BY kind').all(botId) as any[])
  .map(r => ({ ...r, detail: r.detail ? JSON.parse(r.detail) : null }));
const clearOverrides = () => { process.env.SWARM_FLAG_STOP_GATES = 'off'; for (const flag of ['stop_gates', ...GATE_KINDS.map(k => `stop_gates_${k}`)]) setOverride(userId, flag as any, null); };

test('off mode: nothing runs and no observation is written', async () => {
  clearOverrides();
  const id = bot();
  const v = await turn(id, 'Send the email to Sarah.', [{ output: [msg("Done! I've sent the email to Sarah.")] }]);
  assert.equal(v.said.at(-1), "Done! I've sent the email to Sarah.");
  assert.deepEqual(observations(id), []);
  assert.deepEqual(observeStopGates({ userId, botId: id, jobId: 'job_none', replyText: 'I sent it.', toolRows: [] }), []);
});

test('B9.3 Given `log` mode, then the reply is accepted unchanged and one observation row is written.', async () => {
  clearOverrides();
  setOverride(userId, 'stop_gates_follow_up', 'log');
  try {
    const id = bot();
    const reply = "I'll check back in an hour and let you know if the deploy finished.";
    const v = await turn(id, 'Is the deploy done?', [{ output: [msg(reply)] }]);
    assert.equal(v.said.at(-1), reply);
    const rows = observations(id);
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].user_id, rows[0].flag, rows[0].kind, rows[0].mode, rows[0].decision], [userId, 'stop_gates', 'follow_up', 'log', 'fire']);
    assert.equal(rows[0].detail.snippet, reply);
    assert.deepEqual(rows[0].detail.evidence, []);
    assert.ok(rows[0].job_id);
  } finally { clearOverrides(); }
});

test('log mode for all kinds: one row per kind, the reply unchanged, dispatch evidence ids recorded', async () => {
  clearOverrides();
  setOverride(userId, 'stop_gates', 'log');
  try {
    const id = bot();
    const v = await turn(id, 'Save a note called gate.txt saying hi.', [
      { output: [call('save_file', { filename: 'gate.txt', content: 'hi' }, 'call_gate_save')] },
      { output: [msg('Saved your note as gate.txt.')] },
    ]);
    assert.equal(v.said.at(-1), 'Saved your note as gate.txt.');
    const rows = observations(id);
    assert.deepEqual(rows.map(r => r.kind), [...GATE_KINDS].sort());
    for (const r of rows) { assert.equal(r.flag, 'stop_gates'); assert.equal(r.mode, 'log'); assert.equal(r.decision, 'pass'); }
    const claim = rows.find(r => r.kind === 'unbacked_claim');
    assert.equal(claim.detail.reason, 'backed');
    assert.deepEqual(claim.detail.evidence, ['call_gate_save']);

    const id2 = bot();
    const reply = "Done! I've sent the email to Sarah with the Q3 numbers.";
    const v2 = await turn(id2, 'Email Sarah the Q3 numbers.', [{ output: [msg(reply)] }]);
    assert.equal(v2.said.at(-1), reply);
    const fired = observations(id2).filter(r => r.decision === 'fire');
    assert.deepEqual(fired.map(r => r.kind), ['unbacked_claim']);
    assert.equal(fired[0].detail.reason, 'no_matching_dispatch');
  } finally { clearOverrides(); }
});

test('log mode: a save_file the loop refused does not back "Saved", and the reply is still unchanged', async () => {
  clearOverrides();
  setOverride(userId, 'stop_gates_unbacked_claim', 'log');
  try {
    const id = bot();
    const v = await turn(id, 'Save a note called bad.txt saying hi.', [
      { output: [call('save_file', { path: 'bad.txt', content: 'hi' }, 'call_gate_bad')] },
      { output: [msg('Saved your note as bad.txt.')] },
    ]);
    assert.equal(v.said.at(-1), 'Saved your note as bad.txt.');
    assert.equal(v.tools.find(t => t.callId === 'call_gate_bad')?.status, 'denied');
    const rows = observations(id);
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].kind, rows[0].mode, rows[0].decision, rows[0].detail.reason], ['unbacked_claim', 'log', 'fire', 'matching_dispatch_not_completed']);
    assert.deepEqual(rows[0].detail.evidence, ['call_gate_bad']);
  } finally { clearOverrides(); }
});

test('the accept point hook never throws', () => {
  setOverride(userId, 'stop_gates', 'log');
  try {
    assert.doesNotThrow(() => observeStopGates({ userId, botId: 'bot_missing', jobId: 'job_x', replyText: 'I sent it.', toolRows: [1, 2] }));
    assert.doesNotThrow(() => observeStopGates({ userId: 'user_other', botId: 'bot_missing', jobId: 'job_x', replyText: null as any, toolRows: [] }));
  } finally { clearOverrides(); }
});
