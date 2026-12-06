// S1 (PRD MPR-03.1, MPR-03.2): one shared failure classifier and CLI limit reset times.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { classifyFailure, parseCliReset, type FailureFacts } from '../server/src/lib/failure-cause.ts';
import * as shared from '../companion/limit-reset.mjs';
import * as bridge from '../companion/cli-bridge.mjs';

const NOW = Date.UTC(2026, 11, 5, 12, 0); // Sat Dec 5 2026, 07:00 in New York, 13:00 in Paris
const NY = 'America/New_York';
const at = (iso: string) => Date.parse(iso);
const MIN = 60_000, HOUR = 3_600_000;

class RunnerError extends Error {
  code: string;
  constructor(message: string, code = 'runner') { super(message); this.name = 'RunnerError'; this.code = code; }
}
/** The OpenAI SDK APIError shape: status, code, type, error body, and a message starting with the status. */
class APIError extends Error {
  status: number; code?: string | number; type?: string; error: any; headers: any;
  constructor(status: number, body: { message: string; code?: string | number; type?: string }, headers: Record<string, string> = {}) {
    super(`${status} ${body.message}`);
    this.name = status === 429 ? 'RateLimitError' : status === 401 ? 'AuthenticationError' : status === 400 ? 'BadRequestError' : 'APIError';
    Object.assign(this, { status, code: body.code, type: body.type, error: body, headers: new Headers(headers) });
  }
}
const nodeError = (message: string, code: string) => Object.assign(new Error(message), { code });

