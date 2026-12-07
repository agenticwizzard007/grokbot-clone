import type { NativeSearch } from './native-search.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { env } from '../env.js';
import { db } from '../db.js';
import { sha256 } from '../lib/ids.js';
import { streamOptions, type CliProviders, type CliStreamHandler } from './bridge.js';
import type { CliProvider } from './store.js';
import { assertTenant, isTenant } from '../deployment.js';
import { isolatedRunner, isolatedNativeWebSearchSupported } from '../runtime/subscription-client.js';
import { assertLegacyWorkOpen, legacyWorkHeld, withLegacyWork } from '../security/legacy-work.js';
import type { NativeToolHandler } from './native-tools.js';
import { hasNativeTools, ToolCallbacks } from './tool-callback.js';
import { clearPlanStatus, savePlanStatus } from './status-history.js';
import { invalidateSignedOutCliCatalogs } from './catalog.js';
import { accountProfileDir, deleteAccountProfile, LEGACY_PROFILE_KEY, markServerAccountsSignedOut, PROFILE_KEY, type PlanAccount } from '../providers/plan-accounts.js';

const require = createRequire(import.meta.url);
// Claude uses OS Keychain on macOS; deleting a profile directory would leave
// that authorization behind. Hosted profiles currently support Linux only.
export const serverLoginAvailable = () => process.env.SWARM_CLI_SERVER_LOGIN !== '0' && process.platform === 'linux';
/** Hosted code is bundled; tenant images must advertise support through a status probe. */
export function hostedNativeWebSearchSupported(userId: string, provider: CliProvider): boolean {
  return serverLoginAvailable() && (!isTenant || isolatedNativeWebSearchSupported(userId, provider));
}
export const emptyCliProviders = (): CliProviders => ({
  codex: { installed: false, authenticated: false, subscription: false },
  claude: { installed: false, authenticated: false, subscription: false },
});
const statuses = new Map<string, CliProviders>();
const active = new Map<string, Set<AbortController>>();
const signingIn = new Set<string>();
const deleting = new Set<string>();
/** S22: the plan account profile key each running request uses (absent: today's profile). */
const requestAccount = new WeakMap<AbortController, string>();
/** S22: `${userId}\0${profileKey}` while that account's credentials are being removed. */
const deletingAccounts = new Set<string>();

export interface LoginHandle {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  cancel(): void;
  done: Promise<{ exitCode: number | null }>;
}
export interface RunnerOptions {
  tenantUserId?: string;
  /** S22 (multi_plan_accounts): the plan account's profile key. Absent: today's profile (the legacy account). */
  planAccount?: string;
  env: NodeJS.ProcessEnv;
  codexPath: string;
  claudePath: string;
  pythonPath?: string;
  fileCredentials?: boolean;
  statusTimeoutMs?: number;
  signal?: AbortSignal;
  onData?: (data: string) => void;
  onToolCall?: NativeToolHandler;
  /** The reply text so far while the CLI writes it (Claude Code partial messages). */
  onTextDelta?: (text: string) => void;
  /** Progress from a CLI that cannot stream reply text (Codex exec). */
  onProgress?: (status: string) => void;
  /** Native web searches are activity records, never Swarm action callbacks. */
  onSearch?: (search: NativeSearch) => void;
  /** tenant_stream on: Codex names each action in plain words (status keys mapped in cli/bridge.ts). */
  plainProgress?: boolean;
  /** tenant_stream on: the isolated tenant runner sends reply previews and progress before its result. */
  tenantStream?: boolean;
  cols?: number;
  rows?: number;
}
interface Runner {
  checkProviders(options: RunnerOptions): Promise<CliProviders>;
  readCatalog(params: unknown, options: RunnerOptions): Promise<unknown>;
  readUsage(params: unknown, options: RunnerOptions): Promise<unknown>;
  runGeneration(params: unknown, options: RunnerOptions): Promise<unknown>;
  startLogin(provider: CliProvider, options: RunnerOptions): Promise<LoginHandle>;
}
let runnerPromise: Promise<Runner> | undefined;
export function hostedRunner(): Promise<Runner> {
  if (isTenant) return Promise.resolve(isolatedRunner);
  return runnerPromise ??= import(new URL('../../../companion/cli-bridge.mjs', import.meta.url).href) as Promise<Runner>;
}

