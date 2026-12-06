// S22 plan-accounts scenario (PAR-44, PAR-59 web part): two Claude plan accounts ("Main", today's sign-in, and "Work"),
// with Scout on "Work". Bot settings shows the "Plan account" picker; Settings, Models lists both accounts. Flag
// multi_plan_accounts is on for this account only. Web and the Mac smoke case "plan" (S27) run it; the iOS case comes
// with its app slice.
import type { Scenario } from './registry.mts';

export default {
  name: 'plan-accounts',
  platforms: ['web', 'mac'],
  async seed(h) {
    const { userId } = await h.createUser({ id: 'parity-plan-accounts-owner', name: 'Alex Demo' });
    const bot = h.createBot(userId, { name: 'Scout', isPrimary: true, avatarShape: 'bird-solo', avatarColor: 'green' });
    h.activateBot(bot.id);
    const { setOverride } = await import('../../../server/src/lib/flags.js');
    setOverride(userId, 'multi_plan_accounts', 'on');
    h.db.prepare('INSERT OR REPLACE INTO cli_preferences(user_id,provider) VALUES (?,?)').run(userId, 'claude');
    const { savePlanStatus } = await import('../../../server/src/cli/status-history.js');
    savePlanStatus(userId, { claude: { installed: true, authenticated: true, subscription: true }, codex: { installed: false, authenticated: false, subscription: false } });
    const accounts = await import('../../../server/src/providers/plan-accounts.js');
    accounts.ensureLegacyAccounts(userId);
    const work = accounts.addPlanAccount(userId, 'claude', 'Work', 'server');
    accounts.setPlanAccountStatus(userId, work.id, true);
    accounts.setBotPlanAccount(userId, bot.id, work.id);
    h.db.prepare('UPDATE bots SET model=?,effort=? WHERE id=?').run('claude/default', 'high', bot.id);
    h.message(bot.id, 'user', 'Check the pricing pages.');
    return { fragment: `${h.chatFragment(bot.id)}/settings/general`, expect: ['Plan account'] };
  },
} satisfies Scenario;
