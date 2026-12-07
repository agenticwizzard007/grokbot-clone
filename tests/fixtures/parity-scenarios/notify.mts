// Notify scenario (S24, PAR-57, PAR-64, PAR-65): one question card waiting on the user, so
// GET /api/needs-you lists one item, and the native_notifications flag on for this account only
// (a feature_overrides row), so the iOS and Mac apps post a local notification for it.
//
// The app opens on another bot's chat ("Helper Bot"), so tapping the notification has somewhere
// to go: Notify Bot's chat at the question card.
//   iOS:  apple/SwarmUITests/NotifyParityUITests.swift (prompt, banner, tap through to the card;
//         and the settings line with notifications off). Its texts are passed explicitly.
//   Mac:  the shared parity smoke. The Debug notify smoke (apple/Swarm/NotificationsDebug.swift)
//         closes the window, posts and clears the notification, then adds "Notification posted and
//         cleared" to the page; the shared check expects that text, so it fails when the smoke does.
// Not on the web: the web app shows the Tasks badge, not notifications.
import type { Scenario } from './registry.mts';

export const NOTIFY_QUESTION = 'Which venue should I book for the team offsite? Reply to ops@example.test.';

export default {
  name: 'notify',
  platforms: ['ios', 'mac'],
  async seed(h) {
    const { userId } = await h.createUser({ id: 'parity-notify-owner', name: 'Alex Demo' });
    const home = h.createBot(userId, { name: 'Helper Bot', isPrimary: true, avatarShape: 'bird-solo', avatarColor: 'green' });
    h.activateBot(home.id);
    h.message(home.id, 'user', 'Anything waiting on me?');
    h.message(home.id, 'assistant', 'Notify Bot has a question for you.');
    const bot = h.createBot(userId, { name: 'Notify Bot', avatarColor: 'blue' });
    h.activateBot(bot.id);
    h.message(bot.id, 'user', 'Plan the team offsite.');
    h.message(bot.id, 'assistant', 'I found two venues that fit the date.');
    // Written the way the ask_user tool writes it (server/src/agent/tools.ts).
    h.appendRow(bot.id, 'card', { type: 'card', card: 'question', jobId: 'job_notify_demo', question: NOTIFY_QUESTION, options: ['Harbor Hall', 'Garden Loft'], status: 'pending' } as any);
    h.db.prepare('INSERT INTO feature_overrides(user_id,flag,mode,updated_at) VALUES (?,?,?,?)').run(userId, 'native_notifications', 'on', h.now);
    // This scenario exercises local OS delivery; APNs has its separate physical-device probe.
    h.db.prepare('INSERT INTO feature_overrides(user_id,flag,mode,updated_at) VALUES (?,?,?,?)').run(userId, 'remote_push', 'off', h.now);
    return { fragment: h.chatFragment(home.id), expect: ['Helper Bot', 'Notification posted and cleared'] };
  },
} satisfies Scenario;
