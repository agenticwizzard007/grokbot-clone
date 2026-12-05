/**
 * One shared failure classifier (PRD MPR-03.1, MPR-03.2). Pure: no I/O, no db, no env.
 * It names why a model run failed, whether a fresh attempt could help, and when a plan or rate limit
 * resets. It only describes errors. Callers keep their own copy and retry rules.
 *
 * Reset parsing is the same code the CLI bridge carries (companion/limit-reset.mjs), so a reset read on
 * the user's computer and one read here from the same text always agree.
 */
import {
  limitEpoch, limitKind, limitWindow, parseCliReset as parseSharedReset, structuredLimitReset,
  type LimitReset, type LimitWindow,
} from '../../../companion/limit-reset.mjs';

export type FailureCause =
  | 'transient' | 'rate_limit' | 'usage_limit' | 'signed_out' | 'key_rejected' | 'credits' | 'context_overflow'
  | 'bad_request' | 'policy' | 'busy' | 'setup' | 'stalled' | 'cancelled' | 'unknown';
export type { LimitWindow };
export interface FailureFacts {
  /** Reply text already reached the user in this attempt. */
  streamedText?: boolean;
  /** A tool call was dispatched (or may have been) in this attempt. */
  toolDispatched?: boolean;
  provider?: 'claude' | 'codex' | 'openai' | 'openrouter' | string;
  billing?: 'plan' | 'api';
  now?: number;
  /** IANA zone of the computer running the CLI. Wall times without a zone name are read in it. */
  hostTimeZone?: string;
}
export interface FailureClass {
  cause: FailureCause;
  retryable: boolean;
  /** UTC ms. */
  resetsAt?: number;
  resetApprox?: boolean;
  window?: LimitWindow;
  provider?: string;
  ownerFixable: boolean;
  httpStatus?: number;
}

const OWNER_FIXABLE = new Set<FailureCause>(['signed_out', 'key_rejected', 'credits', 'setup', 'usage_limit']);
const TRANSIENT_STATUS = new Set([500, 502, 503, 504, 529]);
/** RunnerError codes from companion/cli-bridge.mjs. rate_limit is read separately (usage or rate). */
const RUNNER_CODES: Record<string, FailureCause> = {
  timeout: 'transient', auth: 'signed_out', policy: 'policy', cancelled: 'cancelled', native_stop: 'cancelled',
  unavailable: 'setup', configuration: 'setup', mcp_startup: 'setup', mcp_auth: 'setup', stdin: 'setup',
};
const INTERRUPTION_SOURCES = new Set(['user', 'voice', 'setup', 'conversation', 'workflow', 'system']);

const CREDITS = /insufficient[_ ](?:quota|credits|balance)|out of (?:api )?credits|credit balance is too low|(?:credit|balance)s? (?:is |are )?(?:too low|exhausted)|can only afford\s+[\d,]+|billing[_ ]hard[_ ]limit|(?:requires? more|not enough) credits/i;
const CONTEXT = /context[_ ]length[_ ]exceeded|maximum context length|context window (?:is )?(?:exceeded|full)|exceeds? the context window|prompt is too long|input is too long|too many tokens|request_too_large/i;
const SIGNED_OUT = /not (?:logged|signed) in|please (?:run \/login|log ?in|sign in)|run \/login|(?:sign|log) in again|login (?:required|expired)|session (?:has )?expired|\bunauthenticated\b|subscription authentication (?:failed|changed)|(?:oauth )?token (?:has )?expired|credentials? (?:have |has )?expired/i;
const KEY_REJECTED = /invalid[_ ]api[_ ]key|incorrect api key|invalid x-api-key|api key (?:is )?(?:invalid|not valid|revoked|expired)|no auth credentials found|invalid authentication/i;
const POLICY = /usage policy|content[_ ]policy|safety[_ ]policy|content[_ ]filter|flagged as potentially violating|declined this request/i;
const RATE_WORDS = /rate[_ -]?limit|too many requests|requests per (?:second|minute|min|hour|day)|tokens per min|\b[RT]PM\b|throttl/i;
const SUBSCRIPTION_RATE = /subscription rate limit reached/i;
const BUSY = /already (?:running|in progress)|still running|turn is active|is busy/i;
const SETUP = /not installed|command not found|spawn \S+ ENOENT|executable could not be started|cli executable|connect a subscription in settings|no model is connected yet/i;
const TRANSIENT = /overloaded|\bECONNRESET\b|\bETIMEDOUT\b|\bECONNREFUSED\b|\bEPIPE\b|\bEAI_AGAIN\b|\bENETUNREACH\b|\bUND_ERR_[A-Z_]+\b|socket hang up|fetch failed|network (?:error|connection)|connection (?:error|reset|closed)|\btimed out\b|internal server error|bad gateway|service unavailable|gateway time-?out|premature close/i;

interface ErrorFacts { name: string; text: string; codes: string[]; status?: number; source?: string; object?: any; retryAfterMs?: number }

