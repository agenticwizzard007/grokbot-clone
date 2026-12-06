import { clearCliCatalog } from './catalog.js';
import { Hono, type Context } from 'hono';
import { env } from '../env.js';
import { requireUser, userFromSessionHash, type AuthVars } from '../lib/auth.js';
import { checkPlanAccount, cliStatus, disconnectCli, refreshCli } from './bridge.js';
import { cliRuntime, createCliPairing, isCliProvider, revokeCliPairing, selectCli, setCliRuntime } from './store.js';
import { deleteHostedAccountProfile, deleteHostedProfile, hostedAccountBusy, hostedStatus, serverLoginAvailable, stopHostedJobs } from './hosted.js';
import { accountAgentCli, agentCli, connectedCliProviders } from './catalog.js';
import { getBotRow } from '../store.js';
import { planHoldFor } from '../providers/plan-holds.js';
import {
  addPlanAccount, ensureLegacyAccounts, getPlanAccount, holdRef, LEGACY_PROFILE_KEY, listPlanAccounts, makeDefaultPlanAccount, maxPlanAccounts,
  PlanAccountBlocked, PlanAccountError, planAccountsOn, renamePlanAccount, retirePlanAccount, setPlanAccountStatus, type PlanAccount,
  accountOptionLabel, blockerText, resolvePlanAccount, setBotPlanAccount,
} from '../providers/plan-accounts.js';
import { cancelLoginSession, cancelUserLogins, CliLoginError, readLoginSession, resizeLoginSession, startLoginSession, writeLoginSession } from './login.js';
import { withCliMutation } from './lock.js';
import { registerCompanion } from '../runtime/companion-registration.js';
import { currentSessionHash } from '../security/request-context.js';
import { createStatusReader } from './status-cache.js';
import { lastCliRun, cliRunsByProvider, apiRuns } from './run-diagnostics.js';
import { db, now } from '../db.js';
import { storedPlanStatus } from './status-history.js';

const readStatus = createStatusReader(userId => {
  const current = cliStatus(userId);
  const saved = current.runtime === 'server' && !current.connected ? storedPlanStatus(userId) : undefined;
  return saved ? { ...current, connected: true, providers: saved, statusChecking: true } : current;
}, (userId, signal) => refreshCli(userId, signal, 2000));

export const cliApi = new Hono<AuthVars>();
cliApi.use('*', requireUser);
cliApi.use('*', async (c, next) => { c.header('Cache-Control', 'no-store'); await next(); });
cliApi.use('*', async (c, next) => {
  // Browser account intent is an additional constraint, never an authentication identity.
  // Keep older direct clients compatible; the current web client binds every request.
  const expected = c.req.query('expectedUserId');
  if (expected !== undefined) {
    const denied = accountIntent(c, expected);
    if (denied) return denied;
  }
  await next();
});
cliApi.get('/', async (c) => c.json({ ...await readStatus(c.get('user').id), lastRun: lastCliRun(c.get('user').id), runsByProvider: cliRunsByProvider(c.get('user').id), apiRuns: apiRuns(c.get('user').id) }));
cliApi.onError((error, c) => {
  if (error instanceof CliLoginError) return c.json({ error: error.message }, error.status);
  if (error instanceof PlanAccountError) return c.json({ error: error.message }, error.status);
  if (error instanceof PlanAccountBlocked) return c.json({ error: error.message }, 409);
  return c.json({ error: 'The CLI connection could not complete this request. Please try again.' }, 500);
});

