import { db } from '../db.js';
import type { CliProvider, CliRuntime } from './store.js';

/**
 * The last real plan-usage reading per account, runner and provider. A restart, or a later read that
 * fails, keeps it; how current it is comes from its observation time, never from this process's age.
 * Sign-out, sign-in and disconnect remove it with the catalog (see catalog.ts clearCatalogEntry).
 */
db.exec(`CREATE TABLE IF NOT EXISTS cli_usage_history (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  runtime TEXT NOT NULL,
  provider TEXT NOT NULL,
  checked_at INTEGER NOT NULL,
  plan TEXT,
  windows TEXT NOT NULL,
  PRIMARY KEY (user_id, runtime, provider)
)`);

export type CliUsageKind = 'session' | 'weekly';
export interface CliUsageWindow { label: string; usedPercent: number; resetsAt: number | null; kind?: CliUsageKind }
export interface CliUsageObservation { checkedAt: number; plan: string | null; windows: CliUsageWindow[] }

/**
 * A reading is fresh for this long: Swarm re-reads after it, and the row shows its reset phrase. Afterwards the row
 * keeps the reading's figure with its age ("Last checked 40m ago") until CLI_USAGE_HOLD_MS; a plan's usage only
 * moves when it is used, and Swarm re-reads after every turn.
 */
export const CLI_USAGE_CURRENT_MS = 15 * 60_000;
/**
 * How long a real reading's figures stay on screen, with their age, when nothing newer arrives. Each window still
 * stops showing its figure at its own reset (it then shows its reset state). Afterwards: "Awaiting update".
 */
export const CLI_USAGE_HOLD_MS = 24 * 60 * 60_000;

const LABELS: [RegExp, string, CliUsageKind][] = [
  [/^(?:five[ _]hour|5[ -]?hour(?: session)?|session(?: limit)?|current session)$/i, 'Session limit', 'session'],
  [/^(?:seven[ _]day|weekly(?: limit)?|current week(?: \(all models\))?)$/i, 'Weekly limit', 'weekly'],
  [/^seven[ _]day[ _]sonnet$/i, 'Weekly limit · Sonnet', 'weekly'],
  [/^seven[ _]day[ _]opus$/i, 'Weekly limit · Opus', 'weekly'],
];

/** Older computer bridges send Claude's raw window keys ("five hour", "seven day"). */
export function normalizeUsageWindow(window: CliUsageWindow): CliUsageWindow {
  const match = LABELS.find(([pattern]) => pattern.test(window.label.trim()));
  if (!match) return window;
  return { ...window, label: match[1], kind: window.kind ?? match[2] };
}

const cache = new Map<string, CliUsageObservation | null>();
const key = (userId: string, runtime: CliRuntime, provider: CliProvider) => `${userId}:${runtime}:${provider}`;

export function usageObservation(userId: string, runtime: CliRuntime, provider: CliProvider): CliUsageObservation | null {
  const id = key(userId, runtime, provider);
  if (cache.has(id)) return cache.get(id)!;
  const row = db.prepare('SELECT checked_at, plan, windows FROM cli_usage_history WHERE user_id=? AND runtime=? AND provider=?')
    .get(userId, runtime, provider) as { checked_at: number; plan: string | null; windows: string } | undefined;
  let value: CliUsageObservation | null = null;
  if (row) {
    try {
      const windows = JSON.parse(row.windows) as CliUsageWindow[];
      if (Array.isArray(windows) && windows.length) value = { checkedAt: row.checked_at, plan: row.plan, windows };
    } catch { /* A damaged row is no reading. */ }
  }
  if (cache.size >= 500) cache.delete(cache.keys().next().value!);
  cache.set(id, value);
  return value;
}

/** Only a reading with at least one window replaces the previous one. */
export function saveUsageObservation(userId: string, runtime: CliRuntime, provider: CliProvider, observation: CliUsageObservation) {
  if (!observation.windows.length) return;
  const windows = observation.windows.map(normalizeUsageWindow);
  const value = { ...observation, windows };
  try {
    db.prepare(`INSERT INTO cli_usage_history(user_id,runtime,provider,checked_at,plan,windows) VALUES (?,?,?,?,?,?)
      ON CONFLICT(user_id,runtime,provider) DO UPDATE SET checked_at=excluded.checked_at, plan=excluded.plan, windows=excluded.windows`)
      .run(userId, runtime, provider, observation.checkedAt, observation.plan, JSON.stringify(windows));
  } catch { return; /* The account was deleted while the read was running. */ }
  cache.set(key(userId, runtime, provider), value);
}

export function clearUsageObservation(userId: string, runtime: CliRuntime, provider: CliProvider) {
  cache.delete(key(userId, runtime, provider));
  db.prepare('DELETE FROM cli_usage_history WHERE user_id=? AND runtime=? AND provider=?').run(userId, runtime, provider);
}

/** Tests: simulate a process restart. The database rows stay. */
export function forgetUsageObservationCache() { cache.clear(); }
