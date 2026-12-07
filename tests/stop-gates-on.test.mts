// S14: stop gates on (MPR-11.3 to 11.5, B9.1, B9.2). A scripted fake model per kind drives the real agent loop:
// a kind that is on sends one hidden note and the same turn continues; the person sees only the final reply.
// Cap of 2 notes per turn, a second trip of the same gate is accepted, and the follow_up gate counts wait_until,
// create_routine and routine_run_again as scheduling calls. No network.
// Run: npm run test:stop-gates-on
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakeModel, msg, call, type Handler } from './parity/fixtures/fake-model.mts';

const model = await startFakeModel();
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'stop-gates-on-'));
for (const key of Object.keys(process.env)) if (key.startsWith('SWARM_FLAG_')) delete process.env[key];
// Individual gate cases below opt in from an explicit off parent.
process.env.SWARM_FLAG_STOP_GATES = 'off';
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1',
  DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'), SESSION_SECRET: 'stop-gates-on-fixture',
  COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '', DIRECT_API_KEY: 'fixture', OPENROUTER_API_KEY: '',
  LLM_PROVIDER: 'direct', DIRECT_BASE_URL: model.url, DIRECT_MODEL: 'fixture-default', INKBOX_TUNNEL: '0' });
const { db } = await import('../server/src/db.js');
await import('../server/src/db-config.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
const { effectOf } = await import('../server/src/agent/effects.js');
const { evaluateStopGates, stopGatesAtAccept, newStopGateTurn, stopGateModes, STOP_GATE_NOTES, MAX_STOP_GATE_NOTES, SCHEDULING_TOOLS, GATE_KINDS } =
  await import('../server/src/agent/stop-gates.js');
type GateKind = import('../server/src/agent/stop-gates.js').GateKind;
type TurnDispatch = import('../server/src/agent/stop-gates.js').TurnDispatch;
const { setOverride, flagMode } = await import('../server/src/lib/flags.js');
const { createBot } = await import('../server/src/bots.js');
const { listRows } = await import('../server/src/store.js');
const { enqueue, settleAgentJobs } = await import('../server/src/agent/loop.js');
const { hub } = await import('../server/src/lib/hub.js');

after(async () => { await settleAgentJobs(); await model.close(); db.close(); fs.rmSync(temp, { recursive: true, force: true }); });

const userId = 'user_stop_gates_on';
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, 'stop-gates-on@example.test', 'Stop gates on', Date.now());
function bot() {
  const b = createBot(userId, { name: 'Gate bot' });
  db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(Date.now(), b.id);
  return b.id;
}
const NOTE_TEXTS = new Set(Object.values(STOP_GATE_NOTES));
/** Text of a model input item. */
const itemText = (item: any) => typeof item?.content === 'string' ? item.content : Array.isArray(item?.content) ? item.content.map((p: any) => p.text ?? '').join('') : '';
/** Every hidden note this request carries, in order. */
const notesIn = (body: any): string[] => (body.input ?? []).filter((i: any) => i.role === 'user' && NOTE_TEXTS.has(itemText(i))).map(itemText);
/** The note this request answers: the latest user item, when it is a note. */
const answering = (body: any): string | undefined => {
  const last = [...(body.input ?? [])].reverse().find((i: any) => i.role === 'user');
  return last && NOTE_TEXTS.has(itemText(last)) ? itemText(last) : undefined;
};
/** True when the request already carries this call's output (the model answers after its tool ran). */
const ranTool = (body: any, name: string) => (body.input ?? []).some((i: any) => i.type === 'function_call' && i.name === name);

async function turn(id: string, text: string, handler: Handler) {
  model.use(handler);
  enqueue(id, { type: 'user', text });
  await settleAgentJobs();
  const rows = listRows(id, { limit: 500 });
  const replies = rows.filter(r => r.body.type === 'message' && (r.body as any).role === 'assistant');
  const shown = replies.filter(r => r.body.audience !== 'internal' && r.audience !== 'internal').map(r => (r.body as any).text as string);
  const hidden = replies.filter(r => r.body.audience === 'internal').map(r => (r.body as any).text as string);
  return { shown, hidden, tools: rows.filter(r => r.body.type === 'tool-call').map(r => r.body as any), requests: [...model.requests] };
}
const observations = (botId: string) => (db.prepare('SELECT * FROM gate_observations WHERE bot_id=? ORDER BY created_at, rowid').all(botId) as any[])
  .map(r => ({ ...r, detail: r.detail ? JSON.parse(r.detail) : null }));