const terminalSize = (body: any) => Number.isInteger(body?.cols) && body.cols >= 20 && body.cols <= 300 && Number.isInteger(body?.rows) && body.rows >= 5 && body.rows <= 120;
function mutationAuthorization(c: Context<AuthVars>) {
  if (userFromSessionHash(currentSessionHash())?.id !== c.get('user').id) return c.json({ error: 'unauthenticated' }, 401);
}
function accountIntent(c: Context<AuthVars>, expectedUserId: unknown) {
  if (typeof expectedUserId !== 'string' || !expectedUserId) return c.json({ error: 'Confirm the account for this request.' }, 400);
  if (expectedUserId !== c.get('user').id) return c.json({ error: 'Your account changed. Reload this page before changing a connection.', code: 'account_changed' }, 409);
}
// CLI connection management needs a valid session, not a second Swarm sign-in.
// Other credential APIs and account deletion retain their fresh-proof checks.
cliApi.post('/reauth', async (c) => {
  const body = await c.req.json().catch(() => null);
  const denied = mutationAuthorization(c) ?? accountIntent(c, body?.expectedUserId);
  return denied ?? c.json({ ok: true });
});
function withAuthorizedMutation<T>(c: Context<AuthVars>, action: () => Promise<T>) {
  return withCliMutation(c.get('user').id, async () => {
    // Middleware may have authorized this request before another mutation held
    // the lock. Recheck expiry and revocation after waiting.
    const unauthorized = mutationAuthorization(c);
    if (unauthorized) return unauthorized;
    clearCliCatalog(c.get('user').id);
    try { return await action(); } finally { clearCliCatalog(c.get('user').id); }
  });
}
cliApi.post('/login', async (c) => {
  if (!serverLoginAvailable()) return c.json({ error: 'Server CLI login requires an enabled Linux host. Ask the server owner to enable it, or use the computer bridge under Advanced.' }, 503);
  const body = await c.req.json().catch(() => null);
  if (!body || !isCliProvider(body.provider) || !terminalSize(body)) return c.json({ error: 'Choose Claude or Codex and a valid terminal size.' }, 400);
  const userId = c.get('user').id;
  return withAuthorizedMutation(c, async () => {
    const session = await startLoginSession(userId, body.provider, body.cols, body.rows);
    const denied = mutationAuthorization(c);
    if (denied) {
      // Revocation may already have removed this terminal; cleanup is idempotent.
      await cancelUserLogins(userId);
      return denied;
    }
    disconnectCli(userId);
    revokeCliPairing(userId);
    return c.json(session);
  });
});
cliApi.get('/login/:id', (c) => {
  const cursor = Number(c.req.query('cursor') ?? 0);
  if (!Number.isSafeInteger(cursor) || cursor < 0) return c.json({ error: 'Invalid terminal cursor.' }, 400);
  return c.json(readLoginSession(c.get('user').id, c.req.param('id'), cursor));
});
cliApi.post('/login/:id/input', async (c) => {
  const body = await c.req.json().catch(() => null);
  writeLoginSession(c.get('user').id, c.req.param('id'), body?.data);
  return c.json({ ok: true });
});
cliApi.post('/login/:id/resize', async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!terminalSize(body)) return c.json({ error: 'Invalid terminal size.' }, 400);
  resizeLoginSession(c.get('user').id, c.req.param('id'), body.cols, body.rows);
  return c.json({ ok: true });
});
cliApi.delete('/login/:id', async (c) => {
  await cancelLoginSession(c.get('user').id, c.req.param('id'));
  return c.json({ ok: true });
});
cliApi.post('/refresh', async (c) => {
  try { return c.json({ ...await readStatus(c.get('user').id, true), lastRun: lastCliRun(c.get('user').id), runsByProvider: cliRunsByProvider(c.get('user').id), apiRuns: apiRuns(c.get('user').id) }); }
  catch (e) { return c.json({ error: (e as Error).message }, 502); }
});
cliApi.put('/', async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || (body.provider !== null && !isCliProvider(body.provider))) return c.json({ error: 'Choose codex, claude, or null for API mode.' }, 400);
  const userId = c.get('user').id;
  return withAuthorizedMutation(c, async () => {
    await cancelUserLogins(userId);
    const denied = mutationAuthorization(c);
    if (denied) return denied;
    if (body.provider) {
      try {
        if (cliRuntime(userId) === 'server' && !hostedStatus(userId).connected) return c.json({ error: 'Log in using the embedded terminal, or refresh your saved CLI connection first.' }, 409);
        const status = await refreshCli(userId);
        const auth = status.providers[body.provider as 'codex' | 'claude'];
        if (!status.connected || !auth.installed || !auth.authenticated || !auth.subscription || auth.error) return c.json({ error: 'Sign in with your subscription account first, then refresh the CLI connection.' }, 409);
      } catch (e) { return c.json({ error: (e as Error).message }, 502); }
    }
    const noLongerAuthorized = mutationAuthorization(c);
    if (noLongerAuthorized) return noLongerAuthorized;
    db.transaction(() => {
      // API mode always prefers a saved personal key. Server billing requires
      // a separate explicit choice in the provider settings.
      if (body.provider === null) db.prepare("UPDATE provider_connections SET enabled=1,updated_at=? WHERE user_id=? AND provider='openrouter' AND encrypted_key IS NOT NULL").run(now(), userId);
      selectCli(userId, body.provider);
    })();
    return c.json(cliStatus(userId));
  });
});

