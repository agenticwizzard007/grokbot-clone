/**
 * More than one Claude or Codex plan sign-in per account (S22: PAR-40 to PAR-49, PAR-59). Flag multi_plan_accounts.
 *
 * cli_accounts is the registry of plan sign-ins. A row names a sign-in and where its profile lives; it never holds a
 * credential. profile_key is a directory name under profilePath(userId)/accounts (server) or the bridge host's plan
 * account folder (bridge). 'legacy' is today's profile directory itself, so existing sign-ins keep working and no
 * file moves.
 *
 * Resolution: a run's account is resolved once at admission and pinned in its binding (agent/binding.ts). A bot with
 * plan_account_ref NULL follows the provider's default account at admission time. A pinned account that is held,
 * signed out or removed never falls back to another account: the run waits on its own hold or ends with a blocker.
 *
 * Mode off: nothing here is read or written by any run; one sign-in per provider, as on main. Mode log: legacy rows
 * are created and the account a run would use is observed, nothing else changes. Mode on: the registry decides.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { db, now as clock } from '../db.js';
import { assertTenant, isTenant, tenantId } from '../deployment.js';
import { flagMode, observe } from '../lib/flags.js';
import { currentBotId, currentJobId } from '../usage-context.js';
import { cliRuntime, selectedCli, type CliProvider, type CliRuntime } from '../cli/store.js';
import { storedPlanStatus } from '../cli/status-history.js';
import { ensureBindingSchema } from '../agent/binding.js';

export type PlanAccountStatus = 'connected' | 'signed_out' | 'removed';
export interface PlanAccount {
  id: string;
  userId: string;
  provider: CliProvider;
  label: string;
  profileKey: string;
  location: CliRuntime;
  status: PlanAccountStatus;
  isDefault: boolean;
  createdAt: number;
  lastUsedAt: number | null;
  signedOutAt: number | null;
}

/** Today's profile directory. Its accounts keep using it, so nothing moves when the registry is created. */
export const LEGACY_PROFILE_KEY = 'legacy';
/** A hold on the legacy account keeps the key holds used before the registry existed. */
export const LEGACY_ACCOUNT_REF = 'default';
/** A profile key is a short directory name: lower case letters, digits and dashes. Never a path or a secret. */
export const PROFILE_KEY = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const LABEL_MAX = 40;
const PLAN_NAME: Record<CliProvider, string> = { claude: 'Claude', codex: 'Codex' };

db.exec(`
CREATE TABLE IF NOT EXISTS cli_accounts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK(provider IN ('claude','codex')),
  label TEXT NOT NULL CHECK(length(label) BETWEEN 1 AND ${LABEL_MAX}),
  profile_key TEXT NOT NULL CHECK(length(profile_key) BETWEEN 1 AND 40 AND profile_key NOT GLOB '*[^a-z0-9-]*'),
  location TEXT NOT NULL CHECK(location IN ('server','bridge')),
  status TEXT NOT NULL CHECK(status IN ('connected','signed_out','removed')),
  is_default INTEGER NOT NULL DEFAULT 0 CHECK(is_default IN (0,1)),
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  signed_out_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS cli_accounts_label ON cli_accounts(user_id,provider,label) WHERE status!='removed';
CREATE UNIQUE INDEX IF NOT EXISTS cli_accounts_default ON cli_accounts(user_id,provider) WHERE is_default=1;
CREATE UNIQUE INDEX IF NOT EXISTS cli_accounts_profile ON cli_accounts(user_id,provider,profile_key) WHERE status!='removed';
`);

/** The registry's columns. tests/plan-accounts.test.mts fails if a column is added that could hold a credential. */
export const CLI_ACCOUNT_COLUMNS = ['id', 'user_id', 'provider', 'label', 'profile_key', 'location', 'status', 'is_default', 'created_at', 'last_used_at', 'signed_out_at'] as const;

export class PlanAccountError extends Error {
  constructor(message: string, public status: 400 | 404 | 409 = 409) { super(message); }
}
/** A run whose pinned account cannot run. Typed so the turn shows the sentence as is and never retries it. */
export class PlanAccountBlocked extends Error {
  code = 'configuration';
  constructor(message: string, public reason: 'removed' | 'signed_out' | 'missing') { super(message); }
}