const OVERRIDES = ['stop_gates', 'bot_waits', ...GATE_KINDS.map(k => `stop_gates_${k}`)];
const clearOverrides = () => { for (const flag of OVERRIDES) setOverride(userId, flag as any, null); };
function withModes(modes: Record<string, 'off' | 'log' | 'on'>, fn: () => Promise<void>) {
  clearOverrides();
  for (const [flag, mode] of Object.entries(modes)) setOverride(userId, flag as any, mode);
  return fn().finally(clearOverrides);
}

// ---------- B9.2 exact copy ----------

test('B9.2 hidden notes are the exact copy per kind', () => {
  assert.deepEqual(STOP_GATE_NOTES, {
    follow_up: "[Swarm: your reply promises to do something later (remind, check back, follow up), but nothing in this turn set that up, so it would never happen. Set it up now with a wait or a routine, then confirm in one short line. If you can't, say so plainly.]",
    unbacked_claim: '[Swarm: your reply says something was done or sent, but no tool in this turn did it. Do it now with your tools, or correct the reply to say what is not done yet.]',
    announced_action: '[Swarm: your reply says you will check or do something now, but the turn ended without doing it. Do it now, then answer.]',
    open_checklist: '[Swarm: your checklist still has open items and nobody asked you to stop. Do them now, then give a short final update without repeating your earlier reply.]',
  });
  assert.equal(MAX_STOP_GATE_NOTES, 2);
  for (const note of Object.values(STOP_GATE_NOTES)) assert.ok(!/[–—]/.test(note), 'no en or em dashes');
});

// ---------- Explicit diagnostic modes and per-kind precedence ----------

test('explicit off stays off; one kind can go on by override while the parent stays log', () => {
  clearOverrides();
  setOverride(userId, 'stop_gates', 'off');
  for (const kind of GATE_KINDS) assert.notEqual(flagMode(`stop_gates_${kind}`, userId), 'on');
  setOverride(userId, 'stop_gates', 'log');
  setOverride(userId, 'stop_gates_follow_up', 'on');
  try {
    assert.deepEqual(Object.fromEntries(stopGateModes(userId)), { follow_up: 'on', unbacked_claim: 'log', announced_action: 'log', open_checklist: 'log' });
    setOverride(userId, 'stop_gates', 'on');
    setOverride(userId, 'stop_gates_follow_up', null);
    setOverride(userId, 'stop_gates_open_checklist', 'off');
    process.env.SWARM_FLAG_STOP_GATES_UNBACKED_CLAIM = 'log';
    assert.deepEqual(Object.fromEntries(stopGateModes(userId)), { follow_up: 'on', unbacked_claim: 'log', announced_action: 'on' });
  } finally { delete process.env.SWARM_FLAG_STOP_GATES_UNBACKED_CLAIM; clearOverrides(); }
});

// ---------- MPR-11.5: scheduling calls ----------

let n = 0;
const d = (tool: string, state: TurnDispatch['state'] = 'completed'): TurnDispatch => ({ id: `call_${++n}`, tool, state, effect: effectOf(tool, {}) });

test('MPR-11.5 the follow_up gate treats wait_until, create_routine and routine_run_again as scheduling calls', () => {
  for (const tool of ['wait_until', 'create_routine', 'routine_run_again']) assert.ok(SCHEDULING_TOOLS.has(tool), tool);
  const reply = "I'll remind you at 5 to call the bank.";
  const [none] = evaluateStopGates({ replyText: reply, dispatches: [] }, ['follow_up']);
  assert.deepEqual([none.decision, none.reason], ['fire', 'no_scheduling_call']);
  for (const tool of ['wait_until', 'create_routine', 'routine_run_again']) {
    const dispatch = d(tool);
    const [r] = evaluateStopGates({ replyText: reply, dispatches: [dispatch] }, ['follow_up']);
    assert.deepEqual([r.decision, r.reason, r.evidence], ['pass', 'scheduled', [dispatch.id]], tool);
    const [uncertain] = evaluateStopGates({ replyText: reply, dispatches: [d(tool, 'uncertain')] }, ['follow_up']);
    assert.equal(uncertain.decision, 'fire', `${tool} uncertain never backs a promise`);
  }
});