// Quote shell arguments, including a configured public URL. Never interpolate them as shell code.
const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
cliApi.post('/pair', async (c) => {
  const userId = c.get('user').id;
  return withAuthorizedMutation(c, async () => {
    await cancelUserLogins(userId);
    const denied = mutationAuthorization(c);
    if (denied) return denied;
    stopHostedJobs(userId);
    disconnectCli(userId);
    const secret = createCliPairing(userId);
    await registerCompanion('cli', secret);
    const noLongerAuthorized = mutationAuthorization(c);
    if (noLongerAuthorized) {
      revokeCliPairing(userId);
      disconnectCli(userId);
      await registerCompanion('cli');
      return noLongerAuthorized;
    }
    const server = env.serverUrl.replace(/\/+$/, '');
    return c.json({ command: `curl -fsSL ${quote(`${server}/api/cli/script`)} -o swarm-cli-bridge.mjs && node swarm-cli-bridge.mjs --server ${quote(server)} --token ${quote(secret)}` });
  });
});
// Start over: remove everything a login or pairing created, for both providers, then re-probe.
cliApi.post('/reset', async (c) => {
  const userId = c.get('user').id;
  const body = await c.req.json().catch(() => null);
  const wrongAccount = accountIntent(c, body?.expectedUserId);
  if (wrongAccount) return wrongAccount;
  return withAuthorizedMutation(c, async () => {
    const wrongAccount = accountIntent(c, body?.expectedUserId);
    if (wrongAccount) return wrongAccount;
    await cancelUserLogins(userId);
    const denied = mutationAuthorization(c);
    if (denied) return denied;
    // Saved Claude and Codex credentials live in one private profile; a bridge pairing and its socket go too.
    await deleteHostedProfile(userId);
    revokeCliPairing(userId);
    disconnectCli(userId);
    await registerCompanion('cli');
    setCliRuntime(userId, 'server');
    // Retain the subscription selection: a reset must never silently enable API billing.
    const noLongerAuthorized = mutationAuthorization(c);
    if (noLongerAuthorized) return noLongerAuthorized;
    try { return c.json(await refreshCli(userId)); }
    catch { return c.json(cliStatus(userId)); }
  });
});
cliApi.delete('/pair', async (c) => {
  const userId = c.get('user').id;
  return withAuthorizedMutation(c, async () => {
    await cancelUserLogins(userId);
    const denied = mutationAuthorization(c);
    if (denied) return denied;
    if (cliRuntime(userId) === 'server') await deleteHostedProfile(userId);
    revokeCliPairing(userId);
    disconnectCli(userId);
    await registerCompanion('cli');
    // Retain subscription selection: an offline bridge must never enable API billing.
    return c.json(cliStatus(userId));
  });
});

// ---------- plan accounts (S22, flag multi_plan_accounts; PAR-44, PAR-47) ----------
// Flag off or log: GET answers { enabled: false }, every other route 404s, and Settings shows no account list.