/** The blocker sentence when a turn ended on a blocked plan account (also inside a turn retry's end), else undefined. */
export function planAccountBlockedText(e: unknown): string | undefined {
  const inner = (e as { original?: unknown } | null)?.original;
  if (e instanceof PlanAccountBlocked) return e.message;
  if (inner instanceof PlanAccountBlocked) return inner.message;
  return undefined;
}

export const planAccountsMode = (userId: string | null | undefined) => (userId ? flagMode('multi_plan_accounts', userId) : 'off');
export const planAccountsOn = (userId: string | null | undefined) => planAccountsMode(userId) === 'on';

/** At most this many accounts per user and provider (PAR-40). SWARM_PLAN_ACCOUNTS_MAX tunes it, 1 to 20. */
export function maxPlanAccounts(): number {
  const n = Number(process.env.SWARM_PLAN_ACCOUNTS_MAX);
  return Number.isInteger(n) && n >= 1 && n <= 20 ? n : 5;
}

interface Row { id: string; user_id: string; provider: string; label: string; profile_key: string; location: string; status: string; is_default: number; created_at: number; last_used_at: number | null; signed_out_at: number | null }
const toAccount = (r: Row): PlanAccount => ({
  id: r.id, userId: r.user_id, provider: r.provider as CliProvider, label: r.label, profileKey: r.profile_key, location: r.location as CliRuntime,
  status: r.status as PlanAccountStatus, isDefault: r.is_default === 1, createdAt: r.created_at, lastUsedAt: r.last_used_at, signedOutAt: r.signed_out_at,
});
const newAccountId = () => `pla_${randomBytes(12).toString('base64url')}`;
const newProfileKey = () => `a${randomBytes(6).toString('hex')}`;

/** Every read and write names its account; a tenant process only ever reads its own (MPR-33.3). */
function scoped(userId: string) {
  if (!userId) throw new PlanAccountError('Account required.', 400);
  assertTenant(userId);
}

// ---------- reads ----------

export function listPlanAccounts(userId: string, provider?: CliProvider, o: { includeRemoved?: boolean } = {}): PlanAccount[] {
  scoped(userId);
  const rows = db.prepare(`SELECT * FROM cli_accounts WHERE user_id=? ${provider ? 'AND provider=?' : ''} ${o.includeRemoved ? '' : "AND status!='removed'"}
    ORDER BY provider, is_default DESC, created_at, rowid`).all(...(provider ? [userId, provider] : [userId])) as Row[];
  return rows.map(toAccount);
}

export function getPlanAccount(userId: string, id: string | null | undefined): PlanAccount | null {
  scoped(userId);
  if (!id || typeof id !== 'string') return null;
  const row = db.prepare('SELECT * FROM cli_accounts WHERE id=? AND user_id=?').get(id, userId) as Row | undefined;
  return row ? toAccount(row) : null;
}

export function defaultPlanAccount(userId: string, provider: CliProvider): PlanAccount | null {
  scoped(userId);
  const row = db.prepare("SELECT * FROM cli_accounts WHERE user_id=? AND provider=? AND is_default=1 AND status!='removed'").get(userId, provider) as Row | undefined;
  return row ? toAccount(row) : null;
}

const liveCount = (userId: string, provider: CliProvider) =>
  (db.prepare("SELECT count(*) n FROM cli_accounts WHERE user_id=? AND provider=? AND status!='removed'").get(userId, provider) as { n: number }).n;

/** True when the provider has more than one account, so copy names the label. */
export const namesLabel = (userId: string, provider: CliProvider) => liveCount(userId, provider) > 1;

// ---------- legacy migration (PAR-40) ----------

/** A verified sign-in in today's profile (its stored plan status). */
const signedInToday = (userId: string, provider: CliProvider) => { const s = storedPlanStatus(userId)?.[provider]; return !!(s?.authenticated && s.subscription); };