// ---------- off and log ----------

test('off equals main: one model call, the reply shown, no observation', async () => {
  clearOverrides();
  setOverride(userId, 'stop_gates', 'off');
  const id = bot();
  const reply = "I sent the weekly report to Bob.";
  const v = await turn(id, 'Email Bob the weekly report.', () => ({ output: [msg(reply)] }));
  assert.equal(v.requests.length, 1);
  assert.deepEqual(v.shown, [reply]);
  assert.deepEqual(v.hidden, []);
  assert.deepEqual(observations(id), []);
});

test('B9.3 Given `log` mode, then the reply is accepted unchanged and one observation row is written.', async () => {
  await withModes({ stop_gates: 'log' }, async () => {
    const id = bot();
    const reply = "I'll remind you at 5 to call the bank.";
    const v = await turn(id, 'Remind me at 5 to call the bank.', () => ({ output: [msg(reply)] }));
    assert.equal(v.requests.length, 1);
    assert.deepEqual(v.shown, [reply]);
    const rows = observations(id);
    assert.deepEqual(rows.map(r => r.kind).sort(), [...GATE_KINDS].sort(), 'one row per kind');
    const follow = rows.find(r => r.kind === 'follow_up');
    assert.deepEqual([follow.mode, follow.decision, follow.detail.action], ['log', 'fire', undefined]);
    assert.ok(v.requests.every(b => notesIn(b).length === 0), 'no note in log mode');
  });
});

// ---------- B9.1: one scripted fake model per kind ----------

type Script = { kind: GateKind; ask: string; tripped: string; fix: Handler; final: string; check?: (id: string, v: Awaited<ReturnType<typeof turn>>) => void };
const SCRIPTS: Script[] = [
  {
    kind: 'follow_up', ask: 'Remind me at 5 to call the bank.', tripped: "Sure, I'll remind you at 5 to call the bank.",
    fix: b => ranTool(b, 'wait_until') ? { output: [msg('Set: I will remind you at 5 to call the bank.')] }
      : { output: [call('wait_until', { kind: 'time', in_minutes: 120, reason: 'Remind them to call the bank' }, 'call_on_wait')] },
    final: 'Set: I will remind you at 5 to call the bank.',
    check: (id, v) => {
      assert.equal(v.tools.find(t => t.callId === 'call_on_wait')?.status, 'done');
      const waits = (db.prepare("SELECT COUNT(*) n FROM bot_waits WHERE bot_id=? AND follow_up=1 AND status!='cancelled'").get(id) as any).n;
      assert.equal(waits, 1, '"I\'ll remind you at 5" leads to one wait_until follow-up');
    },
  },
  {
    kind: 'unbacked_claim', ask: 'Email Bob the weekly report.', tripped: 'I sent the weekly report to Bob.',
    fix: () => ({ output: [msg('The weekly report is not sent yet: there is no email connection in this chat.')] }),
    final: 'The weekly report is not sent yet: there is no email connection in this chat.',
  },
  {
    kind: 'announced_action', ask: 'Do I have any routines?', tripped: 'Let me check your routines.',
    fix: b => ranTool(b, 'list_routines') ? { output: [msg('You have no routines yet.')] } : { output: [call('list_routines', {}, 'call_on_list')] },
    final: 'You have no routines yet.',
    check: (_id, v) => assert.equal(v.tools.find(t => t.callId === 'call_on_list')?.status, 'done'),
  },
  {
    kind: 'open_checklist', ask: 'Plan the launch post.', tripped: 'Plan:\n- [x] Read the brief\n- [ ] Draft the outline\n- [ ] Write the intro',
    fix: () => ({ output: [msg('Done:\n- [x] Read the brief\n- [x] Draft the outline\n- [x] Write the intro')] }),
    final: 'Done:\n- [x] Read the brief\n- [x] Draft the outline\n- [x] Write the intro',
  },
];

