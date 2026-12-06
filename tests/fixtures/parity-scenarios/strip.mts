// S7 run outcome strip (PAR-54, B2.1 to B2.3): a routine with a week of history and a run in
// progress, flag routine_strip on for the demo account. The Routines tab shows 7 dots (the oldest
// of 8 outcomes drops off), "3 of 7 ran this week" and "Next: <day> <time>". Opening History shows
// the running row "Running for <n> min, last step <age> ago: Reading Gmail: unread from this week"
// and the undelivered run "Failed: couldn't deliver the report". tests/run-strip-ui.mjs drives it.
// Web and the Mac smoke run it. The iOS ParityUITestCase (testRunStripAndRunView) needs the Xcode project
// regenerated on a Mac (ios-ci.yml checks it), so 'ios' is added together with that test.
import type { Scenario } from './registry.mts';

export const STEP_LABEL = 'Reading Gmail: unread from this week';

export default {
  name: 'strip',
  platforms: ['web', 'mac'],
  async seed(h) {
    await import('../../../server/src/deliverables/index.js');
    await import('../../../server/src/routines.js');
    const { setOverride } = await import('../../../server/src/lib/flags.js');
    const { listRoutines } = await import('../../../server/src/store.js');
    const { nextLabel } = await import('../../../server/src/routines/strip.js');
    const { processBirth } = await import('../../../server/src/deliverables/ownership.js');
    const { userId } = await h.createUser({ id: 'parity-strip-owner', name: 'Alex Demo' });
    setOverride(userId, 'routine_strip', 'on');
    const bot = h.createBot(userId, { name: 'Reports', isPrimary: true, avatarShape: 'bird-solo', avatarColor: 'green' });
    h.activateBot(bot.id);
    h.message(bot.id, 'user', 'Send me a morning brief every day.');
    h.message(bot.id, 'assistant', 'Done. Morning brief runs every day.');

    const H = 3600_000, D = 24 * H, now = h.now;
    // Three hours from now, on the hour (UTC), so "Next:" never crosses a boundary while the check runs.
    const hour = new Date(now + 3 * H).getUTCHours();
    const routine = 'rt_parity_strip';
    h.db.prepare("INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES(?,?,?,?,?,'UTC',1,?)")
      .run(routine, bot.id, 'Morning brief', 'Summarize what changed overnight.', `0 ${hour} * * *`, now - 10 * D);

    let n = 0;
    const run = (at: number, p: { status?: string; kind?: string; error?: string; reportState?: string; note?: string; job?: boolean } = {}) => {
      const id = `routine_run_parity_${++n}`;
      const finished = p.status === 'running' ? null : at + 2 * 60_000;
      const birth = processBirth(1) ?? 'parity-seed';
      h.db.prepare(`INSERT INTO routine_executions(id,user_id,bot_id,routine_id,routine_name,fire_key,kind,status,error,created_at,started_at,finished_at,report_state,history_note,definition_rev,owner_pid,owner_birth)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)`).run(id, userId, bot.id, routine, 'Morning brief', `parity:${n}`, p.kind ?? 'schedule', p.status ?? 'completed', p.error ?? null,
        at, p.kind === 'missed' ? null : at, finished, p.reportState ?? null, p.note ?? null,
        // A running row owned by pid 1 (always alive) survives the server's start-up recovery.
        p.status === 'running' ? 1 : null, p.status === 'running' ? birth : null);
      if (p.job) {
        const job = `job_parity_${n}`;
        h.db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at) VALUES(?,?,?,?,'completed',?)")
          .run(job, userId, bot.id, JSON.stringify({ type: 'routine', routineId: routine, routineRunId: id, name: 'Morning brief', prompt: 'Summarize what changed overnight.' }), at);
        h.db.prepare('INSERT INTO routine_execution_jobs(job_id,run_id) VALUES(?,?)').run(job, id);
        h.db.prepare('UPDATE routine_executions SET job_id=? WHERE id=?').run(job, id);
        return { id, job };
      }
      return { id, job: '' };
    };
    const report = (runId: string, status: 'delivered' | 'failed', at: number) => {
      const artifact = `artifact_parity_${runId}`;
      h.db.prepare("INSERT INTO output_artifacts(id,user_id,bot_id,run_id,job_id,filename,mime_type,size,sha256,source_key,created_at) VALUES(?,?,?,?,NULL,'morning-brief.md','text/markdown',8,'0',?,?)")
        .run(artifact, userId, bot.id, runId, `parity:${runId}`, at);
      h.db.prepare("INSERT INTO artifact_deliveries(id,user_id,artifact_id,channel,target_json,status,error,created_at,updated_at) VALUES(?,?,?,'imessage','{}',?,?,?,?)")
        .run(`delivery_parity_${runId}`, userId, artifact, status, status === 'failed' ? 'Delivery was not sent. Check the saved file and channel connection, then retry.' : null, at, at);
    };

    run(now - 9 * D);                                                        // drops off the strip
    run(now - 6 * D);                                                        // Ran
    run(now - 5 * D, { reportState: 'quiet' });                              // Quiet: nothing new
    report(run(now - 4 * D).id, 'failed', now - 4 * D);                      // Failed: couldn't deliver the report
    run(now - 3 * D, { kind: 'missed', status: 'cancelled', reportState: 'missed', note: 'Missed the 7:00 AM run while Swarm was offline.' });
    run(now - 2 * D, { status: 'failed', error: 'Gmail returned 503. The run stopped.' }); // Failed: gmail returned 503
    h.db.prepare("INSERT INTO routine_occurrences(user_id,routine_id,occurrence_key,scheduled_at,definition_rev,status,reason,created_at,decided_at) VALUES(?,?,?,?,1,'skipped',?,?,?)")
      .run(userId, routine, new Date(now - D).toISOString(), now - D, 'its previous run is still going', now - D, now - D); // Skipped: ...
    report(run(now - 3 * H).id, 'delivered', now - 3 * H);                   // Ran
    const running = run(now - 4 * 60_000, { status: 'running', job: true });
    const gen = (h.db.prepare('SELECT generation FROM bots WHERE id=?').get(bot.id) as { generation: number }).generation;
    const stepAt = now - 50_000;
    const event = { key: `${bot.id}:${gen}:900`, botId: bot.id, generation: gen, seq: 900, callId: 'call_parity_strip', runId: running.job, audience: 'user',
      tool: 'SWARM_APPS_EXECUTE', app: 'Gmail', appSlug: 'gmail', source: 'composio', action: 'List messages', args: 'unread, this week', argsDetail: null,
      stepText: STEP_LABEL, status: 'done', startedAt: stepAt - 8000, completedAt: stepAt, durationMs: 8000, summary: null, result: null, resultTruncated: false,
      createdAt: stepAt - 8000, updatedAt: stepAt };
    const id = Number(h.db.prepare('INSERT INTO activity_events(user_id,bot_id,generation,seq,data,created_at) VALUES(?,?,?,?,?,?)')
      .run(userId, bot.id, gen, 900, '{}', stepAt - 8000).lastInsertRowid);
    h.db.prepare('UPDATE activity_events SET data=? WHERE id=?').run(JSON.stringify({ ...event, id }), id);

    const next = listRoutines(bot.id).find(r => r.id === routine)!;
    const label = nextLabel(next.nextRunAt, 'UTC', now)!;
    return { fragment: `bot/${h.botSlug(h.getBotRow(bot.id)!)}/settings/routines`, expect: ['Morning brief', '3 of 7 ran this week', label] };
  },
} satisfies Scenario;
