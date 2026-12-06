// PAR-56 (S25), with a plan: the connect scenario's account with a Claude plan selected, so it has
// model access (the same hasModelAccess signal the web connect prompt uses) and the native prompt
// must stay hidden. The flag is on for this account, so a hidden prompt is the visibility rule at
// work, not the flag. The Mac smoke expects the Debug-only probe line "hidden"; the iPhone test
// (ConnectPromptWithPlanParityUITests) asserts the prompt never appears.
import type { Scenario } from './registry.mts';

export default {
  name: 'connect-plan',
  platforms: ['ios', 'mac'],
  async seed(h) {
    const { userId } = await h.createUser({ id: 'parity-connect-plan-owner', name: 'Alex Demo' });
    const { setOverride } = await import('../../../server/src/lib/flags.js');
    setOverride(userId, 'native_connect_prompt', 'on');
    (await import('../../../server/src/cli/store.js')).selectCli(userId, 'claude');
    const bot = h.createBot(userId, { name: 'Planner', isPrimary: true, avatarShape: 'bird-solo', avatarColor: 'green' });
    h.activateBot(bot.id);
    h.message(bot.id, 'user', 'Can you help me plan my week?');
    h.message(bot.id, 'assistant', 'Your week is planned on your Claude plan.');
    return { fragment: h.chatFragment(bot.id), expect: ['Your week is planned on your Claude plan.', 'Native connect prompt: hidden'] };
  },
} satisfies Scenario;
