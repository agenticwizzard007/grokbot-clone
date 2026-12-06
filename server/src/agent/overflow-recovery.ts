/**
 * Context overflow recovery (PRD MPR-35.3, flag overflow_recovery, slice S19).
 *
 * When the provider (an API model or a plan CLI) rejects a model call because the input is too large,
 * the turn forces one compaction of the stored history, sends the retry with any giant tool result of
 * the current turn shortened and images older than 2 turns dropped, and calls the model once more.
 * Stored history keeps every tool result in full: shortening applies to what is sent only.
 *
 * It rides on S2's model call wrapper (withTurnRetry's `recover` hook), so only the model call is
 * retried, and only when nothing from that call reached the person and no tool call from it was
 * processed (MPR-06.2). A tool call is never dispatched twice.
 *
 * Modes: off = no decision at all (main behavior); log = record would_recover, act as main;
 * on = recover, and end with B13.2 when the retry is still too large.
 */
import { classifyFailure } from '../lib/failure-cause.js';
import { flagMode, observe } from '../lib/flags.js';
import { loadHistory } from '../store.js';
import { maybeCompact } from './memory.js';
import { TurnRetryEnd, type AttemptFacts } from './turn-retry.js';

/** B13.1, the activity line while the forced compaction runs. */
export const OVERFLOW_RETRYING = 'This chat got too long for the model. Summarizing older messages and trying again.';
/** B13.2, the final notice when the retry is still too large. */
export const overflowGaveUp = (modelName: string) =>
  `This chat is too long for ${modelName.trim() || 'this model'}, even after summarizing. Start a new chat, or switch this bot to a model with a larger context window.`;
/** Notice code for B13.2: the client renders "New chat" and "Switch model" with it. */
export const CONTEXT_OVERFLOW = 'context-overflow' as const;

/** A current-turn tool result over this size is shortened for the retry. */
export const GIANT_TOOL_RESULT_BYTES = 16 * 1024;
export const SHORTENED_HEAD_BYTES = 3 * 1024;
export const SHORTENED_TAIL_BYTES = 1024;
/** Images in turns older than this many recent turns are dropped for the retry. */
export const KEEP_IMAGE_TURNS = 2;
export const OLDER_IMAGE_TEXT = '[older image omitted to fit the model context]';

export interface OverflowScope {
  userId: string;
  botId: string;
  jobId?: string | null;
  provider?: string;
  billing?: 'plan' | 'api';
  signal: AbortSignal;
  /** Sets the live activity line (B13.1). */
  onRecover: (detail: string) => void;
  /** Marks the turn so later model calls send shortened input (shrinkForRetry). */
  shrink: () => void;
  /** The model's display name for B13.2. */
  modelName: () => string;
}

/**
 * True when a model call failed because its input was too large: the shared classifier's
 * context_overflow, or a plan CLI error the bridge marked (CLI messages stay generic on the wire).
 */
export function isContextOverflow(error: unknown, facts: Pick<OverflowScope, 'provider' | 'billing'> & Partial<AttemptFacts> = {}): boolean {
  try {
    if ((error as { contextOverflow?: unknown } | null)?.contextOverflow === true) return true;
    return classifyFailure(error, { streamedText: facts.streamedText, toolDispatched: facts.toolCall, provider: facts.provider, billing: facts.billing }).cause === 'context_overflow';
  } catch { return false; }
}

/**
 * The recovery hook for one model call (pass it as withTurnRetry's `recover`). Resolves true when the
 * call should run once more, false to keep main behavior; throws B13.2 when a recovered call overflows
 * again. Create one per model call: it recovers at most once.
 */