// ---------- CLI limit outputs: at least 20, fixed now and zone ----------
type ResetCase = { name: string; text: string; provider?: string; zone?: string; now?: number; expect: Record<string, unknown> };
const RESETS: ResetCase[] = [
  { name: 'Claude usage limit, clock only', provider: 'claude', text: 'Usage limit reached · limit resets 3pm', expect: { resetsAt: at('2026-12-05T20:00:00Z'), window: 'unknown' } },
  { name: 'Claude hit your limit', provider: 'claude', text: "You've hit your limit · resets 3pm", expect: { resetsAt: at('2026-12-05T20:00:00Z'), window: 'unknown' } },
  { name: 'Claude zone in parentheses wins over host zone', provider: 'claude', text: "You've hit your limit · resets 3:30pm (Europe/Paris)", expect: { resetsAt: at('2026-12-05T14:30:00Z'), window: 'unknown' } },
  { name: 'Claude zone in parentheses without host zone is exact', provider: 'claude', zone: '', text: 'Usage limit reached · resets 3:30pm (Europe/Paris)', expect: { resetsAt: at('2026-12-05T14:30:00Z'), window: 'unknown' } },
  { name: 'Claude month and day', provider: 'claude', text: 'Usage limit reached · limit resets Dec 6, 9am', expect: { resetsAt: at('2026-12-06T14:00:00Z'), window: 'unknown' } },
  { name: 'Claude 5-hour window, earlier clock is tomorrow', provider: 'claude', text: '5-hour limit reached · resets 6am', expect: { resetsAt: at('2026-12-06T11:00:00Z'), window: '5h' } },
  { name: 'Claude weekly window with date', provider: 'claude', text: 'Weekly limit reached · resets Dec 10, 5pm', expect: { resetsAt: at('2026-12-10T22:00:00Z'), window: 'weekly' } },
  { name: 'Claude Opus weekly in London', provider: 'claude', zone: 'Europe/London', text: 'Opus weekly limit reached ∙ resets Dec 10, 5pm', expect: { resetsAt: at('2026-12-10T17:00:00Z'), window: 'weekly' } },
  { name: 'Claude epoch suffix', provider: 'claude', text: 'Claude AI usage limit reached|1764957600', expect: { resetsAt: 1764957600000, window: 'unknown' } },
  { name: 'Claude session reset in hours', provider: 'claude', text: 'Session limit reached · resets in 3h', expect: { resetsAt: NOW + 3 * HOUR, window: '5h' } },
  { name: 'Claude date without year in the past is next year', provider: 'claude', text: 'Usage limit reached · resets Jan 2, 10am', expect: { resetsAt: at('2027-01-02T15:00:00Z'), window: 'unknown' } },
  { name: 'Claude late clock in Tokyo', provider: 'claude', text: 'Usage limit reached · resets 11:59pm (Asia/Tokyo)', expect: { resetsAt: at('2026-12-05T14:59:00Z'), window: 'unknown' } },
  { name: 'Codex clock in host zone', provider: 'codex', text: "You've hit your usage limit. Upgrade to Pro (https://openai.com/chatgpt/pricing) or try again at 4:10 PM.", expect: { resetsAt: at('2026-12-05T21:10:00Z'), window: 'unknown' } },
  { name: 'Codex clock without host zone is UTC and approximate', provider: 'codex', zone: '', text: "You've hit your usage limit. Upgrade to Pro (https://openai.com/chatgpt/pricing) or try again at 4:10 PM.", expect: { resetsAt: at('2026-12-05T16:10:00Z'), window: 'unknown', approx: true } },
  { name: 'Codex full date', provider: 'codex', text: "You've hit your usage limit. Upgrade to Plus to continue using Codex (https://openai.com/chatgpt/pricing), or try again at Dec 6th, 2026 4:10 PM.", expect: { resetsAt: at('2026-12-06T21:10:00Z'), window: 'unknown' } },
  { name: 'Codex full date without host zone', provider: 'codex', zone: '', text: "You've hit your usage limit. Try again at Dec 6th, 2026 4:10 PM.", expect: { resetsAt: at('2026-12-06T16:10:00Z'), window: 'unknown', approx: true } },
  { name: 'Codex earlier clock is the next day', provider: 'codex', text: "You've hit your usage limit. Try again at 1:05 AM.", expect: { resetsAt: at('2026-12-06T06:05:00Z'), window: 'unknown' } },
  { name: 'Codex 24 hour clock', provider: 'codex', text: "You've hit your usage limit. Try again at 16:10.", expect: { resetsAt: at('2026-12-05T21:10:00Z'), window: 'unknown' } },
  { name: 'Codex older hours and minutes', provider: 'codex', text: "You've hit your usage limit. Try again in 2 hours 13 minutes.", expect: { resetsAt: NOW + 2 * HOUR + 13 * MIN, window: 'unknown' } },
  { name: 'Codex minutes only', provider: 'codex', text: "You've hit your usage limit. Please try again in 45 minutes.", expect: { resetsAt: NOW + 45 * MIN, window: 'unknown' } },
  { name: 'Days and hours', provider: 'codex', text: 'Usage limit reached. Try again in 1 day 4 hours.', expect: { resetsAt: NOW + 28 * HOUR, window: 'unknown' } },
  { name: 'Short units', provider: 'codex', text: 'Rate limit reached, try again in 3h 20m', expect: { resetsAt: NOW + 3 * HOUR + 20 * MIN, window: 'unknown' } },
  { name: 'Codex try again later has no reset', provider: 'codex', text: "You've hit your usage limit. Try again later.", expect: {} },
  { name: 'OpenRouter per-day window, no reset', provider: 'openrouter', text: 'Rate limit exceeded: free-models-per-day', expect: { window: 'daily' } },
  { name: 'Clock across the spring DST change', provider: 'codex', now: Date.UTC(2026, 2, 7, 23, 0), text: "You've hit your usage limit. Try again at 9:00 AM.", expect: { resetsAt: at('2026-03-08T13:00:00Z'), window: 'unknown' } },
  { name: 'Unknown zone name falls back to host zone', provider: 'claude', text: 'Usage limit reached · resets 3pm (Mars/Olympus)', expect: { resetsAt: at('2026-12-05T20:00:00Z'), window: 'unknown' } },
];

type StructuredCase = { name: string; value: unknown; expect: Record<string, unknown> };
const STRUCTURED: StructuredCase[] = [
  { name: 'Claude rate_limit_event rejected, five hour', value: { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1764957600 } }, expect: { resetsAt: 1764957600000, window: '5h' } },
  { name: 'Claude rate_limit_info rejected, five hour', value: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1764957600 }, expect: { resetsAt: 1764957600000, window: '5h' } },
  { name: 'Claude rejected, seven day', value: { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day_opus', resetsAt: 1765400000 } }, expect: { resetsAt: 1765400000000, window: 'weekly' } },
  { name: 'Claude allowed warning is not a reset', value: { type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour', resetsAt: 1764957600, utilization: 0.9 } }, expect: {} },
  { name: 'Codex snapshot, spent session window', value: { rate_limits: { primary: { used_percent: 100, window_minutes: 300, resets_at: 1764957600 }, secondary: { used_percent: 41, window_minutes: 10080, resets_at: 1765400000 } } }, expect: { resetsAt: 1764957600000, window: '5h' } },
  { name: 'Codex account/rateLimits/read, spent weekly window', value: { rateLimitsByLimitId: { codex: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1764957600 }, secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1765400000 } } } }, expect: { resetsAt: 1765400000000, window: 'weekly' } },
  { name: 'Codex usage limit body with seconds', value: { error: { type: 'usage_limit_reached', resets_in_seconds: 3600 } }, expect: { resetsAt: NOW + HOUR, window: 'unknown' } },
  { name: 'Unrelated object', value: { type: 'result', subtype: 'success' }, expect: {} },
];

