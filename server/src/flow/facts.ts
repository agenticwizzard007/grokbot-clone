import { hash } from 'node:crypto';
import { redactText } from '../activity/redact.js';
import type { FlowNode } from './model-types.js';

export const parse = <T>(raw: string | null | undefined, fallback: T): T => { try { const value = raw ? JSON.parse(raw) : fallback; return (value == null || Array.isArray(fallback) && !Array.isArray(value)) ? fallback : value; } catch { return fallback; } };
/** Only public display facts leave this boundary. Never expose payloads, URLs or connection identifiers. */
// Flow reads repeat the same labels every poll. Redaction is pure, so short results are memoized.
// Keys are hashes, and long inputs are never kept, so the memo stays small.
const memo = new Map<string, string>();
const MEMO_ENTRIES = 4000, MEMO_MAX_INPUT = 512;
export function safeText(value: string, limit = 240): string {
  if (typeof value !== 'string' || value.length > MEMO_MAX_INPUT) return redactedText(value, limit);
  const key = `${limit}:${hash('sha256', value, 'base64')}`, hit = memo.get(key);
  if (hit !== undefined) return hit;
  if (memo.size >= MEMO_ENTRIES) memo.clear();
  const result = redactedText(value, limit);
  memo.set(key, result);
  return result;
}
/** Test hook: entries currently memoized. */
export const safeTextMemoSize = () => memo.size;
function redactedText(value: string, limit: number): string {
  const clean = redactText(value).replace(/\b(?:connectedAccountId|connected_account_id|connection[_ -]?id)["']?\s*[:=]\s*["']?[^\s,"'}]+/gi, 'connection: [redacted]')
    .replace(/\b(?:ca|con|conn)_[A-Za-z0-9_-]+\b/g, '[redacted]').replace(/[\u2013\u2014]/g, ', ').replace(/\s+/g, ' ').trim();
  if (clean.length <= limit) return clean;
  const end = clean.slice(0, limit - 1).lastIndexOf(' ');
  return `${clean.slice(0, end > 0 ? end : limit - 1).trim()}…`;
}
export const liveState = (status?: string | null): FlowNode['state'] =>
  ['running', 'sending', 'admitted'].includes(status ?? '') ? 'running' :
  ['error', 'failed'].includes(status ?? '') ? 'error' :
  ['paused', 'cancelled', 'off', 'disabled', 'archived', 'suspended'].includes(status ?? '') ? 'paused' :
  ['waiting', 'queued', 'pending', 'unknown', 'uncertain', 'missed', 'skipped', 'awaiting-approval', 'pending_approval', 'awaiting_approval'].includes(status ?? '') ? 'attention' : 'ok';
export function runtime(row?: { status?: string; state?: string; error?: string | null; created_at?: number; started_at?: number | null; finished_at?: number | null }): Partial<FlowNode> {
  return row ? { state: liveState(row.status ?? row.state), lastRun: row.started_at ?? row.created_at ?? null, lastStatus: row.status ?? row.state, lastError: row.error ? safeText(row.error, 160) : null } : {};
}
