// PAR-56 (S25), no plan: a signed-in account with no connected plan and no API key, with the
// native_connect_prompt flag on for this account only (the coded default stays off). The iPhone
// test (apple/SwarmUITests/ConnectPromptParityUITests.swift) checks the native prompt and its
// buttons; the Mac smoke checks the Debug-only probe line the Mac prompt writes into the page,
// because the shared Mac check reads the page's text and the prompt itself is a native view.
// Its partner scenario connect-plan is the same account with a plan, where the prompt is absent.
// Web checks the actual ModelAccessPrompt copy, not the native Debug probe.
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
    return { fragment: h.chatFragment(bot.id), expect: ['Planner', 'Native connect prompt: shown'] };
  },
} satisfies Scenario;