const OUTPUTS: { name: string; provider: string; output: string; zone?: string; expect: Record<string, unknown> }[] = [
  { name: 'Claude stream-json: the rejected event wins over the text', provider: 'claude', output: [
    JSON.stringify({ type: 'system', subtype: 'init', model: 'claude' }),
    JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'seven_day', resetsAt: 1765400000 } }),
    JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1764957600 } }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your limit · resets 3pm" }),
  ].join('\n'), expect: { resetsAt: 1764957600000, window: '5h' } },
  { name: 'Codex JSON events: turn.failed message', provider: 'codex', output: [
    JSON.stringify({ type: 'thread.started', thread_id: 't' }),
    JSON.stringify({ type: 'error', message: "You've hit your usage limit. Upgrade to Pro (https://openai.com/chatgpt/pricing) or try again at 4:10 PM." }),
    JSON.stringify({ type: 'turn.failed', error: { message: "You've hit your usage limit. Upgrade to Pro (https://openai.com/chatgpt/pricing) or try again at 4:10 PM." } }),
  ].join('\n'), expect: { resetsAt: at('2026-12-05T21:10:00Z'), window: 'unknown' } },
  { name: 'Codex stderr text', provider: 'codex', output: "ERROR: You've hit your usage limit. Try again in 2 hours 13 minutes.\n", expect: { resetsAt: NOW + 2 * HOUR + 13 * MIN, window: 'unknown' } },
  { name: 'Model reply text is never read', provider: 'claude', output: JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'the shop resets 3pm' }] } }), expect: {} },
];

const options = (c: { provider?: string; zone?: string; now?: number }) => ({ provider: c.provider, now: c.now ?? NOW, ...(c.zone === '' ? {} : { hostTimeZone: c.zone ?? NY }) });

test('at least 20 CLI limit outputs parse to the right window and reset time', () => {
  assert.ok(RESETS.length >= 20, `${RESETS.length} reset fixtures`);
  for (const c of RESETS) assert.deepEqual(parseCliReset(c.text, options(c)), c.expect, c.name);
});

test('structured CLI limit values win and give the window', () => {
  for (const c of STRUCTURED) assert.deepEqual(shared.structuredLimitReset(c.value, { now: NOW }), c.expect, c.name);
  for (const c of OUTPUTS) assert.deepEqual(shared.cliLimitReset(c.provider, c.output, options(c)), c.expect, c.name);
});

test('the bridge copy of the reset parser is identical to companion/limit-reset.mjs', async () => {
  const block = (source: string) => {
    const start = source.indexOf('// @limit-reset-begin'), end = source.indexOf('// @limit-reset-end');
    assert.ok(start >= 0 && end > start, 'markers present');
    return source.slice(start, end);
  };
  const [lib, cli] = await Promise.all([readFile(new URL('../companion/limit-reset.mjs', import.meta.url), 'utf8'), readFile(new URL('../companion/cli-bridge.mjs', import.meta.url), 'utf8')]);
  assert.equal(block(cli), block(lib));
  // Same fixtures through both runtimes' parsers.
  for (const c of RESETS) assert.deepEqual(bridge.parseCliReset(c.text, options(c)), shared.parseCliReset(c.text, options(c)), c.name);
  for (const c of STRUCTURED) assert.deepEqual(bridge.structuredLimitReset(c.value, { now: NOW }), shared.structuredLimitReset(c.value, { now: NOW }), c.name);
  for (const c of OUTPUTS) assert.deepEqual(bridge.cliLimitReset(c.provider, c.output, options(c)), shared.cliLimitReset(c.provider, c.output, options(c)), c.name);
  for (const c of [...RESETS.map(r => r.text), 'Rate limit reached for gpt-4o on requests per min']) assert.equal(bridge.limitKind(c), shared.limitKind(c));
});