export function overflowRecovery(scope: OverflowScope): (error: unknown, facts: AttemptFacts) => Promise<boolean> {
  let recovered = false;
  return async (error, facts) => {
    const mode = flagMode('overflow_recovery', scope.userId);
    if (mode === 'off' || scope.signal.aborted) return false;
    if (!isContextOverflow(error, { ...facts, provider: scope.provider, billing: scope.billing })) return false;
    // MPR-06.2: a call that processed a tool call, or showed reply text, is never sent again.
    if (facts.toolCall || facts.streamedText) return false;
    const record = (decision: 'would_recover' | 'recovered' | 'gave_up', detail: Record<string, unknown> = {}) =>
      observe({ flag: 'overflow_recovery', kind: 'context_overflow', decision, userId: scope.userId, botId: scope.botId, jobId: scope.jobId ?? null, detail: { provider: scope.provider, ...detail } });
    if (mode === 'log') { record('would_recover'); return false; }
    if (recovered) {
      record('gave_up', { attempts: 2 });
      throw new TurnRetryEnd(overflowGaveUp(scope.modelName()), 'overflow', error);
    }
    recovered = true;
    scope.onRecover(OVERFLOW_RETRYING);
    const before = loadHistory(scope.botId);
    const after = await maybeCompact(scope.botId, before, { force: true, signal: scope.signal });
    scope.signal.throwIfAborted();
    scope.shrink();
    record('recovered', { compacted: after !== before, itemsBefore: before.length, itemsAfter: after.length });
    return true;
  };
}

// ---------------------------------------------------------------------------
// Input shrinking for the retry. Pure: it never changes stored history.
// ---------------------------------------------------------------------------

/** A person's message (or a compaction summary), not a tool result: where a turn starts. */
const isTurnStart = (item: any) => item?.role === 'user' && item?.type !== 'function_call_output';

/** Cuts a UTF-8 string to at most `bytes` from the start or the end, never splitting a character. */
function cutBytes(text: string, bytes: number, from: 'start' | 'end'): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= bytes) return text;
  let out = (from === 'start' ? buf.subarray(0, bytes) : buf.subarray(buf.length - bytes)).toString('utf8');
  // A cut multibyte character decodes to U+FFFD at the cut edge.
  out = from === 'start' ? out.replace(/�+$/, '') : out.replace(/^�+/, '');
  return out;
}

/** The first 3 KB and last 1 KB of a giant text, with "[shortened: <n> KB]" in between. */
export function shortenText(text: string): string {
  const size = Buffer.byteLength(text, 'utf8');
  if (size <= GIANT_TOOL_RESULT_BYTES) return text;
  const head = cutBytes(text, SHORTENED_HEAD_BYTES, 'start');
  const tail = cutBytes(text, SHORTENED_TAIL_BYTES, 'end');
  const removed = size - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(tail, 'utf8');
  return `${head}\n[shortened: ${Math.ceil(removed / 1024)} KB]\n${tail}`;
}

/** The output with giant text shortened, or the same value when nothing was shortened. */
function shortenOutput(output: any): any {
  if (typeof output === 'string') return shortenText(output);
  if (!Array.isArray(output)) return output;
  let changed = false;
  const parts = output.map(part => {
    if (part?.type !== 'input_text' || typeof part.text !== 'string') return part;
    const text = shortenText(part.text);
    if (text === part.text) return part;
    changed = true;
    return { ...part, text };
  });
  return changed ? parts : output;
}

function withoutImages(content: any): any {
  if (!Array.isArray(content) || !content.some(c => c?.type === 'input_image')) return content;
  return content.map(c => c?.type === 'input_image' ? { type: 'input_text', text: OLDER_IMAGE_TEXT } : c);
}

/**
 * History items to send on an overflow retry: tool results of the current turn over 16 KB keep their
 * first 3 KB and last 1 KB, and images in turns older than the last 2 are replaced by a short note.
 * Returns a new array; the input array and its items are not modified.
 */
export function shrinkForRetry(items: any[]): any[] {
  const starts: number[] = [];
  items.forEach((item, i) => { if (isTurnStart(item)) starts.push(i); });
  const current = starts.length ? starts[starts.length - 1] : -1;
  const imageCut = starts.length > KEEP_IMAGE_TURNS ? starts[starts.length - KEEP_IMAGE_TURNS] : 0;
  return items.map((item, i) => {
    let next = item;
    if (i < imageCut) {
      if (item?.type === 'function_call_output') { const output = withoutImages(item.output); if (output !== item.output) next = { ...item, output }; }
      else if (item?.role === 'user') { const content = withoutImages(item.content); if (content !== item.content) next = { ...item, content }; }
    }
    if (i > current && next?.type === 'function_call_output') {
      const output = shortenOutput(next.output);
      if (output !== next.output) next = { ...next, output };
    }
    return next;
  });
}
