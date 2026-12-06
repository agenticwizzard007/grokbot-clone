// S4 limit scenario (PAR-51 web part): a Claude plan at its 5-hour limit. The chat shows the B5.1 notice with
// "Continue when it resets" and "Not now"; a message sent during the hold waits for the reset, so the composer shows
// the B5.5 paused notice with "Send anyway". Rows and waits are written the way the agent loop and routes write them.
// Web, iOS (LimitNoticeParityUITests.testLimitNoticeShowsResetAndContinue, S26) and the Mac smoke run it.
import type { Scenario } from './registry.mts';

export default {
  name: 'limit',
  platforms: ['web', 'ios', 'mac'],
  async seed(h) {
    const { userId } = await h.createUser({ id: 'parity-limit-owner', name: 'Alex Demo' });
    const bot = h.createBot(userId, { name: 'Scout', isPrimary: true, avatarShape: 'bird-solo', avatarColor: 'green' });
    h.activateBot(bot.id);
    const { setOverride } = await import('../../../server/src/lib/flags.js');
    setOverride(userId, 'plan_limit_hold', 'on');
    setOverride(userId, 'bot_waits', 'on');
    h.db.prepare('INSERT OR REPLACE INTO cli_preferences(user_id,provider) VALUES (?,?)').run(userId, 'claude');
    h.db.prepare('UPDATE bots SET model=? WHERE id=?').run('claude/default', bot.id);
    h.db.prepare('UPDATE users SET timezone=? WHERE id=?').run('UTC', userId);

    // The hold the failed turn recorded: the 5-hour window resets in two hours and ten minutes.
    const resetsAt = Math.ceil((h.now + 130 * 60_000) / 60_000) * 60_000;
    await import('../../../server/src/providers/plan-holds.js');
    h.db.prepare(`INSERT INTO plan_limit_holds(user_id,provider,account_ref,window,resets_at,reset_approx,observed_at,source,cleared_at,next_check_at)
      VALUES (?,?,?,?,?,0,?,?,NULL,?)`).run(userId, 'claude', 'default', 'five_hour', resetsAt, h.now, 'cli_error', resetsAt);

    const { noticeFor } = await import('../../../server/src/agent/limit-notice.js');
    const { planHoldFor } = await import('../../../server/src/providers/plan-holds.js');
    const { createWait } = await import('../../../server/src/agent/waits.js');
    const job = (id: string, text: string) => h.db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at,started_at,finished_at) VALUES (?,?,?,?,'completed',?,?,?)")
      .run(id, userId, bot.id, JSON.stringify({ type: 'user', text }), h.now, h.now, h.now);

    h.message(bot.id, 'user', 'Summarize the pricing pages.');
    job('job_parity_limit_first', 'Summarize the pricing pages.');
    const notice = noticeFor(userId, planHoldFor(userId, 'claude')!, { jobId: 'job_parity_limit_first', actions: true, time: h.now });
    h.appendRow(bot.id, 'notice', { type: 'notice', text: notice.text, tone: 'warn', terminal: true, limit: notice.limit, jobId: 'job_parity_limit_first' });

    // A second message sent during the hold: saved as one limit_reset wait, no model call.
    h.message(bot.id, 'user', 'Also check the FAQ page.');
    job('job_parity_limit_held', 'Also check the FAQ page.');
    createWait({ userId, botId: bot.id, kind: 'limit_reset', spec: { provider: 'claude', held: true }, originJobId: 'job_parity_limit_held', reason: 'Carry on when the plan limit resets.', now: h.now });

    return {
      fragment: h.chatFragment(bot.id),
      expect: ['Your Claude plan has reached its 5-hour usage limit.', 'Continue when it resets', 'Not now', 'Claude is paused until', 'Your message will be sent then.', 'Send anyway'],
    };
  },
} satisfies Scenario;
