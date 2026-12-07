/**
 * Feature flags with a log-only mode, plus gate observations (MPR-32.1, 32.2, 32.3).
 *
 * A flag is 'off' (behavior equals main), 'log' (the new gate only records what it
 * would have decided) or 'on' (the gate acts). Resolution, first match wins:
 *   1. per-account override row in feature_overrides,
 *   2. env SWARM_FLAG_<NAME>, one of off|log|on,
 *   3. the coded default in FLAGS.
 * Per-kind stop gate flags (stop_gates_<kind>) resolve the same way and then fall
 * back to stop_gates. Overrides are read on every call, so they apply without restart.
 */
import type { Statement } from 'better-sqlite3';
import { db, now } from '../db.js';
import { isTenant, production, tenantId, assertTenant } from '../deployment.js';
import { newId } from './ids.js';
import { redactText, redactValue } from '../activity/redact.js';

import { REGISTERED_FLAG_NAMES, type FlagMode } from './flag-metadata.js';
export { FLAG_MODES, type FlagMode } from './flag-metadata.js';

// Support release retains prior defaults. The final activation commit promotes this to on.
const PRODUCT_DEFAULT: FlagMode = 'off';
export const FLAGS: Readonly<Record<string, FlagMode>> = Object.freeze(Object.fromEntries(
  REGISTERED_FLAG_NAMES.map(name => [name, (name === 'boot' ? 'on' : PRODUCT_DEFAULT) as FlagMode]),
));

/** Owner of process level observations (boot reasons). Not an account; never has overrides. */
export const SYSTEM_USER_ID = '__system__';

export type KnownFlag = keyof typeof FLAGS;
/** Per-kind stop gate flag, for example stop_gates_unverified_claim. */
export type StopGateFlag = `stop_gates_${string}`;
export type FlagName = KnownFlag | StopGateFlag;

const STOP_GATE_PREFIX = 'stop_gates_';
const KIND = /^[a-z0-9][a-z0-9_]{0,63}$/;
const OBSERVATION_DETAIL_MAX = 4096;
const OBSERVATION_RETENTION_MS = 30 * 24 * 3600_000;
const PRUNE_EVERY_MS = 24 * 3600_000;

const isMode = (v: unknown): v is FlagMode => v === 'off' || v === 'log' || v === 'on';
const isKnown = (name: string): name is KnownFlag => Object.prototype.hasOwnProperty.call(FLAGS, name);
const isStopGateKind = (name: string) => name.startsWith(STOP_GATE_PREFIX) && KIND.test(name.slice(STOP_GATE_PREFIX.length));

/** True for a registered flag or a well formed stop_gates_<kind>. */
export function isFlagName(name: string): name is FlagName {
  return isKnown(name) || isStopGateKind(name);
}

function unknownFlag(name: string): FlagMode {
  if (!production) throw new Error(`Unknown feature flag: ${name}`);
  return 'off';
}

let overrideStmt: Statement<[string, string], { mode: string }> | undefined;
/** The override row for this account, or undefined. Never throws (a closed db means no override). */
function overrideFor(name: string, userId?: string): FlagMode | undefined {
  // A tenant process only ever holds its own account; anything else has no override.
  if (!userId || userId === SYSTEM_USER_ID || (isTenant && userId !== tenantId)) return undefined;
  try {
    if (!db.open) return undefined;
    overrideStmt ??= db.prepare<[string, string], { mode: string }>('SELECT mode FROM feature_overrides WHERE user_id=? AND flag=?');
    const mode = overrideStmt.get(userId, name)?.mode;
    return isMode(mode) ? mode : undefined;
  } catch {
    return undefined;
  }
}

const warnedEnv = new Set<string>();
function envFor(name: string): FlagMode | undefined {
  const key = `SWARM_FLAG_${name.toUpperCase()}`;
  const raw = process.env[key];
  if (raw === undefined || raw === '') return undefined;
  const value = raw.trim().toLowerCase();
  if (isMode(value)) return value;
  if (!warnedEnv.has(`${key}=${raw}`)) {
    warnedEnv.add(`${key}=${raw}`);
    console.warn(`[flags] ignoring ${key}: expected off, log or on`);
  }
  return undefined;
}

/** Resolved mode of a flag for an account (or the server wide mode when no account is given). */
export function flagMode(name: FlagName, userId?: string): FlagMode {
  if (isKnown(name)) return overrideFor(name, userId) ?? envFor(name) ?? FLAGS[name];
  if (isStopGateKind(name)) return overrideFor(name, userId) ?? envFor(name) ?? flagMode('stop_gates', userId);
  return unknownFlag(name);
}