function executable(pkg: string, command: string, override: string | undefined): string {
  if (override) return path.resolve(override);
  const manifestPath = require.resolve(`${pkg}/package.json`);
  const manifest = require(manifestPath);
  return path.resolve(path.dirname(manifestPath), manifest.bin[command]);
}

export function profilePath(userId: string): string {
  const root = process.env.CLI_PROFILES_DIR || path.join(path.dirname(env.dbPath), 'cli-profiles');
  return path.resolve(root, sha256(userId));
}

/**
 * The plan account a request names (params.account, set by cliRequest with multi_plan_accounts on). undefined: the
 * legacy profile. A malformed key fails closed instead of running on another profile.
 */
export function requestPlanAccount(params: unknown): string | undefined {
  const key = (params as { account?: unknown } | null | undefined)?.account;
  if (key === undefined || key === null || key === LEGACY_PROFILE_KEY) return undefined;
  if (typeof key !== 'string' || !PROFILE_KEY.test(key)) throw new Error('This plan account is not available. Choose another account to continue. No other account was used.');
  return key;
}

/**
 * One credential home per account, never the server process's home or another user's CLI state. With a plan account
 * key (S22) the home is profilePath(userId)/accounts/<key>, so a run for that plan account never sees another's files.
 * The legacy account keeps today's home (profilePath itself), which contains accounts/: a legacy run is not walled off
 * from the same person's other plan accounts (never another person's).
 */
export async function hostedOptions(userId: string, planAccount?: string): Promise<RunnerOptions> {
  assertLegacyWorkOpen(userId);
  assertTenant(userId);
  if (!serverLoginAvailable()) throw new Error('Server CLI login is disabled on this server. Open Settings > Models & access and use Connect your computer, or ask the server owner to enable server login.');
  if (!db.prepare('SELECT 1 FROM users WHERE id=?').get(userId)) throw new Error('Account no longer exists.');
  if (deleting.has(userId)) throw new Error('This CLI profile is being disconnected. Please try again shortly.');
  if (planAccount !== undefined && (!PROFILE_KEY.test(planAccount) || planAccount === LEGACY_PROFILE_KEY)) throw new Error('This plan account is not available. Choose another account to continue. No other account was used.');
  if (planAccount && deletingAccounts.has(`${userId}\0${planAccount}`)) throw new Error('This plan account is being signed out. Please try again shortly.');
  if (isTenant) return { tenantUserId: userId, env: {}, codexPath: '', claudePath: '', ...(planAccount ? { planAccount } : {}) };
  const root = profilePath(userId);
  const home = planAccount ? accountProfileDir(root, planAccount) : root;
  await fs.mkdir(path.dirname(root), { recursive: true, mode: 0o700 });
  if (planAccount) for (const dir of [root, path.join(root, 'accounts')]) { await fs.mkdir(dir, { recursive: true, mode: 0o700 }); await fs.chmod(dir, 0o700); }
  for (const dir of [home, ...['.codex', '.claude', '.config', '.cache', '.local/share', '.local/state'].map((p) => path.join(home, p))]) {
    assertLegacyWorkOpen(userId);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.chmod(dir, 0o700);
  }
  // A fresh environment prevents server keys, proxies, profiles and host credentials leaking into any CLI.
  return {
    env: {
      PATH: process.env.PATH, HOME: home, USERPROFILE: home, USER: 'swarm-cli', LOGNAME: 'swarm-cli',
      LANG: 'C.UTF-8', CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
      XDG_CONFIG_HOME: path.join(home, '.config'), XDG_CACHE_HOME: path.join(home, '.cache'),
      XDG_DATA_HOME: path.join(home, '.local/share'), XDG_STATE_HOME: path.join(home, '.local/state'),
    },
    codexPath: executable('@openai/codex', 'codex', process.env.SWARM_CLI_CODEX_PATH),
    claudePath: executable('@anthropic-ai/claude-code', 'claude', process.env.SWARM_CLI_CLAUDE_PATH),
    ...(process.env.SWARM_CLI_PYTHON_PATH ? { pythonPath: process.env.SWARM_CLI_PYTHON_PATH } : {}),
    fileCredentials: true,
  };
}