for (const s of SCRIPTS) {
  test(`B9.1 ${s.kind} on (parent log): one hidden note, the same turn continues, the person sees only the final reply`, async () => {
    await withModes({ stop_gates: 'log', [`stop_gates_${s.kind}`]: 'on', ...(s.kind === 'follow_up' ? { bot_waits: 'on' } : {}) }, async () => {
      const id = bot();
      const v = await turn(id, s.ask, (b, i) => answering(b) ? s.fix(b, i) : { output: [msg(s.tripped)] });
      assert.deepEqual(v.shown, [s.final], 'only the final reply is shown');
      assert.deepEqual(v.hidden, [s.tripped], 'the tripped reply is kept, hidden');
      const notes = v.requests.map(notesIn).at(-1)!;
      assert.deepEqual(notes, [STOP_GATE_NOTES[s.kind]], 'exactly one note, with the exact copy');
      assert.equal(v.requests.filter(b => answering(b) === STOP_GATE_NOTES[s.kind]).length >= 1, true);
      // one job: the note continued the same turn
      assert.equal((db.prepare('SELECT COUNT(*) n FROM agent_jobs WHERE bot_id=?').get(id) as any).n, 1);
      const rows = observations(id).filter(r => r.kind === s.kind);
      assert.deepEqual(rows.map(r => [r.mode, r.decision, r.detail.action ?? null]), [['on', 'fire', 'note'], ['on', 'pass', null]]);
      s.check?.(id, v);
    });
  });
}

// ---------- cap and repeat ----------

test('B9.1 at most 2 notes per turn: the third tripped reply is accepted as is', async () => {
  await withModes({ stop_gates: 'on' }, async () => {
    const id = bot();
    const replies = ["I'll remind you tomorrow at 9am to call the dentist.", 'Sent! Bob should have it in his inbox now.', 'Let me check your calendar for conflicts next week.'];
    const v = await turn(id, 'Help me with my day.', b => ({ output: [msg(replies[Math.min(notesIn(b).length, 2)])] }));
    assert.equal(v.requests.length, 3);
    assert.deepEqual(v.requests.map(b => notesIn(b).length), [0, 1, 2]);
    assert.deepEqual(v.requests.at(-1) && notesIn(v.requests.at(-1)), [STOP_GATE_NOTES.follow_up, STOP_GATE_NOTES.unbacked_claim]);
    assert.deepEqual(v.shown, [replies[2]]);
    assert.deepEqual(v.hidden, replies.slice(0, 2));
    const fired = observations(id).filter(r => r.decision === 'fire').map(r => [r.kind, r.detail.action]);
    assert.deepEqual(fired, [['follow_up', 'note'], ['unbacked_claim', 'note'], ['announced_action', 'accepted_cap']]);
  });
});

test('B9.1 a second trip of the same gate accepts the reply as is', async () => {
  await withModes({ stop_gates_follow_up: 'on' }, async () => {
    const id = bot();
    const reply = "I'll remind you tomorrow at 9am to call the dentist.";
    const v = await turn(id, 'Remind me tomorrow at 9 to call the dentist.', () => ({ output: [msg(reply)] }));
    assert.equal(v.requests.length, 2, 'one note, then the repeat is accepted');
    assert.deepEqual(notesIn(v.requests[1]), [STOP_GATE_NOTES.follow_up]);
    assert.deepEqual(v.shown, [reply]);
    assert.deepEqual(v.hidden, [reply]);
    assert.deepEqual(observations(id).map(r => [r.kind, r.mode, r.decision, r.detail.action]), [['follow_up', 'on', 'fire', 'note'], ['follow_up', 'on', 'fire', 'accepted_repeat']]);
  });
});

