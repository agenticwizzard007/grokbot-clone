// S16 plan scenario (PAR-59 web part): Bot settings, Model section, "Runs on" (B11.1) for a Bot that runs on the
// account's Claude plan while that plan is signed out, so the blocked copy (B11.2) shows with "Sign in" and
// "Switch AI". Flag per_bot_binding is on for this account only. The seeded server has no CLI connection, which is
// exactly a signed out plan. Web and the Mac smoke run it; the iOS ParityUITestCase (testPerBotPlanChoice) needs the
// Xcode project regenerated on a Mac (ios-ci.yml checks it), so 'ios' is added with that test.
import type { Scenario } from './registry.mts';

export default {
  name: 'plan',
  platforms: ['web', 'mac'],
  async seed(h) {
    const { userId } = await h.createUser({ id: 'parity-plan-owner', name: 'Alex Demo' });
    const bot = h.createBot(userId, { name: 'Scout', isPrimary: true, avatarShape: 'bird-solo', avatarColor: 'green' });
    h.activateBot(bot.id);
    const { setOverride } = await import('../../../server/src/lib/flags.js');
    setOverride(userId, 'per_bot_binding', 'on');
    h.db.prepare('INSERT OR REPLACE INTO cli_preferences(user_id,provider) VALUES (?,?)').run(userId, 'claude');
    const { setBotBilling } = await import('../../../server/src/agent/binding.js');
    setBotBilling(userId, bot.id, 'plan_claude');
    h.db.prepare('UPDATE bots SET model=?,effort=? WHERE id=?').run('claude/default', 'high', bot.id);
    h.message(bot.id, 'user', 'Check the pricing pages.');
    return {
      fragment: `${h.chatFragment(bot.id)}/settings/general`,
      expect: ['Runs on', 'Account default (Claude plan)', 'Codex plan', 'API (OpenRouter)', 'Model: Claude Code default. Effort: High.',
        'Scout runs on your Claude plan, which is signed out. Sign in again, or switch Scout to another AI.', 'Sign in', 'Switch AI'],
    };
  },
} satisfies Scenario;