const httpStatus = (value: unknown): number | undefined => {
  const n = typeof value === 'string' && /^\d{3}$/.test(value) ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) && n >= 400 && n <= 599 ? n : undefined;
};
function header(headers: any, name: string): string | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  try {
    const value = typeof headers.get === 'function' ? headers.get(name) : headers[name] ?? headers[name.toLowerCase()];
    return typeof value === 'string' ? value : undefined;
  } catch { return undefined; }
}

/** Message text, codes and an HTTP status from an error, its `error` body and its `cause` chain. */
function readError(err: unknown): ErrorFacts {
  const texts: string[] = [], codes: string[] = [];
  let status: number | undefined, retryAfterMs: number | undefined;
  const seen = new Set<unknown>();
  const visit = (value: any, depth: number) => {
    if (value === null || value === undefined || depth > 4 || seen.has(value)) return;
    if (typeof value === 'string') { texts.push(value); return; }
    if (typeof value === 'number') { status ??= httpStatus(value); return; }
    if (typeof value !== 'object') return;
    seen.add(value);
    try {
      if (typeof value.message === 'string') texts.push(value.message);
      for (const key of ['code', 'type', 'errno', 'reason']) {
        const code = value[key];
        if (typeof code === 'string' && code) codes.push(code);
        else if (key === 'code') status ??= httpStatus(code);
      }
      status ??= httpStatus(value.status) ?? httpStatus(value.statusCode) ?? httpStatus(value.response?.status);
      const after = header(value.headers, 'retry-after');
      if (retryAfterMs === undefined && after && /^\d+(?:\.\d+)?$/.test(after.trim())) retryAfterMs = Number(after) * 1000;
      if (value.error !== undefined) visit(value.error, depth + 1);
      if (value.cause !== undefined) visit(value.cause, depth + 1);
    } catch { /* a hostile getter never breaks classification */ }
  };
  visit(err, 0);
  if (err !== null && typeof err === 'object' && !texts.length) {
    try { const s = String(err); if (s && s !== '[object Object]') texts.push(s); } catch { /* ignore */ }
  }
  const text = texts.join(' \n ');
  // OpenAI SDK messages start with the status ("429 Rate limit reached"); CLIs print "API Error: 529".
  if (status === undefined) {
    const found = text.match(/^\s*(\d{3})\b/) ?? text.match(/\b(?:HTTP(?:\/[\d.]+)?|status(?: code)?|API Error:?)\s*:?\s*(\d{3})\b/i);
    status = httpStatus(found?.[1]);
  }
  const object = err !== null && typeof err === 'object' ? err as any : undefined;
  let name = '', source: string | undefined;
  try { name = typeof object?.name === 'string' ? object.name : ''; source = typeof object?.source === 'string' ? object.source : undefined; } catch { /* ignore */ }
  return { name, text, codes, status, source, object, retryAfterMs };
}

const subscriptionProvider = (provider?: string) => !!provider && /^(?:claude|codex)(?:-cli)?$/.test(provider);
function providerOf(facts: FailureFacts, e: ErrorFacts): string | undefined {
  if (facts.provider) return facts.provider.replace(/-cli$/, '');
  const named = e.text.match(/^\s*(Claude|Codex)\b/);
  return named ? named[1].toLowerCase() : undefined;
}

/** When a limit resets: the bridge's own fields first, then structured CLI values, then the message text. */
function limitReset(e: ErrorFacts, facts: FailureFacts, provider: string | undefined): LimitReset {
  const options = { provider, now: facts.now, hostTimeZone: facts.hostTimeZone };
  const own: LimitReset = {};
  try {
    const at = limitEpoch(e.object?.resetsAt);
    if (at !== undefined) { own.resetsAt = at; if (e.object?.resetApprox === true) own.approx = true; }
    if (['5h', 'weekly', 'daily', 'unknown'].includes(e.object?.window)) own.window = e.object.window;
  } catch { /* ignore */ }
  const found = [own, structuredLimitReset(e.object, options), structuredLimitReset(e.object?.error, options), parseSharedReset(e.text, options)];
  if (e.retryAfterMs !== undefined) found.push({ resetsAt: Math.round((facts.now ?? Date.now()) + e.retryAfterMs) });
  const timed = found.find(r => r.resetsAt !== undefined);
  const window = found.find(r => r.window && r.window !== 'unknown')?.window ?? 'unknown';
  return { ...(timed ? { resetsAt: timed.resetsAt, ...(timed.approx ? { approx: true } : {}) } : {}), window };
}
const isRejectedLimitEvent = (value: any) => {
  try {
    const info = value?.type === 'rate_limit_event' ? value.rate_limit_info : value;
    return info?.status === 'rejected' && (info.rateLimitType !== undefined || info.resetsAt !== undefined);
  } catch { return false; }
};