test('parent on with a per kind log override: that kind only records, the reply is unchanged', async () => {
  await withModes({ stop_gates: 'on', stop_gates_unbacked_claim: 'log' }, async () => {
    const id = bot();
    const reply = 'I sent the weekly report to Bob.';
    const v = await turn(id, 'Email Bob the weekly report.', () => ({ output: [msg(reply)] }));
    assert.equal(v.requests.length, 1);
    assert.deepEqual(v.shown, [reply]);
    const claim = observations(id).find(r => r.kind === 'unbacked_claim');
    assert.deepEqual([claim.mode, claim.decision, claim.detail.action], ['log', 'fire', undefined]);
  });
});

test('a claim after a failed tool call is caught: the note is sent and the final reply is true', async () => {
  await withModes({ stop_gates_unbacked_claim: 'on' }, async () => {
    const id = bot();
    const v = await turn(id, 'Save a note called bad.txt saying hi.', (b, i) => i === 0
      ? { output: [call('save_file', { path: 'bad.txt', content: 'hi' }, 'call_on_bad')] }
      : answering(b) ? { output: [msg('The note is not saved yet: the save was refused.')] } : { output: [msg('Saved your note as bad.txt.')] });
    assert.equal(v.tools.find(t => t.callId === 'call_on_bad')?.status, 'denied');
    assert.deepEqual(notesIn(v.requests.at(-1)), [STOP_GATE_NOTES.unbacked_claim]);
    assert.deepEqual(v.shown, ['The note is not saved yet: the save was refused.']);
    assert.deepEqual(v.hidden, ['Saved your note as bad.txt.']);
    const first = observations(id)[0];
    assert.deepEqual([first.decision, first.detail.reason, first.detail.evidence, first.detail.action], ['fire', 'matching_dispatch_not_completed', ['call_on_bad'], 'note']);
  });
});

test('a backed reply sends no note in on mode (false alarm control)', async () => {
  await withModes({ stop_gates: 'on' }, async () => {
    const id = bot();
    const v = await turn(id, 'Save a note called on.txt saying hi.', (_b, i) => i === 0
      ? { output: [call('save_file', { filename: 'on.txt', content: 'hi' }, 'call_on_save')] } : { output: [msg('Saved your note as on.txt.')] });
    assert.equal(v.requests.length, 2);
    assert.deepEqual(v.shown, ['Saved your note as on.txt.']);
    assert.ok(observations(id).every(r => r.decision === 'pass'));
  });
});

test('chat-5: completed text answers and a packing list need no tool dispatch or hidden retry', async () => {
  await withModes({ stop_gates: 'on' }, async () => {
    for (const [ask, reply] of [
      ['Make this shorter.', 'Done. Here is the shorter version: Please review this draft.'],
      ['Write a three-line poem.', 'I created a three-line poem:\nRoses are red.\nViolets are blue.\nThis poem is for you.'],
      ['Summarize the answer.', 'Let me summarize. The answer is four.'],
      ['Give me a packing list.', 'Packing list:\n- [ ] Passport\n- [ ] Toothbrush'],
    ]) {
      const id = bot();
      const v = await turn(id, ask, () => ({ output: [msg(reply)] }));
      assert.equal(v.requests.length, 1, reply);
      assert.deepEqual(v.shown, [reply]);
      assert.deepEqual(v.hidden, []);
      assert.ok(observations(id).every(r => r.decision === 'pass'));
    }
  });
});

test('chat-5: inline text never backs sending, saving, scheduling or creating an external document', () => {
  for (const reply of [
    'Done. Here is the draft: Hello. I sent it to Bob.',
    'I saved the poem: Roses are red.',
    'I created a draft in Gmail: Hello Bob.',
    'Here is the summary: Four. I scheduled a reminder for tomorrow.',
    'I created a poem: Roses are red. I saved it to Drive.',
    'Done.',
  ]) assert.equal(evaluateStopGates({ replyText: reply, dispatches: [] }, ['unbacked_claim'])[0].decision, 'fire', reply);
  assert.equal(evaluateStopGates({ replyText: 'The answer is four. Let me check the source.', dispatches: [] }, ['announced_action'])[0].decision, 'fire');
  assert.equal(evaluateStopGates({ replyText: 'Remaining work:\n- [ ] Send the summary', dispatches: [] }, ['open_checklist'])[0].decision, 'fire');
});