/**
 * Existing sign-ins become one default row each with profile_key 'legacy', pointing at today's profile directory.
 * Idempotent. Nothing on disk changes. A provider with no row yet migrates when it is signed in or selected. After the
 * legacy account was removed, a later ordinary sign-in into today's profile adds a new legacy row (a new id, so Bots
 * pinned to the removed one never switch to it); it is the default only when the provider has none.
 */
export function ensureLegacyAccounts(userId: string, time = clock()): number {
  scoped(userId);
  let added = 0;
  const location = cliRuntime(userId);
  const selected = selectedCli(userId);
  db.transaction(() => {
    for (const provider of ['claude', 'codex'] as const) {
      const any = !!db.prepare('SELECT 1 FROM cli_accounts WHERE user_id=? AND provider=? LIMIT 1').get(userId, provider);
      const signedIn = signedInToday(userId, provider);
      if (any ? !signedIn || db.prepare("SELECT 1 FROM cli_accounts WHERE user_id=? AND provider=? AND profile_key=? AND status!='removed'").get(userId, provider, LEGACY_PROFILE_KEY)
        : !signedIn && selected !== provider) continue;
      if (any && liveCount(userId, provider) >= maxPlanAccounts()) continue;
      let label = 'Main';
      for (let n = 2; labelTaken(userId, provider, label); n++) label = `Main ${n}`;
      const isDefault = defaultPlanAccount(userId, provider) ? 0 : 1;
      added += db.prepare(`INSERT OR IGNORE INTO cli_accounts(id,user_id,provider,label,profile_key,location,status,is_default,created_at)
        VALUES (?,?,?,?,?,?,'connected',?,?)`).run(newAccountId(), userId, provider, label, LEGACY_PROFILE_KEY, location, isDefault, time).changes;
    }
  })();
  return added;
}

/** Every account's legacy rows (a tenant process: its own account only). Returns the number of rows added. */
export function migrateLegacyPlanAccounts(time = clock()): number {
  const users = isTenant ? [tenantId] : (db.prepare('SELECT id FROM users').all() as { id: string }[]).map(u => u.id);
  let added = 0;
  for (const userId of users) if (userId) added += ensureLegacyAccounts(userId, time);
  return added;
}

// ---------- writes (Settings, Models) ----------

function cleanLabel(raw: unknown): string {
  const label = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
  if (!label || label.length > LABEL_MAX || /[\u0000-\u001f\u007f]/.test(label)) throw new PlanAccountError(`Name the account in 1 to ${LABEL_MAX} characters.`, 400);
  return label;
}
const labelTaken = (userId: string, provider: CliProvider, label: string, except?: string) =>
  !!db.prepare("SELECT 1 FROM cli_accounts WHERE user_id=? AND provider=? AND label=? AND status!='removed' AND id!=?").get(userId, provider, label, except ?? '');

export const limitText = (provider: CliProvider, max = maxPlanAccounts()) => `You can connect up to ${max} ${PLAN_NAME[provider]} accounts.`;

/** "Add account": a signed out row with its own profile directory key. Sign-in then connects it. */
export function addPlanAccount(userId: string, provider: CliProvider, rawLabel: unknown, location: CliRuntime = 'server', time = clock()): PlanAccount {
  scoped(userId);
  const label = cleanLabel(rawLabel);
  ensureLegacyAccounts(userId, time);
  return db.transaction(() => {
    if (labelTaken(userId, provider, label)) throw new PlanAccountError(`You already have a ${PLAN_NAME[provider]} account named "${label}".`);
    if (liveCount(userId, provider) >= maxPlanAccounts()) throw new PlanAccountError(limitText(provider));
    const id = newAccountId();
    const isDefault = defaultPlanAccount(userId, provider) ? 0 : 1;
    db.prepare(`INSERT INTO cli_accounts(id,user_id,provider,label,profile_key,location,status,is_default,created_at,signed_out_at)
      VALUES (?,?,?,?,?,?,'signed_out',?,?,?)`).run(id, userId, provider, label, newProfileKey(), location, isDefault, time, time);
    return getPlanAccount(userId, id)!;
  })();
}

