// S9 quiet routine runs (PAR-07, B7.1, B7.2; flag routine_quiet): parser cases, and routine runs end to end
// through the real turn loop against a local fake Responses endpoint, a fake text adapter on a live link and a
// fake delivery transport. No network, keys, VM or real accounts.
// Run: npm run test:quiet-runs
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakeModel, msg, call, type Handler } from './parity/fixtures/fake-model.mts';

const model = await startFakeModel();
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-quiet-runs-'));
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1',
  DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'), SESSION_SECRET: 'test-only-secret',
  COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: 'fixture', DIRECT_API_KEY: 'fixture', OPENROUTER_API_KEY: '',
  LLM_PROVIDER: 'direct', DIRECT_BASE_URL: model.url, DIRECT_MODEL: 'fixture-default', INKBOX_TUNNEL: '0',
  ROUTINE_MIN_INTERVAL_MIN: '0', ROUTINE_MAX_RUNS_PER_DAY: '0', ROUTINE_PAUSE_IF_USER_IDLE_DAYS: '0',
});
delete process.env.SWARM_FLAG_ROUTINE_QUIET;

const { db } = await import('../server/src/db.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
const { createBot } = await import('../server/src/bots.js');
const { listRows, onRowChange } = await import('../server/src/store.js');
const { enqueue, settleAgentJobs } = await import('../server/src/agent/loop.js');
const routines = await import('../server/src/routines.js');
const { setOverride } = await import('../server/src/lib/flags.js');
const { hub } = await import('../server/src/lib/hub.js');
const { registerAdapter, startBridge, drain } = await import('../server/src/messaging/bridge.js');
const { upsertLink } = await import('../server/src/messaging/store.js');
const { listRoutineRuns } = await import('../server/src/deliverables/runs.js');
const { recordArtifact } = await import('../server/src/deliverables/artifacts.js');
const { requestDelivery, sendDelivery } = await import('../server/src/deliverables/delivery.js');
const quiet = await import('../server/src/routines/quiet.js');
routines.initRoutines(enqueue);

// ---------- observers: every row, every phone send, every live draft ----------
const texted: { to: string; text: string }[] = [];
registerAdapter({ transport: 'inkbox', ready: () => true, format: s => s, maxChars: () => 4000,
  send: async (link: any, m: any) => { texted.push({ to: link.phone, text: m.text }); return `ext_${texted.length}`; } } as any);
const stopBridge = startBridge();
const rowEvents: { botId: string; kind: string; body: any }[] = [];
const stopRows = onRowChange((_u, row) => { rowEvents.push({ botId: row.botId, kind: row.kind, body: row.body }); });
const drafts: { botId: string; text: string }[] = [];

after(async () => {
  for (const r of db.prepare('SELECT id FROM routines').all() as { id: string }[]) routines.unscheduleRoutine(r.id);
  await settleAgentJobs(); stopRows(); stopBridge(); await model.close(); db.close(); fs.rmSync(temp, { recursive: true, force: true });
});

let n = 0;
function account(mode: 'off' | 'log' | 'on', tz = 'America/New_York') {
  const user = `u_quiet_${++n}`;
  db.prepare('INSERT INTO users(id,email,name,created_at,timezone) VALUES (?,?,?,?,?)').run(user, `${user}@example.test`, user, Date.now(), tz);
  const bot = createBot(user, { name: `Quiet bot ${n}`, isPrimary: true });
  db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(Date.now(), bot.id);
  if (mode !== 'off') setOverride(user, 'routine_quiet', mode);
  upsertLink(user, 'imessage', 'inkbox', { status: 'connected', phone: `1555000${String(n).padStart(4, '0')}` } as any);
  hub.subscribe(user, (ev: any) => { if (ev.type === 'draft' && ev.text) drafts.push({ botId: ev.botId, text: ev.text }); });
  return { user, bot: bot.id };
}

async function routineRun(a: { user: string; bot: string }, h: Handler) {
  model.use(h);
  const rt = `rt_quiet_${++n}`;
  db.prepare("INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES (?,?,?,?,?,?,1,?)")
    .run(rt, a.bot, 'Inbox check', 'Check for new invoices.', '0 9 * * *', 'America/New_York', Date.now());
  const before = { requests: model.requests.length, rows: rowEvents.length, texted: texted.length, drafts: drafts.length,
    unread: (db.prepare('SELECT unread FROM bots WHERE id=?').get(a.bot) as any).unread as number };
  const r = routines.runRoutine(rt, 'schedule', { fireKey: `test:${rt}` });
  assert.equal(r.ok, true, JSON.stringify(r));
  await settleAgentJobs();
  await drain(a.user);
  await new Promise(res => setTimeout(res, 50));
  await drain(a.user);
  const run = db.prepare('SELECT * FROM routine_executions WHERE id=?').get(r.runId) as any;
  const jobId = run.job_id as string;
  const newRows = rowEvents.slice(before.rows).filter(e => e.botId === a.bot);
  return {
    run, jobId, rt,
    requests: model.requests.slice(before.requests),
    said: listRows(a.bot, { limit: 500 }).map(x => x.body as any).filter(b => b.type === 'message' && b.role === 'assistant' && b.jobId === jobId).map(b => b.text as string),
    messageEvents: newRows.filter(e => e.body.type === 'message'),
    noticeEvents: newRows.filter(e => e.body.type === 'notice'),
    texted: texted.slice(before.texted),
    drafts: drafts.slice(before.drafts).filter(d => d.botId === a.bot),
    unreadDelta: (db.prepare('SELECT unread FROM bots WHERE id=?').get(a.bot) as any).unread - before.unread,
    history: listRoutineRuns(a.user, a.bot, rt)[0],
  };
}
const lastUserText = (body: any) => { const items = (body.input ?? []).filter((i: any) => i.role === 'user'); const c = items.at(-1)?.content; return typeof c === 'string' ? c : Array.isArray(c) ? c.map((p: any) => p.text ?? '').join(' ') : ''; };

// ================= parser (B7.1, B7.2) =================
test('parser: narration above NOTHING NEW is quiet ("Checked 14 emails.")', () => {
  assert.deepEqual(quiet.parseQuietReply('Checked 14 emails.\nNOTHING NEW'), { token: true, quiet: true, content: 'Checked 14 emails.' });
  assert.equal(quiet.parseQuietReply('NOTHING NEW').quiet, true);
  assert.equal(quiet.parseQuietReply('Checked 14 emails. No new invoices since yesterday.\n\nNOTHING NEW\n\n').quiet, true);
});
const noFindingNotes = ['Checked 14 emails.', 'Checked your inbox. No new invoices.', 'Nothing new since the last check.',
  'Nothing new since the last check. No new invoices.', 'Checked the inbox.\nNo new messages since yesterday.'];
test('launch quiet regression: every supported no-finding note is quiet', () => {
  for (const content of noFindingNotes) assert.deepEqual(quiet.parseQuietReply(`${content}\nNOTHING NEW`), { token: true, quiet: true, content });
});
test('launch quiet regression: findings, structure, and oversized notes are never suppressed', () => {
  for (const content of ['No new invoices. Production is down.', 'Nothing new since the last check. One invoice needs approval.',
    'No new invoices, but an old payment failed.', 'Checked 2 new emails.', '2 new invoices.', 'Two new invoices.',
    '- No new invoices.', '1. No new invoices.', 'No new invoices. https://example.test', '[No new invoices.](https://example.test)',
    'Nothing new.\nNo new invoices.\nChecked.', 'Nothing new. '.repeat(20).trim()]) {
    assert.deepEqual(quiet.parseQuietReply(`${content}\nNOTHING NEW`), { token: true, quiet: false, content });
  }
});
test('rout-4: substantive short content is preserved, even beside a check receipt', () => {
  for (const content of ['Production is down. Please investigate now.', 'One new invoice needs approval.',
    'Checked 14 emails. Production is down.', 'Checked 14 emails.\nPayment failed.', 'Checked urgent failures.', 'Looked through the inbox.']) {
    assert.deepEqual(quiet.parseQuietReply(`${content}\nNOTHING NEW`), { token: true, quiet: false, content });
  }
});
test('parser: trailing spaces are ignored, case and leading spaces are not', () => {
  assert.equal(quiet.parseQuietReply('Checked.\nNOTHING NEW   ').quiet, true);
  assert.equal(quiet.parseQuietReply('Checked.\nNOTHING NEW\t\r\n').quiet, true);
  for (const text of ['Checked.\nnothing new', 'Checked.\nNothing New', 'Checked.\nNothing new.', 'Checked.\nNOTHING NEW.', 'Checked.\n  NOTHING NEW', 'NOTHING NEW yet', '**NOTHING NEW**']) {
    const p = quiet.parseQuietReply(text);
    assert.equal(p.token, false, text); assert.equal(p.quiet, false, text); assert.equal(p.content, text);
  }
});
test('parser: the token must be the last non-empty line', () => {
  const text = 'NOTHING NEW\nActually, one invoice from Acme arrived.';
  assert.deepEqual(quiet.parseQuietReply(text), { token: false, quiet: false, content: text });
});
test('parser: content above the token is delivered without the token', () => {
  const report = 'Two new invoices arrived:\n- Acme, $1,200, due Dec 20\n- Globex, $310, due Dec 28';
  assert.deepEqual(quiet.parseQuietReply(`${report}\nNOTHING NEW`), { token: true, quiet: false, content: report });
  const long = 'Your landlord replied about the lease renewal and asked whether you want to keep the current rate or move to a two year term at a lower monthly price. They need an answer by Friday so they can draft the paperwork.';
  assert.deepEqual(quiet.parseQuietReply(`${long}\n\nNOTHING NEW`), { token: true, quiet: false, content: long });
  assert.equal(quiet.parseQuietReply('See https://example.test/inv/1\nNOTHING NEW').quiet, false);
});
test('history copy: "Ran at 9:00 AM. Nothing new." in the account zone', () => {
  const nineNy = Date.parse('2026-03-02T09:00:00-05:00');
  assert.equal(quiet.quietHistoryNote(nineNy, 'America/New_York'), 'Ran at 9:00 AM. Nothing new.');
  assert.equal(quiet.quietHistoryNote(nineNy, 'UTC'), 'Ran at 2:00 PM. Nothing new.');
  assert.equal(quiet.quietHistoryNote(nineNy, 'America/New_York', 'Ran at 9:00 AM to catch up on the 8:00 AM run.'), 'Ran at 9:00 AM to catch up on the 8:00 AM run. Nothing new.');
});

// ================= end to end =================
test('on: the routine prompt carries the NOTHING NEW instruction', async () => {
  const a = account('on');
  const v = await routineRun(a, () => ({ output: [msg('Checked 14 emails.\nNOTHING NEW')] }));
  assert.equal(v.requests.length, 1);
  const prompt = lastUserText(v.requests[0]);
  assert.match(prompt, /^\[Routine "Inbox check" is running now\. Do this:\]\nCheck for new invoices\./);
  assert.ok(prompt.includes(`\n\n${quiet.QUIET_INSTRUCTION}`), prompt);
  assert.match(quiet.QUIET_INSTRUCTION, /last line that is exactly NOTHING NEW/);
});

test('on: a quiet run posts nothing anywhere (no rows, no notification, no text, no draft) and reads "Nothing new." in history', async () => {
  const a = account('on');
  const v = await routineRun(a, () => ({ output: [msg('Checked 14 emails.\nNOTHING NEW')] }));
  assert.equal(v.run.status, 'completed');
  assert.deepEqual(v.said, []);
  assert.deepEqual(v.messageEvents, [], 'no message row was written, so no row listener (push, phone, voice) saw one');
  assert.deepEqual(v.noticeEvents, []);
  assert.deepEqual(v.texted, [], 'nothing was texted');
  assert.deepEqual(v.drafts, [], 'no live draft was streamed');
  // The fixture streams a reply in one write, so also check the hold directly: routine jobs only, on mode only.
  assert.equal(quiet.holdsRoutineDraft(a.user, v.jobId), true);
  assert.equal(quiet.holdsRoutineDraft(a.user, 'job_not_a_routine'), false);
  assert.equal(v.unreadDelta, 0);
  assert.equal(v.run.report_state, 'quiet');
  const ranAt = v.run.started_at ?? v.run.created_at;
  const expected = quiet.quietHistoryNote(ranAt, 'America/New_York');
  assert.match(expected, /^Ran at \d{1,2}:\d{2} (AM|PM)\. Nothing new\.$/);
  assert.equal(v.run.history_note, expected);
  assert.equal(v.history.note, expected, 'the run history row reads the B7.1 copy');
  // Only the decision is observed, never the reply text.
  const obs = db.prepare("SELECT decision,detail FROM gate_observations WHERE user_id=? AND flag='routine_quiet'").all(a.user) as any[];
  assert.deepEqual(obs.map(o => o.decision), ['quiet']);
  assert.doesNotMatch(obs[0].detail, /Checked 14 emails/);
});

test('rout-4: a short substantive report reaches chat and phone with all routine gates on', async () => {
  const a = account('on'), report = 'Production is down. Please investigate now.';
  const v = await routineRun(a, () => ({ output: [msg(`${report}\nNOTHING NEW`)] }));
  assert.deepEqual(v.said, [report]);
  assert.equal(v.texted.length, 1);
  assert.ok(v.texted[0].text.includes(report));
  assert.notEqual(v.run.report_state, 'quiet');
});
test('launch quiet regression: no-finding notes produce no chat, phone, notification, or unread activity', async () => {
  for (const note of noFindingNotes) {
    const a = account('on'), v = await routineRun(a, () => ({ output: [msg(`${note}\nNOTHING NEW`)] }));
    assert.deepEqual(v.said, [], note); assert.deepEqual(v.texted, [], note);
    assert.deepEqual(v.messageEvents, [], note); assert.deepEqual(v.noticeEvents, [], note);
    assert.deepEqual(v.drafts, [], note); assert.equal(v.unreadDelta, 0, note);
    assert.equal(v.run.report_state, 'quiet', note);
  }
});
test('launch quiet regression: a finding alongside a no-finding sentence still reaches chat and phone', async () => {
  const a = account('on'), report = 'Production is down. Please investigate now.';
  const v = await routineRun(a, () => ({ output: [msg('No new invoices.'), msg(`${report}\nNOTHING NEW`)] }));
  assert.deepEqual(v.said, ['No new invoices.', report]);
  assert.ok(v.texted.some(t => t.text.includes(report)));
  assert.notEqual(v.run.report_state, 'quiet');
});
test('on: content above the token is delivered without it (chat and phone)', async () => {
  const a = account('on');
  const report = 'Two new invoices arrived:\n- Acme, $1,200, due Dec 20\n- Globex, $310, due Dec 28';
  const v = await routineRun(a, () => ({ output: [msg(`${report}\nNOTHING NEW`)] }));
  assert.deepEqual(v.said, [report]);
  assert.equal(v.texted.length, 1);
  assert.ok(!v.texted[0].text.includes('NOTHING NEW'), v.texted[0].text);
  assert.ok(v.texted[0].text.includes('Acme, $1,200'), v.texted[0].text);
  assert.equal(v.run.report_state, null);
  assert.equal(v.run.history_note, null);
});

test('on: a lowercase token is not quiet and is delivered as written', async () => {
  const a = account('on');
  const v = await routineRun(a, () => ({ output: [msg('Checked 14 emails.\nnothing new')] }));
  assert.deepEqual(v.said, ['Checked 14 emails.\nnothing new']);
  assert.equal(v.texted.length, 1);
  assert.equal(v.run.report_state, null);
});

test('on: a quiet reply after a tool step is still quiet; a stay_silent run is unchanged', async () => {
  const a = account('on');
  const v = await routineRun(a, (_b, i) => i === 0 ? { output: [call('recall', { query: 'invoices' })] } : { output: [msg('Checked 14 emails.\nNOTHING NEW')] });
  assert.equal(v.requests.length, 2);
  assert.deepEqual(v.said, []);
  assert.deepEqual(v.texted, []);
  assert.equal(v.run.report_state, 'quiet');
  const s = await routineRun(a, () => ({ output: [call('stay_silent', { reason: 'nothing new' })] }));
  assert.deepEqual(s.said, []);
  assert.equal(s.run.report_state, null, 'stay_silent keeps its existing behavior');
});

test('on: a chat turn that ends with NOTHING NEW is not a routine and is delivered as written', async () => {
  const a = account('on');
  model.use(() => ({ output: [msg('Checked.\nNOTHING NEW')] }));
  enqueue(a.bot, { type: 'user', text: 'Anything new?' });
  await settleAgentJobs();
  const said = listRows(a.bot, { limit: 500 }).map(x => x.body as any).filter(b => b.type === 'message' && b.role === 'assistant').map(b => b.text);
  assert.deepEqual(said, ['Checked.\nNOTHING NEW']);
  assert.doesNotMatch(lastUserText(model.requests.at(-1)), /NOTHING NEW/);
});

test('off: behavior equals main (no instruction, reply delivered verbatim, nothing recorded)', async () => {
  const a = account('off');
  const v = await routineRun(a, () => ({ output: [msg('Checked 14 emails.\nNOTHING NEW')] }));
  assert.ok(lastUserText(v.requests[0]).startsWith('[Routine "Inbox check" is running now. Do this:]\nCheck for new invoices.'));
  assert.ok(!lastUserText(v.requests[0]).includes(quiet.QUIET_INSTRUCTION));
  assert.deepEqual(v.said, ['Checked 14 emails.\nNOTHING NEW']);
  assert.equal(v.texted.length, 1);
  assert.equal(quiet.holdsRoutineDraft(a.user, v.jobId), false, 'the live draft is not held, as on main');
  assert.equal(v.run.report_state, null);
  assert.equal(v.run.history_note, null);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM gate_observations WHERE user_id=? AND flag='routine_quiet'").get(a.user) as any).n, 0);
});

test('log: computes and observes, delivers as today, prompt unchanged', async () => {
  const a = account('log');
  const v = await routineRun(a, () => ({ output: [msg('Checked 14 emails.\nNOTHING NEW')] }));
  assert.ok(lastUserText(v.requests[0]).startsWith('[Routine "Inbox check" is running now. Do this:]\nCheck for new invoices.'));
  assert.ok(!lastUserText(v.requests[0]).includes(quiet.QUIET_INSTRUCTION));
  assert.deepEqual(v.said, ['Checked 14 emails.\nNOTHING NEW']);
  assert.equal(v.texted.length, 1);
  assert.equal(v.run.report_state, null);
  assert.equal(v.run.history_note, null);
  assert.equal(quiet.holdsRoutineDraft(a.user, v.jobId), false);
  const obs = db.prepare("SELECT decision,mode,detail FROM gate_observations WHERE user_id=? AND flag='routine_quiet'").all(a.user) as any[];
  assert.deepEqual(obs.map(o => [o.decision, o.mode]), [['quiet', 'log']]);
  assert.equal(JSON.parse(obs[0].detail).runId, v.run.id);
});

// ================= deliveries (deliverables/delivery.ts) =================
function fakeTransport() {
  const sends: string[] = [];
  return { sends, adapter: {
    prepare: async (_u: string, channel: any) => ({ channel, transport: 'fake', phone: '15550009999' }),
    send: async (input: any) => { sends.push(input.deliveryId); return `ext_${sends.length}`; },
  } };
}
async function deliveryFor(a: { user: string; bot: string }, run: any, createdAt: number, adapter: any) {
  const artifact = recordArtifact({ userId: a.user, botId: a.bot, jobId: run.job_id, filename: `report-${++n}.md`, content: `report ${n}` });
  db.prepare('UPDATE output_artifacts SET run_id=? WHERE id=?').run(run.id, artifact.id);
  const d = await requestDelivery({ userId: a.user, artifactId: artifact.id, channel: 'imessage' }, adapter);
  db.prepare('UPDATE artifact_deliveries SET created_at=? WHERE id=?').run(createdAt, d.id);
  return d.id;
}

test('on: a phone delivery requested during a quiet run is not sent; one requested later is', async () => {
  const a = account('on');
  const v = await routineRun(a, () => ({ output: [msg('NOTHING NEW')] }));
  assert.equal(v.run.report_state, 'quiet');
  const t = fakeTransport();
  const during = await deliveryFor(a, v.run, v.run.started_at, t.adapter);
  const held = await sendDelivery(a.user, during, t.adapter);
  assert.equal(held.status, 'failed');
  assert.equal(held.error, quiet.QUIET_DELIVERY_ERROR);
  assert.deepEqual(held.attempts, [], 'never claimed, never invoked');
  assert.deepEqual(t.sends, []);
  const later = await deliveryFor(a, v.run, v.run.finished_at + 60_000, t.adapter);
  assert.equal((await sendDelivery(a.user, later, t.adapter)).status, 'delivered');
  assert.deepEqual(t.sends, [later]);
});

test('off and log: the same delivery is sent as on main (log records would_hold)', async () => {
  for (const mode of ['off', 'log'] as const) {
    const a = account(mode);
    const v = await routineRun(a, () => ({ output: [msg('NOTHING NEW')] }));
    // A quiet row from an earlier on period: off and log still send.
    db.prepare("UPDATE routine_executions SET report_state='quiet' WHERE id=?").run(v.run.id);
    const t = fakeTransport();
    const id = await deliveryFor(a, v.run, v.run.started_at, t.adapter);
    assert.equal((await sendDelivery(a.user, id, t.adapter)).status, 'delivered', mode);
    assert.deepEqual(t.sends, [id]);
    const held = db.prepare("SELECT COUNT(*) n FROM gate_observations WHERE user_id=? AND flag='routine_quiet' AND decision='would_hold'").get(a.user) as any;
    assert.equal(held.n, mode === 'log' ? 1 : 0);
  }
});
