// Current web clients own the model-access prompt even inside the native shell.
// Mac parity verifies the native card is hidden and the web prompt is visible.
// The native flag remains on so this proves ownership, not disabled availability.
import type { Scenario } from './registry.mts';

export default {
  name: 'connect',
  platforms: ['web', 'ios', 'mac'],
  web: {
    expect: ['Planner', 'Connect a plan to start chatting', 'Planner needs a Claude or ChatGPT plan, or your own API key, to reply.', 'Connect a plan', 'Add an API key'],
  },
  async seed(h) {
    const { userId } = await h.createUser({ id: 'parity-connect-owner', name: 'Alex Demo' });
    const { setOverride } = await import('../../../server/src/lib/flags.js');
    setOverride(userId, 'native_connect_prompt', 'on');
    const bot = h.createBot(userId, { name: 'Planner', isPrimary: true, avatarShape: 'bird-solo', avatarColor: 'green' });
    h.activateBot(bot.id);
    h.message(bot.id, 'user', 'Can you help me plan my week?');
    return { fragment: h.chatFragment(bot.id), expect: ['Planner', 'Native connect prompt: hidden', 'Connect a plan to start chatting', 'Can you help me plan my week?'] };
  },
} satisfies Scenario;