function liveAccount(userId: string, id: string): PlanAccount {
  const account = getPlanAccount(userId, id);
  if (!account || account.status === 'removed') throw new PlanAccountError('This plan account is no longer available.', 404);
  return account;
}

export function renamePlanAccount(userId: string, id: string, rawLabel: unknown): PlanAccount {
  scoped(userId);
  const account = liveAccount(userId, id);
  const label = cleanLabel(rawLabel);
  if (labelTaken(userId, account.provider, label, id)) throw new PlanAccountError(`You already have a ${PLAN_NAME[account.provider]} account named "${label}".`);
  db.prepare('UPDATE cli_accounts SET label=? WHERE id=? AND user_id=?').run(label, id, userId);
  return getPlanAccount(userId, id)!;
}

/** "Make default": Bots on the provider's default use it for new runs. Queued and running runs keep their pinned account. */
export function makeDefaultPlanAccount(userId: string, id: string): PlanAccount {
  scoped(userId);
  const account = liveAccount(userId, id);
  db.transaction(() => {
    db.prepare('UPDATE cli_accounts SET is_default=0 WHERE user_id=? AND provider=? AND is_default=1').run(userId, account.provider);
    db.prepare('UPDATE cli_accounts SET is_default=1 WHERE id=? AND user_id=?').run(id, userId);
  })();
  return getPlanAccount(userId, id)!;
}

/** A verified status check: connected or signed out. Removed rows never come back. */
export function setPlanAccountStatus(userId: string, id: string, connected: boolean, time = clock()): void {
  scoped(userId);
  if (connected) db.prepare("UPDATE cli_accounts SET status='connected',signed_out_at=NULL WHERE id=? AND user_id=? AND status!='removed'").run(id, userId);
  else db.prepare("UPDATE cli_accounts SET status='signed_out',signed_out_at=COALESCE(signed_out_at,?) WHERE id=? AND user_id=? AND status='connected'").run(time, id, userId);
}

/** After a full profile reset: every server plan account of the user is signed out. Never throws. */
export function markServerAccountsSignedOut(userId: string, time = clock()): void {
  try { db.prepare("UPDATE cli_accounts SET status='signed_out',signed_out_at=COALESCE(signed_out_at,?) WHERE user_id=? AND location='server' AND status='connected'").run(time, userId); }
  catch { /* the reset itself already happened */ }
}

export function notePlanAccountUsed(userId: string, id: string, time = clock()): void {
  try { db.prepare('UPDATE cli_accounts SET last_used_at=? WHERE id=? AND user_id=?').run(time, id, userId); } catch { /* display only */ }
}

// ---------- who uses an account ----------

const PINNED = "json_extract(binding,'$.account_ref')";

/** Bots whose saved choice names this account, and (for the default) Bots that follow the default on its provider. */
export function planAccountBots(userId: string, account: PlanAccount, botPlan: (userId: string, botId: string) => CliProvider | null): { id: string; name: string }[] {
  scoped(userId);
  ensureBindingSchema();
  const named = db.prepare('SELECT id,name FROM bots WHERE user_id=? AND plan_account_ref=? ORDER BY created_at,rowid').all(userId, account.id) as { id: string; name: string }[];
  if (!account.isDefault) return named;
  const following = (db.prepare('SELECT id,name FROM bots WHERE user_id=? AND plan_account_ref IS NULL ORDER BY created_at,rowid').all(userId) as { id: string; name: string }[])
    .filter(b => botPlan(userId, b.id) === account.provider);
  return [...named, ...following];
}

const accountRefs = (account: PlanAccount) => (account.profileKey === LEGACY_PROFILE_KEY ? [account.id, LEGACY_ACCOUNT_REF] : [account.id]);

/** Work pinned to this account: queued jobs and routine runs wait for it; running jobs are using it now. */
export function pinnedWork(userId: string, account: PlanAccount): { queued: number; running: number } {
  scoped(userId);
  ensureBindingSchema();
  const refs = accountRefs(account);
  const marks = refs.map(() => '?').join(',');
  const count = (state: string) => (db.prepare(`SELECT count(*) n FROM agent_jobs WHERE user_id=? AND state=? AND json_extract(binding,'$.provider')=? AND ${PINNED} IN (${marks})`)
    .get(userId, state, account.provider, ...refs) as { n: number }).n;
  return { queued: count('queued'), running: count('running') };
}