function classify(e: ErrorFacts, provider: string | undefined, facts: FailureFacts): { cause: FailureCause; reset?: LimitReset } {
  const { text, codes, status, name } = e;
  const code = (re: RegExp) => codes.some(c => re.test(c));
  const runnerCode = codes.find(c => Object.hasOwn(RUNNER_CODES, c) || c === 'rate_limit');
  const plan = facts.billing === 'plan' || subscriptionProvider(provider) || name === 'RunnerError';

  if (name === 'RunStalled' || code(/^stalled$/) || /\brun stalled\b|\bno progress for \d/i.test(text)) return { cause: 'stalled' };
  if (name === 'AbortError' || name === 'APIUserAbortError' || code(/^ABORT_ERR$/) || runnerCode === 'cancelled' || runnerCode === 'native_stop'
    || (e.source !== undefined && INTERRUPTION_SOURCES.has(e.source) && e.object instanceof Error)
    || /signal (?:is |was )?aborted|operation was aborted|request (?:was )?(?:cancelled|canceled|aborted)\b/i.test(text)) return { cause: 'cancelled' };
  if (runnerCode && runnerCode !== 'rate_limit') return { cause: RUNNER_CODES[runnerCode] };

  if (name === 'ApiCreditsError' || status === 402 || code(/^(?:insufficient_quota|insufficient_credits|billing_hard_limit_reached)$/) || CREDITS.test(text)) return { cause: 'credits' };
  if (status === 413 || code(/^(?:context_length_exceeded|request_too_large)$/) || CONTEXT.test(text)) return { cause: 'context_overflow' };
  if (SIGNED_OUT.test(text)) return { cause: 'signed_out' };
  if (code(/^invalid_api_key$/) || KEY_REJECTED.test(text)) return { cause: 'key_rejected' };
  if (status === 401 || status === 403) return { cause: plan ? 'signed_out' : 'key_rejected' };
  if (POLICY.test(text) || code(/^(?:content_policy_violation|content_filter|safety_policy_violation)$/)) return { cause: 'policy' };

  // Limits. A plan window (5 hours, a week, a day) is a usage limit; a short-term request rate is a rate limit.
  const limitEvent = isRejectedLimitEvent(e.object);
  const kind = limitEvent ? 'usage' : (e.object?.limitKind === 'usage' || e.object?.limitKind === 'rate' ? e.object.limitKind : limitKind(text));
  const rateWords = runnerCode === 'rate_limit' || code(/^rate_limit(?:_exceeded|_error)?$/) || RATE_WORDS.test(text);
  if (limitEvent || kind === 'usage' || rateWords) {
    const reset = limitReset(e, facts, provider);
    if (kind === 'usage' || limitEvent || reset.window !== 'unknown') return { cause: 'usage_limit', reset };
    // The bridge reports a plan limit as "subscription rate limit reached. Try again later." With no reset
    // to show it is short-term, a subscription limit is the plan quota.
    if ((runnerCode === 'rate_limit' || SUBSCRIPTION_RATE.test(text)) && reset.resetsAt === undefined) return { cause: 'usage_limit', reset };
    return { cause: 'rate_limit', reset };
  }
  if (status === 429) return { cause: 'transient' };

  if (status === 409 || BUSY.test(text)) return { cause: 'busy' };
  if (name === 'ModelAccessRequired' || code(/^needs-model-access$/) || SETUP.test(text)) return { cause: 'setup' };
  if ((status !== undefined && TRANSIENT_STATUS.has(status)) || code(/^(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|EAI_AGAIN|ENETUNREACH|UND_ERR_[A-Z_]+|server_error|overloaded_error|api_error)$/) || TRANSIENT.test(text)
    || name === 'APIConnectionError' || name === 'APIConnectionTimeoutError') return { cause: 'transient' };
  if (status === 400 || status === 422 || code(/^invalid_request_error$/)) return { cause: 'bad_request' };
  return { cause: 'unknown' };
}

/**
 * Why a run failed. retryable is true only for transient and rate_limit failures, and only when no reply
 * text reached the user and no tool call was dispatched in the attempt: a tool call is never replayed.
 */
export function classifyFailure(err: unknown, facts: FailureFacts = {}): FailureClass {
  let e: ErrorFacts;
  try { e = readError(err); } catch { e = { name: '', text: '', codes: [] }; }
  const provider = providerOf(facts, e);
  let result: { cause: FailureCause; reset?: LimitReset };
  try { result = classify(e, provider, facts); } catch { result = { cause: 'unknown' }; }
  const { cause, reset } = result;
  const retryable = (cause === 'transient' || cause === 'rate_limit') && facts.streamedText !== true && facts.toolDispatched !== true;
  return {
    cause, retryable, ownerFixable: OWNER_FIXABLE.has(cause),
    ...(reset?.resetsAt !== undefined ? { resetsAt: reset.resetsAt, resetApprox: reset.approx === true } : {}),
    ...(reset ? { window: reset.window ?? 'unknown' } : {}),
    ...(provider ? { provider } : {}),
    ...(e.status !== undefined ? { httpStatus: e.status } : {}),
  };
}

/**
 * When a CLI limit resets, from its message. Codex prints wall times in the CLI host's zone without a
 * zone name: they are read in hostTimeZone, or in UTC with approx set when it is not known.
 */
export function parseCliReset(text: string, options: { provider?: string; now?: number; hostTimeZone?: string } = {}): LimitReset {
  return parseSharedReset(text, options);
}

export { limitWindow };
