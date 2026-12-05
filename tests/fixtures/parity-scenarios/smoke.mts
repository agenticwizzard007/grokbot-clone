// Smoke scenario: a signed-in demo user with one bot and one chat. Proves the harness on web,
// the iPhone simulator and the Mac launch smoke.
import type { Scenario } from './registry.mts';

export default {
  name: 'smoke',
  async seed(h) {
    const { userId } = await h.createUser({ id: 'parity-smoke-owner', name: 'Alex Demo' });
    const bot = h.createBot(userId, { name: 'Smoke Bot', isPrimary: true, avatarShape: 'bird-solo', avatarColor: 'green' });
    h.activateBot(bot.id);
    h.message(bot.id, 'user', 'Is the parity harness working?');
    h.message(bot.id, 'assistant', 'The parity harness is working on this screen.');
    return { fragment: h.chatFragment(bot.id), expect: ['Smoke Bot', 'The parity harness is working on this screen.'] };
  },
} satisfies Scenario;