// ---------- resolution (PAR-42, PAR-43) ----------

export type Resolved = { ok: true; account: PlanAccount } | { ok: false; reason: 'removed' | 'signed_out' | 'missing'; account: PlanAccount | null };

/**
 * The account a reference names. null or 'default': the provider's default account now. An id of another user or
 * another provider is missing (never another account). Nothing falls back.
 */
export function resolvePlanAccount(userId: string, provider: CliProvider, ref: string | null | undefined): Resolved {
  scoped(userId);
  const account = !ref || ref === LEGACY_ACCOUNT_REF ? defaultPlanAccount(userId, provider) : getPlanAccount(userId, ref);
  if (!account || account.provider !== provider) return { ok: false, reason: 'missing', account: null };
  if (account.status === 'removed') return { ok: false, reason: 'removed', account };
  if (account.status === 'signed_out' && account.profileKey !== LEGACY_PROFILE_KEY) return { ok: false, reason: 'signed_out', account };
  return { ok: true, account };
}

/** The ref a binding pins: the concrete account id, so a later default change never moves queued work. */
export function pinnedAccountRef(userId: string, provider: CliProvider, botRef: string | null | undefined): string {
  ensureLegacyAccounts(userId);
  // A saved choice of another provider's account does not apply to this provider: its default does.
  if (botRef && botRef !== LEGACY_ACCOUNT_REF && getPlanAccount(userId, botRef)?.provider !== provider && getPlanAccount(userId, botRef)) botRef = null;
  const r = resolvePlanAccount(userId, provider, botRef);
  if (r.account) return r.account.id;
  // No registry row for this provider (no sign-in yet): the provider's default, as on main.
  return botRef ?? LEGACY_ACCOUNT_REF;
}

/** Hold key for an account: the legacy account keeps 'default'; any other account uses its id. */
export const holdRef = (account: PlanAccount | null) => (!account || account.profileKey === LEGACY_PROFILE_KEY ? LEGACY_ACCOUNT_REF : account.id);

interface BindingLike { provider?: string; billing?: string; account_ref?: string | null }
function pinnedRef(userId: string, botId: string, jobId: string | null | undefined, provider: CliProvider): string | null | undefined {
  if (!jobId) return undefined;
  ensureBindingSchema();
  const raw = (db.prepare('SELECT binding FROM agent_jobs WHERE id=? AND bot_id=? AND user_id=?').get(jobId, botId, userId) as { binding: string | null } | undefined)?.binding;
  if (!raw) return undefined;
  try {
    const b = JSON.parse(raw) as BindingLike;
    return b?.billing === 'plan' && b.provider === provider ? b.account_ref ?? null : undefined;
  } catch { return undefined; }
}
const botRef = (userId: string, botId: string) => {
  try {
    ensureBindingSchema(); return (db.prepare('SELECT plan_account_ref FROM bots WHERE id=? AND user_id=?').get(botId, userId) as { plan_account_ref: string | null } | undefined)?.plan_account_ref ?? null; }
  catch { return null; }
};

/**
 * The account this request runs on (mode on), from the run's pinned binding, else the Bot's saved choice, else the
 * provider's default. undefined: the registry does not apply (mode off or log, or no rows): one sign-in, as on main.
 */