const PLAN_NAME = { claude: 'Claude', codex: 'Codex' } as const;
/** The command that signs a computer bridge account in, in its own folder on that computer. */
const bridgeSignIn = (a: PlanAccount) => `D="$HOME/.swarm/plan-accounts/${a.profileKey}"; mkdir -p "$D" && HOME="$D" XDG_CONFIG_HOME="$D/.config" ${a.provider === 'claude' ? 'CLAUDE_CONFIG_DIR="$D/.claude" claude' : 'CODEX_HOME="$D/.codex" codex login'}`;

function accountView(userId: string, a: PlanAccount, connected: string[]) {
  // The legacy account mirrors today's single sign-in.
  const live = a.profileKey === LEGACY_PROFILE_KEY ? (connected.includes(a.provider) ? 'connected' : 'signed_out') : a.status;
  if (a.profileKey === LEGACY_PROFILE_KEY && live !== a.status) setPlanAccountStatus(userId, a.id, live === 'connected');
  const hold = planHoldFor(userId, a.provider, holdRef(a));
  return {
    id: a.id, provider: a.provider, label: a.label, isDefault: a.isDefault, location: a.location, status: live,
    statusText: live === 'connected' ? 'Connected' : 'Signed out',
    ...(hold ? { held: { resetsAt: hold.resetsAt, window: hold.window } } : {}),
    ...(a.location === 'bridge' && a.profileKey !== LEGACY_PROFILE_KEY ? { signInCommand: bridgeSignIn(a) } : {}),
    legacy: a.profileKey === LEGACY_PROFILE_KEY,
  };
}

function accountsView(userId: string) {
  ensureLegacyAccounts(userId);
  const connected = connectedCliProviders(userId);
  const all = listPlanAccounts(userId);
  return {
    enabled: true as const, max: maxPlanAccounts(),
    providers: (['claude', 'codex'] as const).map(provider => ({ provider, name: PLAN_NAME[provider], accounts: all.filter(a => a.provider === provider).map(a => accountView(userId, a, connected)) })),
  };
}

const accountsGate = (c: Context<AuthVars>) => (planAccountsOn(c.get('user').id) ? undefined : c.json({ error: 'not found' }, 404));
function accountMutation(c: Context<AuthVars>, action: (userId: string) => Promise<Response> | Response) {
  const userId = c.get('user').id;
  return withCliMutation(userId, async () => {
    const denied = accountsGate(c) ?? mutationAuthorization(c);
    if (denied) return denied;
    return action(userId);
  });
}
const ownAccount = (userId: string, id: string) => {
  const account = getPlanAccount(userId, id);
  if (!account || account.status === 'removed') throw new PlanAccountError('This plan account is no longer available.', 404);
  return account;
};

cliApi.get('/accounts', (c) => {
  const userId = c.get('user').id;
  if (!planAccountsOn(userId)) return c.json({ enabled: false });
  return c.json(accountsView(userId));
});
cliApi.post('/accounts', async (c) => {
  const body = await c.req.json().catch(() => null);
  return accountMutation(c, (userId) => {
    if (!body || !isCliProvider(body.provider)) return c.json({ error: 'Choose Claude or Codex.' }, 400);
    const account = addPlanAccount(userId, body.provider, body.label, cliRuntime(userId));
    return c.json({ account: account.id, ...accountsView(userId) });
  });
});
cliApi.patch('/accounts/:id', async (c) => {
  const body = await c.req.json().catch(() => null);
  return accountMutation(c, (userId) => { renamePlanAccount(userId, c.req.param('id'), body?.label); return c.json(accountsView(userId)); });
});
cliApi.post('/accounts/:id/default', async (c) => accountMutation(c, (userId) => { makeDefaultPlanAccount(userId, c.req.param('id')); return c.json(accountsView(userId)); }));
cliApi.post('/accounts/:id/check', async (c) => accountMutation(c, async (userId) => {
  const account = ownAccount(userId, c.req.param('id'));
  setPlanAccountStatus(userId, account.id, await checkPlanAccount(userId, account));
  return c.json(accountsView(userId));
}));
cliApi.post('/accounts/:id/login', async (c) => {
  if (!serverLoginAvailable()) return c.json({ error: 'Server CLI login requires an enabled Linux host. Ask the server owner to enable it, or use the computer bridge under Advanced.' }, 503);
  const body = await c.req.json().catch(() => null);
  if (!terminalSize(body)) return c.json({ error: 'Invalid terminal size.' }, 400);
  return accountMutation(c, async (userId) => {
    const account = ownAccount(userId, c.req.param('id'));
    if (account.profileKey === LEGACY_PROFILE_KEY || account.location !== 'server') return c.json({ error: 'Sign this account in from its own connection.' }, 409);
    const session = await startLoginSession(userId, account.provider, body.cols, body.rows, { profileKey: account.profileKey, onConnected: () => setPlanAccountStatus(userId, account.id, true) });
    return c.json(session);
  });
});
async function retire(c: Context<AuthVars>, remove: boolean) {
  const confirm = c.req.query('confirm') === '1';
  return accountMutation(c, async (userId) => {
    const result = await retirePlanAccount(userId, c.req.param('id') ?? '', {
      remove, confirm, botPlan: accountAgentCli, isRunning: a => hostedAccountBusy(userId, a.profileKey),
      deleteProfile: a => deleteHostedAccountProfile(userId, a),
    });
    if (result.confirm) return c.json({ needsConfirm: true, confirm: result.confirm, bots: result.bots.map(b => b.name), queued: result.queued });
    return c.json(accountsView(userId));
  });
}
cliApi.post('/accounts/:id/sign-out', (c) => retire(c, false));
cliApi.delete('/accounts/:id', (c) => retire(c, true));