/** Trusted diagnostics: only normalized modes, never raw environment values. */
export type FlagState = { name: string; default: FlagMode; environment: FlagMode | null; environmentInvalid: boolean;
  account: FlagMode | null; effective: FlagMode; resolvedFrom: string; inherited: FlagState | null };
export function flagState(name: FlagName, userId?: string): FlagState {
  if (!isFlagName(name)) throw new Error('Unknown feature flag');
  const account = overrideFor(name, userId) ?? null;
  const environment = envFor(name) ?? null;
  const inherited = isStopGateKind(name) ? flagState('stop_gates', userId) : null;
  return { name, default: isKnown(name) ? FLAGS[name] : FLAGS.stop_gates,
    environment, environmentInvalid: !!process.env[`SWARM_FLAG_${name.toUpperCase()}`] && environment === null,
    account, effective: flagMode(name, userId),
    resolvedFrom: account !== null ? 'account_override' : environment !== null ? 'process_environment' : inherited ? 'inherited_stop_gates' : 'coded_default',
    inherited };
}

export const isOn = (name: FlagName, userId?: string) => flagMode(name, userId) === 'on';
export const isLogOrOn = (name: FlagName, userId?: string) => flagMode(name, userId) !== 'off';

/** Server only: set (or with null, remove) an account's override. There is no HTTP route for this. */
export function setOverride(userId: string, flag: FlagName, mode: FlagMode | null): void {
  assertTenant(userId);
  if (!isFlagName(flag)) { unknownFlag(flag); return; }
  if (mode === null) {
    db.prepare('DELETE FROM feature_overrides WHERE user_id=? AND flag=?').run(userId, flag);
    return;
  }
  if (!isMode(mode)) throw new Error(`Invalid flag mode: ${String(mode)}`);
  db.prepare(`INSERT INTO feature_overrides(user_id,flag,mode,updated_at) VALUES (?,?,?,?)
    ON CONFLICT(user_id,flag) DO UPDATE SET mode=excluded.mode,updated_at=excluded.updated_at`).run(userId, flag, mode, now());
}

export type Observation = {
  flag: FlagName;
  kind: string;
  decision: string;
  userId: string;
  botId?: string | null;
  jobId?: string | null;
  detail?: unknown;
  /** Mode to record when the caller resolved a narrower flag (stop_gates_<kind>); defaults to the flag's own mode. */
  mode?: FlagMode;
};

function capBytes(text: string, max: number): string {
  if (Buffer.byteLength(text, 'utf8') <= max) return text;
  const marker = '...[truncated]';
  let out = Buffer.from(text, 'utf8').subarray(0, max - Buffer.byteLength(marker)).toString('utf8');
  // A cut multibyte character decodes to U+FFFD; drop it and re-check the budget.
  while (out.endsWith('�') || Buffer.byteLength(out + marker, 'utf8') > max) out = out.slice(0, -1);
  return out + marker;
}

function serializeDetail(detail: unknown): string | null {
  if (detail === undefined || detail === null) return null;
  const text = typeof detail === 'string' ? redactText(detail) : JSON.stringify(redactValue(detail)) ?? null;
  return text === null ? null : capBytes(text, OBSERVATION_DETAIL_MAX);
}

/** Records one gate observation. Never throws into the caller. Returns the row id, or null when nothing was written. */
export function observe(o: Observation): string | null {
  try {
    if (o.userId !== SYSTEM_USER_ID) assertTenant(o.userId);
    const mode = o.mode && isMode(o.mode) ? o.mode : flagMode(o.flag, o.userId);
    const id = newId('gob');
    db.prepare(`INSERT INTO gate_observations(id,user_id,bot_id,job_id,flag,kind,mode,decision,detail,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(id, o.userId, o.botId ?? null, o.jobId ?? null, o.flag, String(o.kind), mode, String(o.decision), serializeDetail(o.detail), now());
    return id;
  } catch (e) {
    console.warn('[flags] observation not recorded:', (e as Error)?.message ?? String(e));
    return null;
  }
}

/** Deletes observations older than 30 days. Returns the number of rows removed. */
export function pruneObservations(time = now()): number {
  return db.prepare('DELETE FROM gate_observations WHERE created_at < ?').run(time - OBSERVATION_RETENTION_MS).changes;
}

let lastPruneAt: number | undefined;
/** Called from tickProactive: prunes at most once per 24 h and never throws. Returns true when a prune ran. */
export function maybePruneObservations(time = now()): boolean {
  if (lastPruneAt !== undefined && time - lastPruneAt < PRUNE_EVERY_MS) return false;
  lastPruneAt = time;
  try {
    pruneObservations(time);
  } catch (e) {
    console.warn('[flags] observation prune failed:', (e as Error)?.message ?? String(e));
  }
  return true;
}