export const hostedStatus = (userId: string) => ({ connected: statuses.has(userId) && serverLoginAvailable(), providers: statuses.get(userId) ?? emptyCliProviders() });
export const setHostedSigningIn = (userId: string, value: boolean) => { if (value) signingIn.add(userId); else signingIn.delete(userId); };

async function job<T>(userId: string, signal: AbortSignal | undefined, fn: (options: RunnerOptions) => Promise<T>, planAccount?: string): Promise<T> {
  return withLegacyWork(userId, () => admittedJob(userId, signal, fn, planAccount));
}

async function admittedJob<T>(userId: string, signal: AbortSignal | undefined, fn: (options: RunnerOptions) => Promise<T>, planAccount?: string): Promise<T> {
  if (signal?.aborted) throw new Error('CLI request cancelled.');
  const jobs = active.get(userId) ?? new Set<AbortController>();
  const controller = new AbortController();
  // Track every request for cancellation; subscription work has no app-level slot limit.
  active.set(userId, jobs); jobs.add(controller);
  if (planAccount) requestAccount.set(controller, planAccount);
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const options = await hostedOptions(userId, planAccount);
    assertLegacyWorkOpen(userId);
    if (controller.signal.aborted) throw new Error('CLI request cancelled.');
    return await fn({ ...options, signal: controller.signal });
  } finally {
    signal?.removeEventListener('abort', abort);
    jobs.delete(controller);
    if (!jobs.size) active.delete(userId);
  }
}

export async function refreshHosted(userId: string, signal?: AbortSignal, statusTimeoutMs?: number): Promise<CliProviders> {
  const providers = await job(userId, signal, async (opts) => {
    const runner = await hostedRunner(); assertLegacyWorkOpen(userId);
    if (opts.signal?.aborted) throw new Error('CLI request cancelled.');
    return runner.checkProviders({ ...opts, statusTimeoutMs });
  });
  if (!signal?.aborted && !legacyWorkHeld(userId) && !deleting.has(userId) && db.prepare('SELECT 1 FROM users WHERE id=?').get(userId)) {
    statuses.set(userId, providers);
    savePlanStatus(userId, providers);
    invalidateSignedOutCliCatalogs(userId, 'server', providers);
  }
  return providers;
}

export async function hostedGenerate(userId: string, params: unknown, signal?: AbortSignal, onToolCall?: NativeToolHandler, onEvent?: CliStreamHandler) {
  if (hasNativeTools(params) && !onToolCall) throw new Error('Native CLI tool callback is unavailable.');
  if (signingIn.has(userId)) throw new Error('CLI sign-in is in progress. Finish or cancel it before starting a model request.');
  const planAccount = requestPlanAccount(params);
  return job(userId, signal, async (opts) => {
    const runner = await hostedRunner(); assertLegacyWorkOpen(userId);
    if (opts.signal?.aborted) throw new Error('CLI request cancelled.');
    const callbacks = new ToolCallbacks(params, onToolCall);
    const close = () => callbacks.close();
    opts.signal?.addEventListener('abort', close, { once: true });
    try { return await runner.runGeneration(params, { ...opts, ...(onToolCall ? { onToolCall: call => callbacks.run(call) } : {}), ...streamOptions(onEvent, userId) }); }
    finally { callbacks.close(); opts.signal?.removeEventListener('abort', close); }
  }, planAccount);
}