export function runPlanAccount(userId: string, provider: CliProvider, botId = currentBotId(), jobId = currentJobId()): Resolved | undefined {
  const mode = planAccountsMode(userId);
  if (mode === 'off') return undefined;
  ensureLegacyAccounts(userId);
  if (!db.prepare('SELECT 1 FROM cli_accounts WHERE user_id=? AND provider=? LIMIT 1').get(userId, provider)) return undefined;
  const pinned = botId ? pinnedRef(userId, botId, jobId, provider) : undefined;
  const fromBot = botId && pinned === undefined ? botRef(userId, botId) : null;
  // A saved choice for another provider's account does not apply to this provider.
  const ref = pinned !== undefined ? pinned : fromBot && getPlanAccount(userId, fromBot)?.provider === provider ? fromBot : null;
  const resolved = resolvePlanAccount(userId, provider, ref);
  if (mode === 'log') {
    observe({ flag: 'multi_plan_accounts', kind: 'resolve', decision: resolved.ok ? (resolved.account.profileKey === LEGACY_PROFILE_KEY ? 'legacy' : 'account') : resolved.reason,
      userId, botId: botId ?? null, jobId: jobId ?? null, detail: { provider, pinned: pinned !== undefined } });
    return undefined;
  }
  return resolved;
}

/** The account a request runs on, or throws the blocker. undefined: the single sign-in of main. */
export function requirePlanAccount(userId: string, provider: CliProvider, botName?: string): PlanAccount | undefined {
  const r = runPlanAccount(userId, provider);
  if (!r) return undefined;
  if (r.ok) { notePlanAccountUsed(userId, r.account.id); return r.account; }
  throw new PlanAccountBlocked(blockerText(botName ?? currentBotName(userId), provider, r), r.reason);
}

function currentBotName(userId: string): string {
  const botId = currentBotId();
  if (!botId) return '';
  return (db.prepare('SELECT name FROM bots WHERE id=? AND user_id=?').get(botId, userId) as { name: string } | undefined)?.name ?? '';
}

/** The hold key for the current request's account (mode on), else 'default' as on main. */
export function runHoldRef(userId: string, providerName: string, botId?: string | null, jobId?: string | null): string {
  // 'claude-cli' (llmProvider) and 'claude' name the same plan; API providers never hold.
  const provider = typeof providerName === 'string' ? providerName.replace(/-cli$/, '') : '';
  if (provider !== 'claude' && provider !== 'codex') return LEGACY_ACCOUNT_REF;
  try {
    const r = runPlanAccount(userId, provider, botId ?? currentBotId(), jobId ?? currentJobId());
    return r?.account ? holdRef(r.account) : LEGACY_ACCOUNT_REF;
  } catch { return LEGACY_ACCOUNT_REF; }
}

/** The hold key for a routine run's pinned account (mode on), else 'default' as on main. */
export function routineHoldRef(userId: string, runId: string | null | undefined, providerName: string): string {
  const provider = typeof providerName === 'string' ? providerName.replace(/-cli$/, '') : '';
  if (!runId || (provider !== 'claude' && provider !== 'codex') || !planAccountsOn(userId)) return LEGACY_ACCOUNT_REF;
  try {
    ensureBindingSchema();
    const raw = (db.prepare('SELECT binding FROM routine_executions WHERE id=? AND user_id=?').get(runId, userId) as { binding: string | null } | undefined)?.binding;
    const b = raw ? JSON.parse(raw) as BindingLike : null;
    if (!b || b.billing !== 'plan' || b.provider !== provider) return LEGACY_ACCOUNT_REF;
    return holdRef(resolvePlanAccount(userId, provider, b.account_ref).account);
  } catch { return LEGACY_ACCOUNT_REF; }
}

// ---------- copy (PAR-44, PAR-47) ----------

/** "Claude plan" with one account (unchanged), 'Claude plan "Work"' with more than one. */
export function planDisplayName(userId: string, provider: CliProvider, account: PlanAccount | null): string {
  return account && namesLabel(userId, provider) ? `${PLAN_NAME[provider]} plan "${account.label}"` : `${PLAN_NAME[provider]} plan`;
}

/** The Bot settings option for an account: "Claude plan: Work". */
export const accountOptionLabel = (provider: CliProvider, label: string) => `${PLAN_NAME[provider]} plan: ${label}`;

export function blockerText(botName: string, provider: CliProvider, r: Exclude<Resolved, { ok: true }>): string {
  const name = botName.trim() || 'This Bot';
  const who = botName.trim() ? `${name}'s` : 'This Bot\'s';
  if (r.reason === 'removed' && r.account) return `${who} plan account "${r.account.label}" was removed. Choose another account to continue.`;
  if (r.reason === 'signed_out' && r.account) return `${who} plan account "${r.account.label}" is signed out. Sign in again, or choose another account to continue.`;
  return `${name} has no ${PLAN_NAME[provider]} plan account to run on. Choose another account to continue.`;
}

