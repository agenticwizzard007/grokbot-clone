// Follow-ups (S12, PAR-17, PAR-53, B8.3 to B8.7): Bot settings list "Follow-ups" with a waiting page follow-up
// (Cancel) and a fired time follow-up, plus the follow-up event rows in chat. Flag bot_waits is on for this account.
// Web, iOS (FollowUpsParityUITests.testFollowUpsListAndCancel, S26) and the Mac smoke run it.
import type { Scenario } from './registry.mts';

export default {
  name: 'waits',
  platforms: ['web', 'ios', 'mac'],
  async seed(h) {
    const { userId } = await h.createUser({ id: 'parity-waits-owner', name: 'Alex Demo' });
    h.db.prepare("INSERT INTO feature_overrides(user_id,flag,mode,updated_at) VALUES (?,'bot_waits','on',?)").run(userId, h.now);
    h.db.prepare("UPDATE users SET timezone='UTC' WHERE id=?").run(userId);
    const bot = h.createBot(userId, { name: 'Scout', isPrimary: true, avatarShape: 'bird-solo', avatarColor: 'green' });
    h.activateBot(bot.id);
    const { createFollowUp } = await import('../../../server/src/agent/follow-ups.ts');
    h.message(bot.id, 'user', 'Tell me when the blue kettle is back in stock.');
    const page = createFollowUp({ userId, botId: bot.id, kind: 'url_contains', spec: { url: 'https://shop.example/kettle', text: 'In stock' },
      reason: 'Tell them the blue kettle is back in stock', prompted: true });
    // No page check during the demo: the next check is after the follow-up ends.
    h.db.prepare('UPDATE bot_waits SET next_check_at=expires_at WHERE id=?').run(page.wait.id);
    h.message(bot.id, 'assistant', 'I will keep an eye on the kettle page.');
    h.message(bot.id, 'user', 'Remind me in 2 minutes to stretch.');
    const at = h.now + 2 * 60_000;
    const time = createFollowUp({ userId, botId: bot.id, kind: 'time', spec: { at }, reason: 'Remind them to stretch', prompted: true });
    // Fired the way scanWaits fires it: status, decided_at, then the B8.4 row and the Bot's turn.
    h.db.prepare("UPDATE bot_waits SET status='fired',decided_at=? WHERE id=?").run(at, time.wait.id);
    const { followUpFiredText } = await import('../../../server/src/agent/follow-ups.ts');
    h.appendRow(bot.id, 'event', { type: 'event', event: 'follow-up', text: followUpFiredText(time.wait, 'UTC', at), ref: time.wait.id });
    h.message(bot.id, 'assistant', 'Time to stretch: stand up and reach for the ceiling for a few breaths.');
    return {
      fragment: `bot/${h.botSlug(h.getBotRow(bot.id)!)}/settings/routines`,
      expect: ['Follow-ups', 'When shop.example shows "In stock"', 'Cancel', 'Tell them the blue kettle is back in stock'],
    };
  },
} satisfies Scenario;