export async function hostedCatalog(userId: string, params: unknown, signal?: AbortSignal) {
  if (signingIn.has(userId)) throw new Error('Finish CLI sign-in before refreshing models.');
  return job(userId, signal, async opts => (await hostedRunner()).readCatalog(params, opts));
}

/** Plan usage read through the hosted profile's signed-in CLI; no prompt or turn. */
export async function hostedUsage(userId: string, params: unknown, signal?: AbortSignal) {
  if (signingIn.has(userId)) throw new Error('Finish CLI sign-in before reading usage.');
  return job(userId, signal, async opts => (await hostedRunner()).readUsage(params, opts));
}

export function stopHostedJobs(userId: string) {
  for (const controller of active.get(userId) ?? []) controller.abort();
}

/** S22: true while a request runs on this plan account's profile (legacy: a request on today's profile). */
export function hostedAccountBusy(userId: string, profileKey: string): boolean {
  const key = profileKey === LEGACY_PROFILE_KEY ? undefined : profileKey;
  return [...active.get(userId) ?? []].some(controller => requestAccount.get(controller) === key);
}

/** S22: a status check of one plan account's own profile (not the legacy profile's cached status). */
export async function refreshHostedAccount(userId: string, profileKey: string, signal?: AbortSignal, statusTimeoutMs?: number): Promise<CliProviders> {
  const planAccount = profileKey === LEGACY_PROFILE_KEY ? undefined : profileKey;
  if (!planAccount) return refreshHosted(userId, signal, statusTimeoutMs);
  return job(userId, signal, async (opts) => {
    const runner = await hostedRunner(); assertLegacyWorkOpen(userId);
    if (opts.signal?.aborted) throw new Error('CLI request cancelled.');
    return runner.checkProviders({ ...opts, statusTimeoutMs });
  }, planAccount);
}

/**
 * S22 (PAR-47): removes one plan account's credentials after its own requests stopped. Other accounts' requests and
 * files are untouched. The legacy account removes only its provider's files in today's profile.
 */
export async function deleteHostedAccountProfile(userId: string, account: Pick<PlanAccount, 'profileKey' | 'provider'>) {
  const legacy = account.profileKey === LEGACY_PROFILE_KEY;
  const mark = `${userId}\0${account.profileKey}`;
  deletingAccounts.add(mark);
  try {
    const mine = () => [...active.get(userId) ?? []].filter(controller => requestAccount.get(controller) === (legacy ? undefined : account.profileKey));
    for (const controller of mine()) controller.abort();
    for (let i = 0; mine().length && i < 100; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    if (mine().length) throw new Error('A CLI request is still stopping. Please try again shortly.');
    if (legacy) { statuses.delete(userId); clearPlanStatus(userId); }
    if (isTenant) await isolatedRunner.deleteAccountProfile({ tenantUserId: userId, env: {}, codexPath: '', claudePath: '' }, account.provider, account.profileKey);
    else await deleteAccountProfile(profilePath(userId), account);
  } finally { deletingAccounts.delete(mark); }
}

export async function stopHostedJobsAndWait(userId: string) {
  stopHostedJobs(userId);
  for (let i = 0; active.get(userId)?.size && i < 100; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  if (active.get(userId)?.size) throw new Error('A CLI request is still stopping. Please try again shortly.');
}

export async function deleteHostedProfile(userId: string) {
  deleting.add(userId);
  try {
    statuses.delete(userId);
    clearPlanStatus(userId);
    // Cancellation stops child processes asynchronously; wait before removing credentials.
    await stopHostedJobsAndWait(userId);
    if (isTenant) await isolatedRunner.deleteProfiles({ tenantUserId: userId, env: {}, codexPath: '', claudePath: '' });
    else await fs.rm(profilePath(userId), { recursive: true, force: true });
    // S22: the reset removed every plan account's profile folder too; their rows say so (none exist with the flag off).
    markServerAccountsSignedOut(userId);
    statuses.delete(userId);
  } finally { deleting.delete(userId); }
}

process.once('exit', () => { for (const userId of active.keys()) stopHostedJobs(userId); });