// ---------- classifier table: at least 40 real errors ----------
type Row = { name: string; err: unknown; facts?: FailureFacts; cause: string; retryable?: boolean; resetsAt?: number; window?: string; approx?: boolean; httpStatus?: number; ownerFixable?: boolean };
const claude: FailureFacts = { provider: 'claude', billing: 'plan', now: NOW, hostTimeZone: NY };
const codex: FailureFacts = { provider: 'codex', billing: 'plan', now: NOW, hostTimeZone: NY };
const openai: FailureFacts = { provider: 'openai', billing: 'api', now: NOW };
const openrouter: FailureFacts = { provider: 'openrouter', billing: 'api', now: NOW };
const abortReason = AbortSignal.abort().reason;
const hostile = new Proxy({}, { get() { throw new Error('getter'); }, has() { throw new Error('has'); } });

const TABLE: Row[] = [
  // Claude Code 2.1.x
  { name: 'Claude usage limit reached', err: new Error('Usage limit reached · limit resets 3pm'), facts: claude, cause: 'usage_limit', resetsAt: at('2026-12-05T20:00:00Z'), window: 'unknown', ownerFixable: true },
  { name: 'Claude hit your limit', err: "You've hit your limit · resets 3pm", facts: claude, cause: 'usage_limit', resetsAt: at('2026-12-05T20:00:00Z'), window: 'unknown' },
  { name: 'Claude epoch form', err: 'Claude AI usage limit reached|1764957600', facts: claude, cause: 'usage_limit', resetsAt: 1764957600000, window: 'unknown' },
  { name: 'Claude rate_limit_event rejected', err: { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1764957600 } }, facts: claude, cause: 'usage_limit', resetsAt: 1764957600000, window: '5h' },
  { name: 'Claude rate_limit_info rejected', err: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1764957600 }, facts: claude, cause: 'usage_limit', resetsAt: 1764957600000, window: '5h' },
  { name: 'Claude weekly limit', err: new Error('Weekly limit reached · resets Dec 10, 5pm'), facts: claude, cause: 'usage_limit', resetsAt: at('2026-12-10T22:00:00Z'), window: 'weekly' },
  { name: 'Claude API 529 overloaded', err: new Error('API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'), facts: claude, cause: 'transient', retryable: true, httpStatus: 529 },
  { name: 'Claude logged out', err: new Error('Invalid API key · Please run /login'), facts: claude, cause: 'signed_out', ownerFixable: true },
  { name: 'Claude OAuth expired 401', err: new Error('API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired. Please obtain a new token or refresh your existing token."}}'), facts: claude, cause: 'signed_out', httpStatus: 401 },
  { name: 'Claude prompt too long', err: new Error('Prompt is too long'), facts: claude, cause: 'context_overflow' },
  // Codex CLI
  { name: 'Codex try again at clock', err: new Error("You've hit your usage limit. Upgrade to Pro (https://openai.com/chatgpt/pricing) or try again at 4:10 PM."), facts: codex, cause: 'usage_limit', resetsAt: at('2026-12-05T21:10:00Z'), window: 'unknown', ownerFixable: true },
  { name: 'Codex try again at clock, unknown host zone', err: new Error("You've hit your usage limit. Upgrade to Pro (https://openai.com/chatgpt/pricing) or try again at 4:10 PM."), facts: { provider: 'codex', now: NOW }, cause: 'usage_limit', resetsAt: at('2026-12-05T16:10:00Z'), approx: true, window: 'unknown' },
  { name: 'Codex try again at date', err: new Error("You've hit your usage limit. Upgrade to Plus to continue using Codex (https://openai.com/chatgpt/pricing), or try again at Dec 6th, 2026 4:10 PM."), facts: codex, cause: 'usage_limit', resetsAt: at('2026-12-06T21:10:00Z'), window: 'unknown' },
  { name: 'Codex try again later', err: new Error("You've hit your usage limit. Try again later."), facts: codex, cause: 'usage_limit', window: 'unknown' },
  { name: 'Codex older relative reset', err: new Error("You've hit your usage limit. Try again in 2 hours 13 minutes."), facts: codex, cause: 'usage_limit', resetsAt: NOW + 2 * HOUR + 13 * MIN, window: 'unknown' },
  { name: 'Codex not logged in', err: 'Not logged in', facts: codex, cause: 'signed_out' },
  { name: 'Codex context window', err: new Error('Codex ran out of room in the model\'s context window. Start a new conversation or clear earlier history before retrying. (context_length_exceeded)'), facts: codex, cause: 'context_overflow' },
  // Bridge RunnerErrors (companion/cli-bridge.mjs)
  { name: 'RunnerError timeout', err: new RunnerError('CLI request timed out.', 'timeout'), facts: codex, cause: 'transient', retryable: true },
  { name: 'RunnerError auth', err: new RunnerError('Codex subscription authentication failed. Sign in again using the official CLI.', 'auth'), facts: codex, cause: 'signed_out', ownerFixable: true },
  { name: 'RunnerError policy', err: new RunnerError('Claude declined this request under its usage policy. Review the request in the official CLI. No API fallback was used.', 'policy'), facts: claude, cause: 'policy', ownerFixable: false },
  { name: 'RunnerError unavailable', err: new RunnerError('CLI executable is not installed.', 'unavailable'), facts: codex, cause: 'setup', ownerFixable: true },
  { name: 'RunnerError configuration', err: new RunnerError('Codex CLI does not support the required isolated configuration. Update the official CLI.', 'configuration'), facts: codex, cause: 'setup' },
  { name: 'RunnerError mcp_startup', err: new RunnerError('Claude could not connect to the Swarm tool bridge.', 'mcp_startup'), facts: claude, cause: 'setup' },
  { name: 'RunnerError mcp_auth', err: new RunnerError('Claude could not authenticate with the Swarm tool bridge.', 'mcp_auth'), facts: claude, cause: 'setup' },
  { name: 'RunnerError stdin', err: new RunnerError('CLI closed its prompt input unexpectedly.', 'stdin'), facts: claude, cause: 'setup' },
  { name: 'RunnerError cancelled', err: new RunnerError('Request cancelled.', 'cancelled'), facts: claude, cause: 'cancelled' },
  { name: 'RunnerError rate_limit with plan window', err: Object.assign(new RunnerError('Claude subscription rate limit reached. Try again later.', 'rate_limit'), { window: '5h', resetsAt: 1764957600000, resetApprox: false, limitKind: 'usage' }), facts: claude, cause: 'usage_limit', resetsAt: 1764957600000, window: '5h' },
  { name: 'RunnerError rate_limit, short term with reset', err: Object.assign(new RunnerError('Claude subscription rate limit reached. Try again later.', 'rate_limit'), { window: 'unknown', resetsAt: NOW + 2 * MIN, resetApprox: false, limitKind: 'rate' }), facts: claude, cause: 'rate_limit', retryable: true, resetsAt: NOW + 2 * MIN, window: 'unknown' },
  { name: 'Remote bridge message, no reset', err: new Error('Codex subscription rate limit reached. Try again later.'), facts: codex, cause: 'usage_limit', window: 'unknown' },
  { name: 'RunnerError generic', err: new RunnerError('Codex generation failed.'), facts: codex, cause: 'unknown' },
  // OpenAI SDK APIError shapes
  { name: 'OpenAI 429 rate_limit_exceeded', err: new APIError(429, { message: 'Rate limit reached for gpt-4o in organization org-abc on requests per min (RPM): Limit 500, Used 500, Requested 1. Please try again in 120ms.', type: 'requests', code: 'rate_limit_exceeded' }), facts: openai, cause: 'rate_limit', retryable: true, httpStatus: 429, window: 'unknown' },
  { name: 'OpenAI 429 with retry-after', err: new APIError(429, { message: 'Rate limit reached for gpt-4o on tokens per min (TPM).', type: 'tokens', code: 'rate_limit_exceeded' }, { 'retry-after': '20' }), facts: openai, cause: 'rate_limit', retryable: true, resetsAt: NOW + 20_000, window: 'unknown', httpStatus: 429 },
  { name: 'OpenAI 429 insufficient_quota', err: new APIError(429, { message: 'You exceeded your current quota, please check your plan and billing details.', type: 'insufficient_quota', code: 'insufficient_quota' }), facts: openai, cause: 'credits', ownerFixable: true, httpStatus: 429 },
  { name: 'OpenAI 400 context_length_exceeded', err: new APIError(400, { message: "This model's maximum context length is 128000 tokens. However, your messages resulted in 130412 tokens.", type: 'invalid_request_error', code: 'context_length_exceeded' }), facts: openai, cause: 'context_overflow', httpStatus: 400 },
  { name: 'OpenAI 503', err: new APIError(503, { message: 'The server is overloaded or not ready yet.' }), facts: openai, cause: 'transient', retryable: true, httpStatus: 503 },
  { name: 'OpenAI 500', err: new APIError(500, { message: 'The server had an error while processing your request.', type: 'server_error' }), facts: openai, cause: 'transient', retryable: true },
  { name: 'OpenAI 502', err: new APIError(502, { message: 'Bad gateway.' }), facts: openai, cause: 'transient', retryable: true },
  { name: 'OpenAI 504', err: new APIError(504, { message: 'Gateway timeout.' }), facts: openai, cause: 'transient', retryable: true },
  { name: 'OpenAI 401 invalid_api_key', err: new APIError(401, { message: 'Incorrect API key provided: sk-proj-****abcd. You can find your API key at https://platform.openai.com/account/api-keys.', type: 'invalid_request_error', code: 'invalid_api_key' }), facts: openai, cause: 'key_rejected', ownerFixable: true, httpStatus: 401 },
  { name: 'Plain 401 from an API key', err: new APIError(401, { message: 'Unauthorized' }), facts: openai, cause: 'key_rejected' },
  { name: 'Plain 401 from a subscription CLI', err: new APIError(401, { message: 'Unauthorized' }), facts: claude, cause: 'signed_out' },
  { name: '400 other bad request', err: new APIError(400, { message: "Invalid value for 'tool_choice': no function named 'x' was specified.", type: 'invalid_request_error' }), facts: openai, cause: 'bad_request' },
  { name: '400 content policy', err: new APIError(400, { message: 'Your request was rejected as a result of our safety system.', code: 'content_policy_violation' }), facts: openai, cause: 'policy' },
  { name: '413 too large', err: new APIError(413, { message: 'Request Entity Too Large' }), facts: openai, cause: 'context_overflow' },
  { name: '409 busy', err: new APIError(409, { message: 'Conflict' }), facts: openai, cause: 'busy' },
  { name: 'Turn already running', err: new Error('A turn is already running for this agent.'), facts: openai, cause: 'busy' },
  { name: 'Anthropic credit balance', err: new APIError(400, { message: 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.', type: 'invalid_request_error' }), facts: openai, cause: 'credits' },
  { name: 'ApiCreditsError', err: Object.assign(new Error('Out of API credits'), { name: 'ApiCreditsError' }), facts: openai, cause: 'credits' },
  { name: '429 without limit or quota words', err: new APIError(429, { message: 'Provider returned error' }), facts: openai, cause: 'transient', retryable: true, httpStatus: 429 },
  // OpenRouter
  { name: 'OpenRouter 402 insufficient credits', err: new APIError(402, { message: 'Insufficient credits. Add more using https://openrouter.ai/settings/credits', code: 402 }), facts: openrouter, cause: 'credits', httpStatus: 402 },
  { name: 'OpenRouter 429 per-day free models', err: new APIError(429, { message: 'Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day', code: 429 }), facts: openrouter, cause: 'usage_limit', window: 'daily', httpStatus: 429 },
  { name: 'OpenRouter 429 per-minute', err: new APIError(429, { message: 'Rate limit exceeded: free-models-per-min.', code: 429 }), facts: openrouter, cause: 'rate_limit', retryable: true, window: 'unknown' },
  { name: 'OpenRouter 401 no credentials', err: new APIError(401, { message: 'No auth credentials found', code: 401 }), facts: openrouter, cause: 'key_rejected' },
  // Node network errors
  { name: 'ECONNRESET', err: nodeError('read ECONNRESET', 'ECONNRESET'), facts: openai, cause: 'transient', retryable: true },
  { name: 'ETIMEDOUT', err: nodeError('connect ETIMEDOUT 10.0.0.1:443', 'ETIMEDOUT'), facts: openai, cause: 'transient', retryable: true },
  { name: 'socket hang up', err: nodeError('socket hang up', 'ECONNRESET'), facts: openai, cause: 'transient', retryable: true },
  { name: 'fetch failed with undici cause', err: new TypeError('fetch failed', { cause: nodeError('Connect Timeout Error', 'UND_ERR_CONNECT_TIMEOUT') }), facts: openai, cause: 'transient', retryable: true },
  { name: 'APIConnectionError', err: Object.assign(new Error('Connection error.'), { name: 'APIConnectionError' }), facts: openai, cause: 'transient', retryable: true },
  // Stops and stalls
  { name: 'Watchdog stall', err: Object.assign(new Error('Stopped: no progress for 5 minutes. The run was ended so it would not keep waiting. Review the activity, then retry.'), { name: 'RunStalled', source: 'system' }), facts: openai, cause: 'stalled' },
  { name: 'AbortError', err: abortReason, facts: openai, cause: 'cancelled' },
  { name: 'Aborted operation', err: new Error('This operation was aborted'), facts: openai, cause: 'cancelled' },
  { name: 'Turn interruption by the user', err: Object.assign(new Error('You stopped this request.'), { source: 'user' }), facts: openai, cause: 'cancelled' },
  { name: 'SDK user abort', err: Object.assign(new Error('Request was aborted.'), { name: 'APIUserAbortError' }), facts: openai, cause: 'cancelled' },
  // Everything else
  { name: 'No plan or key (ModelAccessRequired)', err: Object.assign(new Error('Connect a subscription in Settings → Models & access, or add a model key in Settings → API keys.'), { name: 'ModelAccessRequired', code: 'needs-model-access' }), facts: openai, cause: 'setup', ownerFixable: true },
  { name: 'No plan or key notice text', err: 'No model is connected yet. Connect a plan in Settings → Models & access, or add an API key in Settings → API keys.', facts: openai, cause: 'setup' },
  { name: 'Missing model key is setup', err: new Error('Connect a subscription in Settings → Models & access, or add a model key in Settings → API keys.'), facts: openai, cause: 'setup', ownerFixable: true },
  { name: 'Unknown', err: new Error('The model ended without a reply. Please retry your request.'), facts: openai, cause: 'unknown', ownerFixable: false },
  { name: 'null', err: null, cause: 'unknown' },
  { name: 'Hostile object never throws', err: hostile, cause: 'unknown' },
];

test('at least 40 real errors classify to the expected cause, retryability and reset', () => {
  assert.ok(TABLE.length >= 40, `${TABLE.length} errors`);
  for (const row of TABLE) {
    const got = classifyFailure(row.err, row.facts);
    assert.equal(got.cause, row.cause, `${row.name}: cause`);
    const retryable = row.retryable ?? false;
    assert.equal(got.retryable, retryable, `${row.name}: retryable`);
    assert.equal(retryable, row.cause === 'transient' || row.cause === 'rate_limit', `${row.name}: only transient and rate_limit retry`);
    // Never retried once text reached the user or a tool call was dispatched.
    assert.equal(classifyFailure(row.err, { ...row.facts, streamedText: true }).retryable, false, `${row.name}: streamed`);
    assert.equal(classifyFailure(row.err, { ...row.facts, toolDispatched: true }).retryable, false, `${row.name}: tool dispatched`);
    assert.equal(classifyFailure(row.err, { ...row.facts, streamedText: false, toolDispatched: false }).retryable, retryable, `${row.name}: explicit false facts`);
    assert.equal(got.ownerFixable, ['signed_out', 'key_rejected', 'credits', 'setup', 'usage_limit'].includes(row.cause), `${row.name}: ownerFixable`);
    if (row.ownerFixable !== undefined) assert.equal(got.ownerFixable, row.ownerFixable, `${row.name}: ownerFixable expected`);
    assert.equal(got.resetsAt, row.resetsAt, `${row.name}: resetsAt`);
    if (row.resetsAt !== undefined) assert.equal(got.resetApprox, row.approx ?? false, `${row.name}: resetApprox`);
    assert.equal(got.window, row.window, `${row.name}: window`);
    if (row.httpStatus !== undefined) assert.equal(got.httpStatus, row.httpStatus, `${row.name}: httpStatus`);
    if (row.facts?.provider) assert.equal(got.provider, row.facts.provider, `${row.name}: provider`);
  }
});

test('the classifier names every cause in the specification', () => {
  const causes = new Set(TABLE.map(row => row.cause));
  for (const cause of ['transient', 'rate_limit', 'usage_limit', 'signed_out', 'key_rejected', 'credits', 'context_overflow', 'bad_request', 'policy', 'busy', 'setup', 'stalled', 'cancelled', 'unknown']) assert.ok(causes.has(cause), cause);
});

// ---------- the bridge: same message and code, plus window and resetsAt ----------
async function fakeCli(t: any, provider: 'codex' | 'claude', generate: string) {
  const root = await mkdtemp(join(tmpdir(), 'swarm-failure-cause-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = join(root, `${provider}-fixture.mjs`);
  const auth = provider === 'codex' ? `process.stderr.write('Logged in using ChatGPT\\n');` : `process.stdout.write(${JSON.stringify(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' }))});`;
  await writeFile(executable, `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === 'login' || args[0] === 'auth') { ${auth} process.exit(0); }
let input = ''; for await (const chunk of process.stdin) input += chunk;
${generate}
`, { mode: 0o700 });
  return { [`${provider}Path`]: executable, env: { PATH: process.env.PATH!, HOME: join(root, 'home'), CODEX_HOME: join(root, 'codex'), CLAUDE_CONFIG_DIR: join(root, 'claude') } };
}
const request = (provider: string) => ({ provider, prompt: 'Return JSON.', schema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false }, timeoutMs: 8000 });
const hostZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

test('bridge: a Codex usage limit keeps its message and code and gains its reset in the host zone', async (t) => {
  const text = "You've hit your usage limit. Upgrade to Pro (https://openai.com/chatgpt/pricing) or try again at 4:10 PM.";
  const options = await fakeCli(t, 'codex', `process.stdout.write(JSON.stringify({ type: 'turn.failed', error: { message: ${JSON.stringify(text)} } }) + '\\n'); process.exit(1);`);
  const before = Date.now();
  const error: any = await bridge.runGeneration(request('codex'), options).then(() => assert.fail('expected a rate limit'), (e: unknown) => e);
  assert.equal(error.message, 'Codex subscription rate limit reached. Try again later.');
  assert.equal(error.code, 'rate_limit');
  assert.equal(error.window, 'unknown');
  assert.equal(error.resetApprox, false);
  assert.equal(error.limitKind, 'usage');
  const expected = [before, Date.now()].map(now => parseCliReset(text, { now, hostTimeZone: hostZone }).resetsAt);
  assert.ok(expected.includes(error.resetsAt), 'reset read in the bridge host zone');
  assert.equal(classifyFailure(error, { provider: 'codex' }).cause, 'usage_limit');
});

test('bridge: a Claude rejected rate_limit_event gives its window and epoch reset', async (t) => {
  const lines = [
    { type: 'system', subtype: 'init' },
    { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1764957600 } },
    { type: 'result', subtype: 'success', is_error: true, result: "You've hit your limit · resets 3pm" },
  ];
  const options = await fakeCli(t, 'claude', `process.stdout.write(${JSON.stringify(lines.map(line => JSON.stringify(line)).join('\n') + '\n')}); process.exit(1);`);
  const error: any = await bridge.runGeneration(request('claude'), options).then(() => assert.fail('expected a rate limit'), (e: unknown) => e);
  assert.equal(error.message, 'Claude subscription rate limit reached. Try again later.');
  assert.equal(error.code, 'rate_limit');
  assert.deepEqual({ window: error.window, resetsAt: error.resetsAt, resetApprox: error.resetApprox, limitKind: error.limitKind }, { window: '5h', resetsAt: 1764957600000, resetApprox: false, limitKind: 'usage' });
  assert.deepEqual(classifyFailure(error, { provider: 'claude' }), { cause: 'usage_limit', retryable: false, ownerFixable: true, resetsAt: 1764957600000, resetApprox: false, window: '5h', provider: 'claude' });
});

test('bridge: a limit without a reset keeps the same message and has only the window', async (t) => {
  const options = await fakeCli(t, 'codex', `process.stderr.write("You've hit your usage limit. Try again later.\\n"); process.exit(1);`);
  const error: any = await bridge.runGeneration(request('codex'), options).then(() => assert.fail('expected a rate limit'), (e: unknown) => e);
  assert.equal(error.message, 'Codex subscription rate limit reached. Try again later.');
  assert.equal(error.code, 'rate_limit');
  assert.equal(error.window, 'unknown');
  assert.equal(error.resetsAt, undefined);
  assert.equal(error.resetApprox, undefined);
});