// ---------- a Bot's plan account (S22; PAR-44, PAR-59) ----------

function botAccountView(userId: string, botId: string) {
  ensureLegacyAccounts(userId);
  const bot = getBotRow(botId);
  const provider = agentCli(userId, botId);
  const ref = (bot as { plan_account_ref?: string | null } | undefined)?.plan_account_ref ?? null;
  if (!provider) return { enabled: true as const, provider: null, show: false, value: null, options: [], blocked: null };
  const accounts = listPlanAccounts(userId, provider);
  const current = ref ? getPlanAccount(userId, ref) : null;
  const def = accounts.find(a => a.isDefault);
  const options = [
    { value: null as string | null, label: def ? `Default (${accountOptionLabel(provider, def.label)})` : 'Default' },
    ...accounts.map(a => ({ value: a.id as string | null, label: accountOptionLabel(provider, a.label) })),
  ];
  // A saved choice of a removed account stays visible until the person picks another (PAR-47).
  if (current && current.provider === provider && current.status === 'removed') options.push({ value: current.id, label: `${accountOptionLabel(provider, current.label)} (removed)` });
  const value = current && current.provider === provider ? current.id : null;
  const r = resolvePlanAccount(userId, provider, value);
  return {
    enabled: true as const, provider, value, options,
    // One account per provider: no picker, exactly as before.
    show: accounts.length > 1 || value !== null,
    blocked: r.ok ? null : blockerText(bot?.name ?? '', provider, r),
  };
}

cliApi.get('/accounts/bots/:botId', (c) => {
  const userId = c.get('user').id;
  const bot = getBotRow(c.req.param('botId'));
  if (!bot || bot.user_id !== userId) return c.json({ error: 'not found' }, 404);
  if (!planAccountsOn(userId)) return c.json({ enabled: false });
  return c.json(botAccountView(userId, bot.id));
});
cliApi.put('/accounts/bots/:botId', async (c) => {
  const body = await c.req.json().catch(() => null) as { account?: unknown } | null;
  return accountMutation(c, (userId) => {
    const bot = getBotRow(c.req.param('botId') ?? '');
    if (!bot || bot.user_id !== userId) return c.json({ error: 'not found' }, 404);
    if (!body || !('account' in body) || !(body.account === null || typeof body.account === 'string')) return c.json({ error: 'account must be null or an account id' }, 400);
    // Only new runs read it: queued and running work keeps the account it was admitted with.
    setBotPlanAccount(userId, bot.id, body.account as string | null);
    return c.json(botAccountView(userId, bot.id));
  });
});