test('chat-5 verifier: promise-only replies and stored draft claims continue before publication', async () => {
  await withModes({ stop_gates: 'on' }, async () => {
    for (const [reply, kind] of [
      ['Let me check your calendar now. This will only take a minute.', 'announced_action'],
      ["I've updated the draft: Hello Bob, please review the numbers.", 'unbacked_claim'],
    ]) {
      const id = bot();
      const corrected = 'Here is the draft for you to review: Hello Bob.';
      const v = await turn(id, 'Help with my draft and calendar.', (_body, i) => ({ output: [msg(i ? corrected : reply)] }));
      assert.equal(v.requests.length, 2, reply);
      assert.deepEqual(v.shown, [corrected]);
      assert.deepEqual(v.hidden, [reply]);
      assert.ok(observations(id).some(r => r.kind === kind && r.decision === 'fire'), reply);
    }
  });
});

test('chat-6: rejected final rows are internal from their first publication, including during setup', async () => {
  await withModes({ stop_gates: 'on' }, async () => {
    for (const configuring of [false, true]) {
      const id = configuring ? createBot(userId, { name: 'New gate bot' }).id : bot();
      const published: any[] = [];
      const unsubscribe = hub.subscribe(userId, event => {
        if ('botId' in event && event.botId === id && event.type === 'rows') published.push(...structuredClone(event.rows));
      });
      try {
        const v = await turn(id, 'Save the notes.', (_body, i) => ({ output: [msg(i ? 'The notes are not saved.' : 'I saved the notes.')] }));
        const messages = published.filter(row => row.body.type === 'message' && row.body.role === 'assistant');
        assert.ok(messages.length > 0);
        assert.deepEqual(messages.filter(row => row.body.audience !== 'internal' && row.audience !== 'internal').map(row => row.body.text), ['The notes are not saved.']);
        assert.ok(messages.filter(row => row.body.text === 'I saved the notes.').every(row => row.body.audience === 'internal'));
        assert.deepEqual(v.hidden, ['I saved the notes.']);
        assert.equal(v.requests.length, 2);
        assert.equal((db.prepare('SELECT unread FROM bots WHERE id=?').get(id) as any).unread, 1);
      } finally { unsubscribe(); }
    }
  });
});

test('chat-6: setup stream cuts retain main behavior with gates off and retry unpublished text with gates on', async () => {
  setOverride(userId, 'turn_retry', 'on');
  try {
    for (const mode of ['off', 'on'] as const) {
      await withModes({ stop_gates: mode }, async () => {
        const id = createBot(userId, { name: 'Setup stream gate bot' }).id;
        const v = await turn(id, 'Write one sentence about tea.', (_body, i) => i === 0
          ? { breakAfterText: 'Tea is ' } : { output: [msg('Tea is warm.')] });
        assert.deepEqual(v.shown, [mode === 'off' ? 'Tea is ' : 'Tea is warm.']);
        assert.equal(v.requests.length, mode === 'off' ? 1 : 2);
        assert.deepEqual(v.tools, [], 'only model text is retried');
      });
    }
  } finally { setOverride(userId, 'turn_retry', null); }
});

test('the on path hook never throws and accepts on error', () => {
  setOverride(userId, 'stop_gates', 'on');
  try {
    assert.equal(stopGatesAtAccept({ userId, botId: 'bot_missing', jobId: 'job_x', replyText: 'I sent it.', toolRows: [1], turn: newStopGateTurn() }), STOP_GATE_NOTES.unbacked_claim);
    assert.equal(stopGatesAtAccept({ userId, botId: 'bot_missing', jobId: 'job_x', replyText: 'I sent it.', toolRows: [], turn: null as any }), null);
    const capped = { notes: 2, noted: ['follow_up', 'announced_action'] as GateKind[], hiddenThrough: 0 };
    assert.equal(stopGatesAtAccept({ userId, botId: 'bot_missing', jobId: 'job_x', replyText: 'I sent it.', toolRows: [], turn: capped }), null);
  } finally { clearOverrides(); }
});
