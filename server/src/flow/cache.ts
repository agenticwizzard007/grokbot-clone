import { readBotDefinition } from './read.js';
import { ensureFlowIndexes, hasTable } from './storage.js';
export { hasTable } from './storage.js';
import { db } from '../db.js';
import { hub } from '../lib/hub.js';
import { afterCommit, transactionWithEffects } from '../lib/commit-effects.js';
import { assertTenant } from '../deployment.js';
import { buildFlowModel, flowInputsHash, type FlowInputs } from './build.js';
import type { FlowModel } from './model-types.js';
import type { FlowSummaryInput } from '../handoffs/contracts.js';

// Only flow-owned storage is initialized here. HO-B owns the remaining handoff DDL.
db.exec(`CREATE TABLE IF NOT EXISTS bot_flow_cache (
 bot_id TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE, inputs_hash TEXT NOT NULL,
 model_json TEXT NOT NULL, version INTEGER NOT NULL, agent_steps_json TEXT, agent_steps_hash TEXT, updated_at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS flow_connection_snapshots (
 user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, snapshot TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS flow_refresh_requests (
 bot_id TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE, requested_at INTEGER NOT NULL);`);
export class FlowError extends Error {
  constructor(public code: string, message: string, public status: 404 | 409 | 422 | 429 | 503 = 422) { super(message); }
}
export function assertFlowEnabled(userId: string) {
  assertTenant(userId);
  if (process.env.HANDOFFS_DISABLED === '1' || (hasTable('handoff_user_settings') && (db.prepare('SELECT enabled FROM handoff_user_settings WHERE user_id=?').get(userId) as { enabled: number } | undefined)?.enabled === 0)) throw new FlowError('disabled', 'Agent flow is unavailable.', 503);
}
export function ownFlowBot(userId: string, botId: string) {
  assertFlowEnabled(userId);
  const bot = db.prepare('SELECT * FROM bots WHERE id=? AND user_id=?').get(botId, userId) as { id: string; name: string; instructions: string; avatar_shape: string; avatar_color: string; kind?: string; hidden?: number; suggestions_snapshot?: string } | undefined;
  if (!bot || bot.kind === 'room' || bot.hidden) throw new FlowError('not_found', 'Agent not found.', 404);
  return bot;
}
const parse = <T>(raw: string | undefined | null, fallback: T): T => { try { return raw ? JSON.parse(raw) : fallback; } catch { return fallback; } };

/** The connection reader already talks to providers. Its caller records only public display facts here.
 * This hook performs no provider IO and is never an authorization source. */
export function recordFlowConnections(userId: string, apps: FlowInputs['apps']) {
  assertTenant(userId);
  const snapshot = JSON.stringify(apps.map(a => ({ id: a.id, name: a.name, attention: !!a.attention })).sort((a,b) => a.id.localeCompare(b.id)));
  transactionWithEffects(() => {
    const previous = db.prepare('SELECT snapshot FROM flow_connection_snapshots WHERE user_id=?').get(userId) as { snapshot: string } | undefined;
    if (snapshot === previous?.snapshot) return;
    db.prepare('INSERT INTO flow_connection_snapshots VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET snapshot=excluded.snapshot').run(userId, snapshot);
    for (const bot of db.prepare('SELECT id FROM bots WHERE user_id=?').all(userId) as { id: string }[]) touchFlow(bot.id);
  });
}

/** All input readers are local and run inside the caller's single read transaction. */
export function readFlowInputs(userId: string, botId: string): FlowInputs {
  return readBotDefinition(userId, ownFlowBot(userId, botId));
}

export interface CacheRow { inputs_hash: string; model_json: string; version: number; agent_steps_json: string | null; agent_steps_hash: string | null }
const cacheRow = (botId: string) => db.prepare('SELECT * FROM bot_flow_cache WHERE bot_id=?').get(botId) as CacheRow | undefined;
const cachedModel = (row: CacheRow | undefined, hash: string): FlowModel | undefined => {
  if (row?.inputs_hash !== hash || !row.model_json) return undefined;
  const model = JSON.parse(row.model_json) as FlowModel;
  return model.v === 2 ? model : undefined;
};
/** A deferred (read) transaction: one consistent snapshot without taking the write lock. */
const readSnapshot = db.transaction((userId: string, botId: string) => {
  const input = readFlowInputs(userId, botId), hash = flowInputsHash(input);
  return { input, hash, cached: cachedModel(cacheRow(botId), hash) };
});
export function getFlow(userId: string, botId: string): FlowModel {
  ensureFlowIndexes();
  const { input, hash, cached } = readSnapshot.deferred(userId, botId);
  if (cached) return cached;
  // Write only when the fingerprint changed. Recheck under the write lock in case another writer won.
  return transactionWithEffects(() => {
    const current = cacheRow(botId), fresh = cachedModel(current, hash);
    if (fresh) return fresh;
    const model = buildFlowModel(input, { version: (current?.version ?? 0) + 1, generatedAt: Date.now(), summary: parse<FlowSummaryInput | undefined>(current?.agent_steps_json, undefined), summaryHash: current?.agent_steps_hash ?? undefined });
    db.prepare('INSERT INTO bot_flow_cache(bot_id,inputs_hash,model_json,version,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(bot_id) DO UPDATE SET inputs_hash=excluded.inputs_hash,model_json=excluded.model_json,version=excluded.version,updated_at=excluded.updated_at').run(botId, hash, JSON.stringify(model), model.version, model.generatedAt);
    afterCommit(() => hub.emit(userId, { type: 'flow', botId, version: model.version }));
    return model;
  });
}
const pending = new Map<string, ReturnType<typeof setTimeout>>();
/** Cancels debounced invalidations. Call before closing the database (tests, shutdown). */
export function clearFlowTimers() { for (const timer of pending.values()) clearTimeout(timer); pending.clear(); }
/** Writers may call this after a change; hash comparison remains the correctness boundary. */
export function touchFlow(botId: string) {
  clearTimeout(pending.get(botId));
  const timer = setTimeout(() => {
    pending.delete(botId);
    // The database may have closed while the timer waited (shutdown or test teardown).
    if (!db.open) return;
    const row = db.prepare('SELECT b.user_id,coalesce(c.version,0) version FROM bots b LEFT JOIN bot_flow_cache c ON c.bot_id=b.id WHERE b.id=?').get(botId) as { user_id: string; version: number } | undefined;
    // Something changed after the cached model was built, so clients need a version newer than it.
    if (row) hub.emit(row.user_id, { type: 'flow', botId, version: row.version + 1 });
  }, 500);
  timer.unref(); pending.set(botId, timer);
}
