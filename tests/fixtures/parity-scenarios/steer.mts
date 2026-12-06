// S18 steer composer (MPR-13.5, PAR-52, B12.2): a chat where one message steered a running turn and
// another reached it too late, flags turn_steer and enter_steers on for the demo account. The person's
// bubbles read "Steered" and "Sent as a new message"; the composer offers Steer and Queue while a turn
// runs (Enter steers and Cmd+Enter queues on a hardware keyboard, the Queue button on touch).
// tests/composer-steer-ui.mjs drives the keys and buttons (touch at 390 included); this scenario covers the
// web check and the Mac smoke. On iOS, steer-touch.mts extends it with a running turn (testSteerAndQueueOnTouch, S26).
import type { Scenario } from './registry.mts';

export const STEERED = 'Also compare the free tiers.';
export const CONVERTED = 'And list which ones offer SSO.';

export default {
  name: 'steer',
  platforms: ['web', 'mac'],
  async seed(h) {
    await import('../../../server/src/agent/steer.js');
    const { setOverride } = await import('../../../server/src/lib/flags.js');
    const { userId } = await h.createUser({ id: 'parity-steer-owner', name: 'Alex Demo' });
    setOverride(userId, 'turn_steer', 'on');
    setOverride(userId, 'enter_steers', 'on');
    const bot = h.createBot(userId, { name: 'Research', isPrimary: true, avatarShape: 'bird-solo', avatarColor: 'green' });
    h.activateBot(bot.id);
    const job = 'job_parity_steer';
    const steer = (id: string, text: string, status: 'applied' | 'converted', at: number) => {
      h.db.prepare('INSERT INTO turn_steers(id,user_id,bot_id,job_id,text,status,created_at,decided_at,applied_after) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(id, userId, bot.id, job, text, status, at, at + 1000, status === 'applied' ? 'call_parity_search' : null);
      h.appendRow(bot.id, 'message', { type: 'message', role: 'user', text, steerId: id });
    };
    h.message(bot.id, 'user', 'Find three pricing pages for project tools.');
    steer('stz_parity_steered', STEERED, 'applied', h.now - 120_000);
    h.message(bot.id, 'assistant', 'Here are three pricing pages, with their free tiers compared.');
    steer('stz_parity_converted', CONVERTED, 'converted', h.now - 60_000);
    h.message(bot.id, 'assistant', 'Two of the three offer SSO on their business plans.');
    return { fragment: h.chatFragment(bot.id), expect: ['Research', STEERED, 'Steered', 'Sent as a new message'] };
  },
} satisfies Scenario;