/** Removal needs a confirmation naming the Bots that use the account. */
export function removalConfirmText(account: PlanAccount, bots: { name: string }[]): string {
  const names = bots.map(b => b.name.trim() || 'Unnamed Bot');
  const used = names.length === 0 ? 'No Bots use it.' : names.length === 1 ? `${names[0]} uses it.` : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} use it.`;
  return `Remove the ${PLAN_NAME[account.provider]} account "${account.label}"? ${used} They will not switch to another account; you choose one for them.`;
}

// ---------- profile directories (PAR-41, PAR-47) ----------

/** The account's profile root under the account's profile path. Legacy is the profile path itself. */
export function accountProfileDir(userProfile: string, profileKey: string): string {
  if (profileKey === LEGACY_PROFILE_KEY) return userProfile;
  if (!PROFILE_KEY.test(profileKey)) throw new PlanAccountError('Invalid plan account.', 400);
  return path.join(userProfile, 'accounts', profileKey);
}

/** Removes an account's own credentials. Legacy: only that provider's files in today's profile. */
export async function deleteAccountProfile(userProfile: string, account: Pick<PlanAccount, 'profileKey' | 'provider'>): Promise<void> {
  if (account.profileKey === LEGACY_PROFILE_KEY) {
    const names = account.provider === 'claude' ? ['.claude', '.claude.json'] : ['.codex'];
    for (const name of names) await fs.rm(path.join(userProfile, name), { recursive: true, force: true });
    return;
  }
  await fs.rm(accountProfileDir(userProfile, account.profileKey), { recursive: true, force: true });
}

/**
 * Sign out or remove (PAR-47). Removal needs confirm=true and refuses while a run is using the account; queued work
 * pinned to it stays pinned and ends with the blocker. Bots keep plan_account_ref until the person picks another.
 * deleteProfile removes only this account's credentials.
 */
export async function retirePlanAccount(userId: string, id: string, o: {
  remove: boolean; confirm?: boolean; botPlan: (userId: string, botId: string) => CliProvider | null;
  isRunning?: (account: PlanAccount) => boolean; deleteProfile: (account: PlanAccount) => Promise<void>; time?: number;
}): Promise<{ account: PlanAccount; bots: { id: string; name: string }[]; queued: number; confirm?: string }> {
  scoped(userId);
  const account = liveAccount(userId, id);
  const bots = planAccountBots(userId, account, o.botPlan);
  const work = pinnedWork(userId, account);
  if (o.remove && !o.confirm) return { account, bots, queued: work.queued, confirm: removalConfirmText(account, bots) };
  if (work.running > 0 || o.isRunning?.(account)) throw new PlanAccountError('A Bot is working on this account right now. Stop it or wait for it to finish, then try again.');
  const time = o.time ?? clock();
  // The row changes first, so no new run can resolve the account while its files are removed.
  if (o.remove) db.prepare("UPDATE cli_accounts SET status='removed',is_default=0,signed_out_at=COALESCE(signed_out_at,?) WHERE id=? AND user_id=?").run(time, id, userId);
  else db.prepare("UPDATE cli_accounts SET status='signed_out',signed_out_at=? WHERE id=? AND user_id=? AND status!='removed'").run(time, id, userId);
  if (account.location === 'server') await o.deleteProfile(account);
  return { account: getPlanAccount(userId, id)!, bots, queued: work.queued };
}

/** Saves a Bot's account choice (null: the provider's default). Only new runs read it. */
export function setBotPlanAccount(userId: string, botId: string, accountId: string | null): boolean {
  scoped(userId);
  ensureBindingSchema();
  if (accountId !== null) liveAccount(userId, accountId);
  return db.prepare('UPDATE bots SET plan_account_ref=? WHERE id=? AND user_id=?').run(accountId, botId, userId).changes > 0;
}
