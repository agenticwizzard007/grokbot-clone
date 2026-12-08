#!/usr/bin/env node
// Node 22+, no packages. Credentials stay in the CLIs' normal home/keychain stores.
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, hostname, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { StringDecoder } from 'node:string_decoder';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_TIMEOUT_MS = 15 * 60_000;
// An unbounded generation still bounds each individual native MCP operation.
const nativeToolTimeout = params => params.timeoutMs || MAX_TIMEOUT_MS;
const AUTH_TIMEOUT_MS = 15_000;
const LABEL = { codex: 'Codex', claude: 'Claude' };
const SUBSCRIPTION_REQUIRED = {
  codex: 'Codex requires an official ChatGPT subscription login. API and unknown authentication methods are disabled.',
  claude: 'Claude requires an official claude.ai subscription login with a recognized subscriptionType. Update the official Claude CLI and sign in with a subscription account. API and unverified billing are disabled.',
};
const CLAUDE_PLANS = new Set(['pro', 'max', 'ultra', 'team', 'enterprise']);
// auth status uses machine values ("max"), while initialize can return a
// display label ("Claude Ultra"). Accept only those same known subscription
// tiers; the separate auth probe must still prove claude.ai subscription auth.
const claudeCatalogPlan = value => typeof value === 'string' && CLAUDE_PLANS.has(value.trim().toLowerCase().replace(/^claude /, ''));
const IMAGE_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

class RunnerError extends Error {
  constructor(message, code = 'runner') { super(message); this.name = 'RunnerError'; this.code = code; }
}
const cancelled = () => new RunnerError('Request cancelled.', 'cancelled');
function aborted(signal) {
  if (signal?.aborted) throw signal.reason instanceof RunnerError ? signal.reason : cancelled();
}
function safeError(error) {
  // Never forward CLI diagnostics, exception stacks, auth JSON, or local paths.
  return error instanceof RunnerError ? error.message : 'CLI bridge request failed.';
}
/** A rate_limit reply also carries its structured window and reset (no text), for the server's plan limit hold. */
function limitFields(error) {
  if (!(error instanceof RunnerError) || error.code !== 'rate_limit') return {};
  const limit = {};
  if (['5h', 'weekly', 'daily', 'unknown'].includes(error.window)) limit.window = error.window;
  if (Number.isFinite(error.resetsAt) && error.resetsAt > 0) { limit.resetsAt = error.resetsAt; limit.resetApprox = error.resetApprox === true; }
  if (error.limitKind === 'usage' || error.limitKind === 'rate') limit.limitKind = error.limitKind;
  return { limit };
}

function childEnvironment(source = process.env) {
  // An allowlist also strips future API keys, OAuth tokens, endpoint/provider overrides,
  // NODE_OPTIONS/preloads, shell startup files, proxy settings, and nested-agent state.
  const keep = /^(PATH|HOME|USER|LOGNAME|USERPROFILE|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|APPDATA|LOCALAPPDATA|PROGRAMDATA|TMPDIR|TMP|TEMP|LANG|LC_[A-Z_]+|XDG_CONFIG_HOME|XDG_DATA_HOME|XDG_STATE_HOME|XDG_CACHE_HOME|CODEX_HOME|CLAUDE_CONFIG_DIR)$/i;
  const env = Object.fromEntries(Object.entries(source).filter(([key, value]) => keep.test(key) && typeof value === 'string'));
  return { ...env, NO_COLOR: '1', TERM: 'dumb', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
}

/**
 * Environment for a Claude generation: the same allowlist, plus fine-grained tool input streaming.
 * Disabling nonessential traffic also stops Claude Code from fetching its feature flags, and for
 * first-party sessions eager tool input streaming sits behind one of them. Without it the API sends
 * the StructuredOutput input (the reply) as whole JSON values, so its "text" arrives in one piece at
 * the end and nothing can be previewed. Set explicitly after the allowlist, so an inherited value
 * (including "0") never decides it.
 */
export function claudeGenerationEnvironment(source = process.env) {
  return { ...childEnvironment(source), CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING: '1' };
}

async function deadline(signal, timeoutMs, work) {
  aborted(signal);
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal.reason instanceof RunnerError ? signal.reason : cancelled());
  signal?.addEventListener('abort', onAbort, { once: true });
  // Zero is an explicit opt-out for agent generations; auth/catalog/login
  // operations still use their bounded deadlines and cancellation always works.
  const timer = timeoutMs === 0 ? undefined : setTimeout(() => controller.abort(new RunnerError('CLI request timed out.', 'timeout')), timeoutMs);
  try { return await work(controller.signal); }
  finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
}

function killTree(child, force) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    // This command is fixed locally; server input can never select an executable.
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore', env: childEnvironment() });
    killer.on('error', () => { try { child.kill(); } catch {} });
  } else {
    try { process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM'); }
    catch { try { child.kill(force ? 'SIGKILL' : 'SIGTERM'); } catch {} }
  }
}

function execute(executable, args, { cwd, env, signal, input = '', onStdout, dropLine }) {
  aborted(signal);
  return new Promise((resolveResult, reject) => {
    let child;
    try {
      child = spawn(executable, args, { cwd, env, detached: process.platform !== 'win32', windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch { reject(new RunnerError('CLI executable could not be started.', 'unavailable')); return; }
    const stdout = [], stderr = [];
    let bytes = 0, failure, killTimer, settled = false, intercepted = false;
    const terminate = () => {
      child.stdin.destroy();
      killTree(child, false);
      // Cancellation may arrive while a captured action is shutting down.
      // Keep a single escalation timer, owned and cleared by this request.
      if (!killTimer) killTimer = setTimeout(() => killTree(child, true), 200);
    };
    const stop = (error) => {
      if (failure || settled) return;
      failure = error;
      terminate();
    };
    const onAbort = () => stop(signal.reason instanceof RunnerError ? signal.reason : cancelled());
    signal?.addEventListener('abort', onAbort, { once: true });
    // Covers an abort between the initial check and registering the listener.
    if (signal?.aborted) onAbort();
    // Live preview lines (partial messages) are observed but not retained: they never count
    // toward the output limit and the final parse does not need them.
    const keepDecoder = dropLine ? new StringDecoder('utf8') : undefined;
    let keepCarry = '';
    const retained = (chunk) => {
      keepCarry += keepDecoder.write(chunk);
      if (keepCarry.length > MAX_BYTES) { stop(new RunnerError('CLI output exceeded the 8 MB limit.', 'output_limit')); return Buffer.alloc(0); }
      const cut = keepCarry.lastIndexOf('\n');
      if (cut < 0) return Buffer.alloc(0);
      const complete = keepCarry.slice(0, cut + 1);
      keepCarry = keepCarry.slice(cut + 1);
      return Buffer.from(complete.split('\n').filter((line, index, lines) => index === lines.length - 1 || !dropLine(line)).join('\n'), 'utf8');
    };
    const collect = (parts, inspect) => (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BYTES) stop(new RunnerError('CLI output exceeded the 8 MB limit.', 'output_limit'));
      else if (!failure) {
        parts.push(chunk);
        if (inspect && !intercepted) {
          try {
            if (inspect(chunk) === true) {
              intercepted = true;
              terminate();
            }
          } catch { stop(new RunnerError('Invalid CLI action event.')); }
        }
      }
    };
    // With a line filter, observe every raw chunk first, then retain and count only kept lines.
    const collectFiltered = (parts, inspect) => (chunk) => {
      if (failure) return;
      if (inspect && !intercepted) {
        try {
          if (inspect(chunk) === true) { intercepted = true; terminate(); }
        } catch { stop(new RunnerError('Invalid CLI action event.')); return; }
      }
      const kept = retained(chunk);
      bytes += kept.length;
      if (bytes > MAX_BYTES) stop(new RunnerError('CLI output exceeded the 8 MB limit.', 'output_limit'));
      else if (kept.length) parts.push(kept);
    };
    child.stdout.on('data', keepDecoder ? collectFiltered(stdout, onStdout) : collect(stdout, onStdout));
    child.stderr.on('data', collect(stderr));
    child.stdout.on('error', () => stop(new RunnerError('Could not read CLI output.')));
    child.stderr.on('error', () => stop(new RunnerError('Could not read CLI output.')));
    child.stdin.on('error', () => { if (!intercepted) stop(new RunnerError('CLI closed its prompt input unexpectedly.', 'stdin')); });
    child.once('error', (error) => stop(new RunnerError(error.code === 'ENOENT' ? 'CLI executable is not installed.' : 'CLI executable could not be started.', 'unavailable')));
    // A child may exit while descendants still hold its pipes. Kill the entire group
    // on both success and failure; never let a detached descendant outlive a request.
    child.once('exit', () => killTree(child, true));
    child.once('close', (code) => {
      settled = true;
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
      killTree(child, true);
      if (keepDecoder) { const rest = keepCarry + keepDecoder.end(); if (rest && !dropLine(rest)) stdout.push(Buffer.from(rest, 'utf8')); keepCarry = ''; }
      if (failure) reject(failure);
      else resolveResult({ code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'), bytes, intercepted });
    });
    if (!failure) child.stdin.end(input);
  });
}

// ---------- limit resets ----------
// Verbatim copy of companion/limit-reset.mjs: this bridge is downloaded and run as one standalone file.
// Edit companion/limit-reset.mjs and copy the block; tests/failure-cause.test.mts fails when they differ.
// @limit-reset-begin
const LR_MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const LR_UNIT_MS = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };
const LR_DAY_MS = 86_400_000;

function lrZone(zone) {
  if (typeof zone !== 'string' || !zone.trim()) return undefined;
  try { return new Intl.DateTimeFormat('en-US', { timeZone: zone.trim() }).resolvedOptions().timeZone; } catch { return undefined; }
}
function lrWall(ms, zone) {
  const parts = {};
  for (const part of new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(ms)) parts[part.type] = Number(part.value);
  return { y: parts.year, mo: parts.month, d: parts.day, h: parts.hour % 24, mi: parts.minute, s: parts.second };
}
function lrOffset(ms, zone) {
  const whole = ms - (((ms % 1000) + 1000) % 1000);
  const w = lrWall(whole, zone);
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s) - whole;
}
/** A wall clock time in an IANA zone as UTC ms. Day overflow (d + 1) rolls into the next month. */
function lrFromWall(y, mo, d, h, mi, zone) {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const first = guess - lrOffset(guess, zone);
  return guess - lrOffset(first, zone);
}
/** Epoch seconds or ms (number or digit string), or an ISO date string, as UTC ms. */
export function limitEpoch(value) {
  if (typeof value === 'string' && /^\d{9,13}$/.test(value.trim())) value = Number(value);
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? Math.round(value < 1e11 ? value * 1000 : value) : undefined;
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
}
/** The plan window a limit message or limit type names: five_hour, "5-hour limit", weekly, per-day. */
export function limitWindow(text) {
  const t = typeof text === 'string' ? text : '';
  if (/five[_ -]?hour|\b5[_ -]?hour\b(?!s)|\b5h (?:limit|window)|\bsession limit/i.test(t)) return '5h';
  if (/seven[_ -]?day|\bweekly\b|\bper[_ -]week\b|\b7[_ -]?day (?:limit|window)/i.test(t)) return 'weekly';
  if (/\bdaily\b|per[_ -]day\b/i.test(t)) return 'daily';
  return 'unknown';
}
/** A Codex window length in minutes as a plan window. */
export function limitWindowMinutes(minutes) {
  return minutes === 300 ? '5h' : minutes === 10080 ? 'weekly' : minutes === 1440 ? 'daily' : 'unknown';
}
/** Whether limit wording describes a plan quota (usage) or a short-term request rate (rate). */
export function limitKind(text) {
  const t = typeof text === 'string' ? text : '';
  if (/usage limit|hit your limit|limit resets|limit reached\s*[|·∙•]|(?:five|5)[- ]hour limit|weekly limit|session limit|plan limit|per[_ -]day|\bquota\b/i.test(t)) return 'usage';
  if (/rate[_ -]?limit|too many requests|\b429\b/i.test(t)) return 'rate';
  return undefined;
}

const LR_MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const LR_RELATIVE = /\b(?:try again|retry|resets?|available again)\s+in\s+((?:\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b[\s,]*(?:and\s+)?)+)/i;
const LR_CLOCK = new RegExp(String.raw`\b(?:resets?|try again|available again)\s+(?:at\s+|on\s+)?(?:${LR_MONTH}\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:(\d{4}),?\s+)?(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?(?:\s*([ap])\.?\s?m\b\.?)?(?:\s*\(([A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)*)\))?`, 'i');

/**
 * When a CLI limit resets, from its own message. Handles "resets 3pm", "resets 3:30pm (Europe/Paris)",
 * "limit resets Dec 6, 9am", "Try again at 4:10 PM", "Try again at Dec 6th, 2026 4:10 PM",
 * "try again in 2 hours 13 minutes", "resets in 3h" and "limit reached|<epoch seconds>".
 * A wall time without a zone name is in the CLI host's zone (hostTimeZone). Without one it is read as
 * UTC and marked approx. A clock time earlier than now is the next day.
 * Returns { resetsAt (UTC ms), window, approx } with only the parts it could read.
 */
export function parseCliReset(text, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const t = (typeof text === 'string' ? text : '').replace(/\s+/g, ' ');
  const window = limitWindow(t);
  const result = (resetsAt, approx) => resetsAt === undefined
    ? (window === 'unknown' ? {} : { window })
    : { resetsAt, window, ...(approx ? { approx: true } : {}) };
  const epoch = t.match(/\|\s*(\d{10}|\d{13})\b/) ?? t.match(/"?resets?_?at"?\s*[:=]\s*(\d{10}|\d{13})\b/i);
  if (epoch) return result(limitEpoch(epoch[1]));
  const relative = t.match(LR_RELATIVE);
  if (relative) {
    let total = 0;
    for (const [, amount, unit] of relative[1].matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/gi)) total += Number(amount) * LR_UNIT_MS[unit[0].toLowerCase()];
    if (total > 0) return result(Math.round(now + total));
  }
  const clock = t.match(LR_CLOCK);
  if (clock) {
    const [, monthName, dayText, yearText, hourText, minuteText, meridiem, zoneName] = clock;
    let hour = Number(hourText);
    const minute = minuteText === undefined ? 0 : Number(minuteText);
    const pm = meridiem?.toLowerCase() === 'p';
    const valid = (meridiem || minuteText !== undefined) && minute <= 59 && (meridiem ? hour >= 1 && hour <= 12 : hour <= 23);
    if (valid) {
      if (meridiem) hour = (hour % 12) + (pm ? 12 : 0);
      const named = lrZone(zoneName);
      const host = named ?? lrZone(options.hostTimeZone);
      const zone = host ?? 'UTC';
      const today = lrWall(now, zone);
      let at;
      if (monthName) {
        const month = LR_MONTHS.indexOf(monthName.slice(0, 3).toLowerCase()) + 1;
        const day = Number(dayText);
        const year = yearText ? Number(yearText) : today.y;
        at = lrFromWall(year, month, day, hour, minute, zone);
        if (!yearText && at < now - LR_DAY_MS) at = lrFromWall(year + 1, month, day, hour, minute, zone);
      } else {
        at = lrFromWall(today.y, today.mo, today.d, hour, minute, zone);
        if (at < now) at = lrFromWall(today.y, today.mo, today.d + 1, hour, minute, zone);
      }
      return result(at, !host);
    }
  }
  return result(undefined);
}

function lrExhausted(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return undefined;
  let best;
  for (const slot of ['primary', 'secondary']) {
    const w = snapshot[slot];
    if (!w || typeof w !== 'object') continue;
    const used = w.usedPercent ?? w.used_percent;
    const resetsAt = limitEpoch(w.resetsAt ?? w.resets_at);
    if (typeof used !== 'number' || used < 100 || resetsAt === undefined) continue;
    // With every window spent, the limit lifts when the last of them resets.
    if (!best || resetsAt > best.resetsAt) best = { resetsAt, window: limitWindowMinutes(w.windowDurationMins ?? w.window_minutes) };
  }
  return best;
}
/**
 * A reset from one structured CLI value: a Claude `rate_limit_event` (or its rate_limit_info) with status
 * "rejected" (resetsAt in epoch seconds), a Codex rate limit snapshot whose window is spent, or a usage limit
 * error body with resets_at / resets_in_seconds. Returns {} when the value says nothing about a reset.
 */
export function structuredLimitReset(value, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const info = value.type === 'rate_limit_event' ? value.rate_limit_info : value;
  if (info && typeof info === 'object' && typeof info.status === 'string' && (info.rateLimitType !== undefined || info.resetsAt !== undefined)) {
    if (info.status !== 'rejected') return {};
    const resetsAt = limitEpoch(info.resetsAt);
    const window = limitWindow(typeof info.rateLimitType === 'string' ? info.rateLimitType : '');
    return resetsAt === undefined ? { window } : { resetsAt, window };
  }
  const byId = value.rateLimitsByLimitId && typeof value.rateLimitsByLimitId === 'object' ? value.rateLimitsByLimitId : {};
  const spent = lrExhausted(byId.codex ?? value.rateLimits ?? value.rate_limits ?? value);
  if (spent) return spent;
  const body = value.error && typeof value.error === 'object' && !Array.isArray(value.error) ? value.error : value;
  const at = limitEpoch(body.resets_at ?? body.resetsAt);
  const inSeconds = body.resets_in_seconds ?? body.resetsInSeconds;
  const resetsAt = at ?? (typeof inSeconds === 'number' && Number.isFinite(inSeconds) && inSeconds >= 0 ? Math.round(now + inSeconds * 1000) : undefined);
  if (resetsAt === undefined) return {};
  const minutes = body.window_minutes ?? body.windowDurationMins;
  const window = minutes !== undefined ? limitWindowMinutes(minutes) : limitWindow(`${body.type ?? ''} ${body.message ?? ''}`);
  return { resetsAt, window };
}

function lrMessages(event, out, depth = 0) {
  if (!event || typeof event !== 'object' || depth > 3) return;
  for (const key of ['result', 'message', 'error', 'item']) {
    const value = event[key];
    if (typeof value === 'string') out.push(value);
    else if (key !== 'message' && value && typeof value === 'object') lrMessages(value, out, depth + 1);
  }
}
/**
 * The reset of a failed CLI run, from its raw stdout/stderr. Structured events (Claude rate_limit_event,
 * Codex limit bodies and snapshots) win over text; text is read only from plain lines and from the
 * result/error messages of JSON events, never from model output. The latest structured reset wins.
 */
export function cliLimitReset(provider, output, options = {}) {
  const lines = (typeof output === 'string' ? output : '').split(/\r?\n/);
  const texts = [];
  let structured = {};
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (!trimmed.startsWith('{')) { texts.push(trimmed); continue; }
    let event; try { event = JSON.parse(trimmed); } catch { texts.push(trimmed); continue; }
    const found = structuredLimitReset(event, options);
    if (found.resetsAt !== undefined || (found.window && structured.resetsAt === undefined)) structured = found;
    lrMessages(event, texts);
  }
  if (structured.resetsAt !== undefined) return structured;
  const parsed = parseCliReset(texts.join('\n'), { ...options, provider });
  if ((!parsed.window || parsed.window === 'unknown') && structured.window && structured.window !== 'unknown') return { ...parsed, window: structured.window };
  return parsed;
}
// @limit-reset-end

/** Extra fields for a rate_limit RunnerError: window, resetsAt (UTC ms) and resetApprox. The message stays the same. */
function limitDetails(provider, output) {
  try {
    // The CLI prints wall times in its own zone, and this bridge runs on that same computer.
    const reset = cliLimitReset(provider, output, { hostTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    const kind = /"type"\s*:\s*"rate_limit_event"[^\n]*"status"\s*:\s*"rejected"/.test(output) ? 'usage' : limitKind(output);
    return { window: reset.window ?? 'unknown', ...(reset.resetsAt !== undefined ? { resetsAt: reset.resetsAt, resetApprox: reset.approx === true } : {}), ...(kind ? { limitKind: kind } : {}) };
  } catch { return { window: 'unknown' }; }
}

/** CLI wording for a prompt over the model's context window (Claude "Prompt is too long", Codex context window errors). */
const CONTEXT_OVERFLOW = /prompt is too long|input is too long|context[_ ]length[_ ]exceeded|maximum context length|context window (?:is )?(?:exceeded|full)|exceeds? the context window|request_too_large/i;

/** The RunnerError for a failed CLI run. A too-long prompt is also marked contextOverflow; its message and code stay as they were. */
function diagnostic(provider, output, fallback) {
  const error = cliFailure(provider, output, fallback);
  if (CONTEXT_OVERFLOW.test(output)) error.contextOverflow = true;
  return error;
}

function cliFailure(provider, output, fallback) {
  // Required MCP startup failure is separate from subscription authentication.
  // In particular, a loopback 401/403 must not ask the customer to log in again.
  if (/required MCP servers failed to initialize/i.test(output)) {
    const auth = /HTTP (?:401|403)\b/.test(output);
    return new RunnerError(`${LABEL[provider]} ${auth ? 'could not authenticate with' : 'could not connect to'} the Swarm tool bridge. Update Swarm or reconnect your computer bridge in Settings > Models & access. The requested app action was not started.`, auth ? 'mcp_auth' : 'mcp_startup');
  }
  if (/prompt was flagged as potentially violating (?:our|the) usage policy|\b(?:content|safety)_policy_violation\b/i.test(output)) {
    return new RunnerError(`${LABEL[provider]} declined this request under its usage policy. Review the request in the official CLI. No API fallback was used.`, 'policy');
  }
  if (/rate.?limit|too many requests|\b429\b|quota.{0,30}(?:exceed|reach)|(?:usage|subscription) limit|hit your limit/i.test(output)) {
    return Object.assign(new RunnerError(`${LABEL[provider]} subscription rate limit reached. Try again later.`, 'rate_limit'), limitDetails(provider, output));
  }
  if (/unauthenticated|not (?:logged|signed) in|authentication.{0,30}(?:fail|error|requir)|(?:token|credentials?).{0,30}(?:expired|invalid)|(?:sign|log) in (?:again|to)|\b401\b/i.test(output)) {
    return new RunnerError(`${LABEL[provider]} subscription authentication failed. Sign in again using the official CLI.`, 'auth');
  }
  if (/unexpected argument|unknown (?:option|argument|feature)|unrecognized (?:option|argument)|unsupported (?:option|feature)|invalid configuration|error (?:loading|parsing) config/i.test(output)) {
    return new RunnerError(`${LABEL[provider]} CLI does not support the required isolated configuration. Update the official CLI.`, 'configuration');
  }
  return new RunnerError(fallback);
}

function executable(provider, options) {
  const path = options[`${provider}Path`];
  if (path !== undefined && (typeof path !== 'string' || !path || path.includes('\0'))) throw new RunnerError('Invalid local CLI executable path.');
  return path === undefined ? provider : isAbsolute(path) ? path : resolve(path);
}

async function providerStatus(provider, options, cwd, signal, timeoutMs = AUTH_TIMEOUT_MS, strictStatus = false) {
  const result = { installed: true, authenticated: false, subscription: false };
  try {
    // Hosted Linux profiles use file credentials. A new or signed-out profile
    // has nothing to verify, so do not turn CLI startup failures into auth errors.
    // Saved credentials still require the official probe, including its errors.
    if (provider === 'claude' && strictStatus && options.fileCredentials === true && process.platform === 'linux' && options.env?.CLAUDE_CONFIG_DIR) {
      result.hasSavedState = await stat(join(options.env.CLAUDE_CONFIG_DIR, '.credentials.json')).then(() => true, error => {
        if (error.code === 'ENOENT') return false;
        throw error;
      });
    }
    const args = provider === 'codex' ? ['login', 'status'] : ['auth', 'status', '--json'];
    if (provider === 'codex' && options.fileCredentials === true) args.push('-c', 'cli_auth_credentials_store="file"');
    const output = await deadline(signal, timeoutMs, (authSignal) => execute(executable(provider, options), args, { cwd, env: childEnvironment(options.env), signal: authSignal }));
    aborted(signal);
    if (strictStatus && ![0, 1].includes(output.code)) throw new RunnerError('Status unavailable. Retry.');
    if (provider === 'codex') {
      const text = `${output.stdout}\n${output.stderr}`.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
      const chatgpt = /(?:^|\n)\s*Logged in using ChatGPT[ \t]*(?:\r?\n|$)/i.test(text);
      if (strictStatus && !/Logged in using|Not logged in/i.test(text)) throw new RunnerError('Status unavailable. Retry.');
      if (strictStatus && /Logged in using/i.test(text) && output.code !== 0) throw new RunnerError('Status unavailable. Retry.');
      const api = /(?:API[ -]?key|access token)/i.test(text);
      result.authenticated = output.code === 0 && (chatgpt || /Logged in using/i.test(text));
      result.subscription = output.code === 0 && chatgpt && !api;
    } else {
      let status;
      try { status = JSON.parse(output.stdout); } catch {}
      if (strictStatus && (typeof status?.loggedIn !== 'boolean' || status.loggedIn && output.code !== 0)) throw new RunnerError('Status unavailable. Retry.');
      result.authenticated = output.code === 0 && status?.loggedIn === true;
      if (result.authenticated && result.hasSavedState === false) result.hasSavedState = true;
      // authMethod alone cannot rule out Console OAuth on every CLI version.
      // Require explicit plan evidence before allowing subscription generation.
      const plan = status && Object.hasOwn(status, 'subscriptionType') && CLAUDE_PLANS.has(status.subscriptionType);
      result.subscription = result.authenticated && status.authMethod === 'claude.ai' && plan;
    }
    // A missing login is the common case after a server profile is created; only a
    // present-but-unrecognized login indicates the wrong account or an outdated CLI.
    if (!result.subscription && (!strictStatus || result.authenticated)) result.error = result.authenticated ? SUBSCRIPTION_REQUIRED[provider]
      : `${LABEL[provider]} is not signed in here yet. Use Login to sign in with your ${provider === 'claude' ? 'Claude' : 'ChatGPT'} subscription account.`;
  } catch (error) {
    aborted(signal);
    result.installed = !(error instanceof RunnerError && error.code === 'unavailable');
    result.error = safeError(error);
    if (provider === 'claude' && result.installed && result.hasSavedState === false) delete result.error;
  }
  return result;
}

/** Read-only auth probes. Options: { codexPath, claudePath, env, signal }. */
export async function checkProviders(options = {}) {
  return Object.fromEntries(await Promise.all(['codex', 'claude'].map(async (provider) => {
    aborted(options.signal);
    const cwd = await mkdtemp(join(tmpdir(), 'swarm-cli-status-'));
    try {
      return [provider, await providerStatus(provider, options, cwd, options.signal, Math.min(25_000, options.statusTimeoutMs || 12_000), true)];
    }
    finally { await rm(cwd, { recursive: true, force: true }); }
  })));
}

// Read-only control protocols: no prompt, turn, native tool, or model inference is sent.
// Keep stdin open for replies, and stop the entire child group before returning.
async function controlSession(provider, args, options, cwd, signal, work) {
  aborted(signal);
  const child = spawn(executable(provider, options), args, { cwd, env: childEnvironment(options.env), detached: process.platform !== 'win32', windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let next = 0, buffer = '', bytes = 0, failure;
  const fail = error => { failure = error; for (const p of pending.values()) p.reject(error); pending.clear(); killTree(child, true); };
  const abort = () => fail(cancelled());
  const closed = new Promise(resolve => child.once('close', resolve));
  child.on('error', () => fail(new RunnerError('CLI catalog could not be started. Update the official CLI.')));
  child.stdin.on('error', () => fail(new RunnerError('CLI catalog connection closed.')));
  child.stdout.on('error', () => fail(new RunnerError('CLI catalog output closed.')));
  child.stderr.on('error', () => fail(new RunnerError('CLI catalog output closed.')));
  child.once('exit', () => fail(new RunnerError('CLI catalog connection closed. Update the official CLI.')));
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  const count = chunk => { bytes += chunk.length; if (bytes > MAX_BYTES) fail(new RunnerError('CLI catalog exceeded the output limit.')); };
  child.stderr.on('data', count);
  const decoder = new StringDecoder('utf8');
  child.stdout.on('data', chunk => {
    count(chunk); if (failure) return;
    buffer += decoder.write(chunk);
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      if (!line.trim()) continue;
      let event; try { event = JSON.parse(line); } catch { fail(new RunnerError('CLI returned an invalid catalog.')); return; }
      const reply = provider === 'claude' ? event.type === 'control_response' && event.response : event;
      const id = provider === 'claude' ? reply?.request_id : reply?.id;
      const p = pending.get(id); if (!p) continue;
      pending.delete(id);
      if (reply.error || reply.subtype === 'error') p.reject(new RunnerError('The CLI could not report this account information.'));
      else p.resolve(provider === 'claude' ? reply.response : reply.result);
    }
  });
  const send = value => child.stdin.write(JSON.stringify(value) + '\n');
  const request = (method, params = {}, timeoutMs) => new Promise((resolve, reject) => {
    if (failure) { reject(failure); return; }
    const id = String(++next);
    const timer = timeoutMs ? setTimeout(() => { pending.delete(id); reject(new RunnerError('CLI account information is unavailable.', 'timeout')); }, timeoutMs) : undefined;
    pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
    send(provider === 'claude' ? { type: 'control_request', request_id: id, request: { subtype: method, ...params } } : { id, method, params });
  });
  try { return await work(request, send); }
  finally { signal.removeEventListener('abort', abort); killTree(child, true); await closed; }
}

const modelId = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:[\]-]{0,119}$/.test(value);
const EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
/** This bridge passes Codex's 'ultra' level (`-c model_reasoning_effort="ultra"`). The server checks this before sending it. */
export const CODEX_ULTRA = true;
const effortList = values => Array.isArray(values) ? [...new Set(values.filter(v => EFFORTS.has(v)))] : [];
const safeLabel = value => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 160) : '';
const percent = n => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1000;
/** ISO strings, or epoch seconds/milliseconds (the raw limits[] array uses seconds). */
function resetTime(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value < 1e11 ? value * 1000 : value;
  if (typeof value !== 'string' || !value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}
// The same windows Claude Code's own /usage screen shows, in the same order. seven_day_oauth_apps is not shown there.
const CLAUDE_OBJECT_WINDOWS = [
  ['five_hour', 'Session limit', 'session'], ['seven_day', 'Weekly limit', 'weekly'],
  ['seven_day_sonnet', 'Weekly limit · Sonnet', 'weekly'], ['seven_day_opus', 'Weekly limit · Opus', 'weekly'],
];
function claudeLimitKind(...values) {
  const text = values.filter(value => typeof value === 'string').join(' ').toLowerCase();
  return /five_hour|5_?h|session/.test(text) ? 'session' : /seven_day|week/.test(text) ? 'weekly' : null;
}
/**
 * Claude `get_usage` plan windows: { label, usedPercent, resetsAt, kind }. A null utilization is unknown,
 * never 0. `reason` says why nothing was readable, without any account data. Only `rate_limits_available: false`
 * means plan limits do not apply (not-available). `rate_limits: null` with limits available means Claude Code
 * could not fetch them right now (its usage endpoint failed or was rate limited and it had no earlier answer in
 * that process): not-reported, which is "no reading yet", never "not shared".
 */
export function claudeUsageWindows(result) {
  if (!result || typeof result !== 'object') return { windows: [], reason: 'invalid-response' };
  if (result.rate_limits_available === false) return { windows: [], reason: 'not-available' };
  const limits = result.rate_limits;
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) return { windows: [], reason: 'not-reported' };
  const windows = [];
  for (const [key, label, kind] of CLAUDE_OBJECT_WINDOWS) {
    const w = limits[key];
    if (w && percent(w.utilization)) windows.push({ label, kind, usedPercent: w.utilization, resetsAt: resetTime(w.resets_at) });
  }
  if (Array.isArray(limits.model_scoped)) for (const w of limits.model_scoped) {
    const name = safeLabel(w?.display_name).trim();
    if (name && percent(w.utilization)) windows.push({ label: `Weekly limit · ${name}`, kind: 'weekly', usedPercent: w.utilization, resetsAt: resetTime(w.resets_at) });
  }
  // Raw limits[] entries (percent, epoch-second resets) only when no documented window was reported.
  if (!windows.length && Array.isArray(limits.limits)) for (const w of limits.limits) {
    if (!w || typeof w !== 'object' || !percent(w.percent)) continue;
    const kind = claudeLimitKind(w.kind, w.group);
    const model = safeLabel(w.scope?.model?.display_name).trim();
    const base = kind === 'session' ? 'Session limit' : kind === 'weekly' ? 'Weekly limit' : [w.group, w.kind].filter(v => typeof v === 'string').map(v => safeLabel(v).replaceAll('_', ' ')).join(' · ') || 'Plan limit';
    windows.push({ label: model ? `${base} · ${model}` : base, ...(kind ? { kind } : {}), usedPercent: w.percent, resetsAt: resetTime(w.resets_at) });
  }
  return windows.length ? { windows } : { windows, reason: 'no-windows' };
}

const fraction = n => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 10;
const asPercent = n => Math.round(n * 10_000) / 100;
/**
 * Claude plan windows from a turn's stream-json `rate_limit_event`. Claude Code reads them from the
 * anthropic-ratelimit-unified-* headers of the turn's own API responses: `rate_limit_info.unifiedWindows`
 * { five_hour, seven_day } with utilization as a fraction of the window (1 is the whole window) and resetsAt
 * in epoch seconds. Without unifiedWindows, the top-level utilization describes the currently limiting window.
 * Nothing readable is no windows, never 0.
 */
export function claudeRateLimitWindows(info) {
  if (!info || typeof info !== 'object' || Array.isArray(info)) return [];
  const windows = [];
  const unified = info.unifiedWindows && typeof info.unifiedWindows === 'object' && !Array.isArray(info.unifiedWindows) ? info.unifiedWindows : {};
  for (const [key, label, kind] of CLAUDE_OBJECT_WINDOWS.slice(0, 2)) {
    const w = unified[key];
    if (w && typeof w === 'object' && fraction(w.utilization)) windows.push({ label, kind, usedPercent: asPercent(w.utilization), resetsAt: resetTime(w.resetsAt) });
  }
  if (!windows.length && fraction(info.utilization)) {
    const known = CLAUDE_OBJECT_WINDOWS.find(([key]) => key === info.rateLimitType);
    if (known) windows.push({ label: known[1], kind: known[2], usedPercent: asPercent(info.utilization), resetsAt: resetTime(info.resetsAt) });
  }
  return windows;
}
/** The latest readable `rate_limit_event` of one Claude turn, as a plan usage reading. */
export function observedClaudeRateLimits(now = Date.now) {
  const decoder = new StringDecoder('utf8');
  let buffer = '', latest = null;
  return {
    observe(chunk) {
      buffer += decoder.write(chunk);
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        if (!line.includes('"rate_limit_event"')) continue;
        let event; try { event = JSON.parse(line); } catch { continue; }
        if (event?.type !== 'rate_limit_event') continue;
        const windows = claudeRateLimitWindows(event.rate_limit_info);
        if (windows.length) latest = { available: true, checkedAt: now(), windows, source: 'turn' };
      }
      // Only complete lines matter; a huge unfinished line without the event type is not kept.
      if (buffer.length > 65_536 && !buffer.includes('"rate_limit_event"')) buffer = '';
    },
    reading: () => latest,
  };
}

/** Codex windows are named by their length, never by slot: 300 minutes is the session window, 10080 the week. */
export function codexWindowLabel(minutes) {
  if (!Number.isFinite(minutes) || minutes <= 0) return { label: 'Plan limit' };
  if (minutes === 300) return { label: 'Session limit', kind: 'session' };
  if (minutes === 10080) return { label: 'Weekly limit', kind: 'weekly' };
  if (minutes % 1440 === 0) return { label: `${minutes / 1440}-day limit` };
  if (minutes % 60 === 0) return { label: `${minutes / 60}-hour limit` };
  return { label: `${minutes}-minute limit` };
}
function codexWindow(w, suffix) {
  if (!w || typeof w !== 'object') return null;
  const used = w.usedPercent ?? w.used_percent;
  if (!percent(used)) return null;
  const { label, kind } = codexWindowLabel(w.windowDurationMins ?? w.window_minutes);
  return { label: suffix ? `${label} · ${suffix}` : label, ...(kind ? { kind } : {}), usedPercent: used, resetsAt: resetTime(w.resetsAt ?? w.resets_at) };
}
/**
 * Codex plan windows from `account/rateLimits/read` (camelCase: usedPercent, windowDurationMins, resetsAt in
 * epoch seconds) or a `rate_limits` snapshot (snake_case: used_percent, window_minutes, resets_at).
 * The main bucket is `rateLimitsByLimitId.codex` or `rateLimits`; other metered buckets keep their name.
 */
export function codexUsageWindows(result) {
  if (!result || typeof result !== 'object') return { windows: [], reason: 'invalid-response' };
  const byId = result.rateLimitsByLimitId && typeof result.rateLimitsByLimitId === 'object' ? result.rateLimitsByLimitId : {};
  const main = byId.codex ?? result.rateLimits ?? result.rate_limits ?? (result.primary || result.secondary ? result : null);
  const buckets = [[main, null], ...Object.entries(byId).filter(([id, bucket]) => id !== 'codex' && bucket && bucket !== main
    && !(main && bucket.limitId && bucket.limitId === main.limitId)).map(([id, bucket]) => [bucket, safeLabel(bucket.limitName || id).trim() || null])];
  const windows = buckets.flatMap(([bucket, suffix]) => bucket ? ['primary', 'secondary'].map(slot => codexWindow(bucket[slot], suffix)).filter(Boolean) : []);
  const plan = safeLabel(main?.planType ?? main?.plan_type) || null;
  if (!main) return { windows, plan, reason: windows.length ? undefined : 'not-reported' };
  return windows.length ? { windows, plan } : { windows, plan, reason: 'no-windows' };
}

const SERVICE_TIER = /^[a-z][a-z0-9_-]{0,39}$/;
/** Model, effort and Fast arguments for `codex exec`. Values were validated by validateParams. */
export function codexSelectionArgs(params) {
  const args = [];
  if (params.model && params.model !== 'default') args.push('--model', params.model);
  if (params.effort) args.push('-c', `model_reasoning_effort=${JSON.stringify(params.effort)}`);
  // Fast uses the service tier the CLI advertises for this model (for example "priority").
  if (params.fast === true && params.serviceTier) args.push('-c', `service_tier=${JSON.stringify(params.serviceTier)}`);
  return args;
}
/** Model, effort and Fast arguments for `claude -p`. */
export function claudeSelectionArgs(params) {
  const args = [];
  if (params.model) args.push('--model', params.model);
  if (params.effort) args.push('--effort', params.effort);
  if (params.fast === true) args.push('--fast-mode', 'on');
  return args;
}

/**
 * Claude reports its default as an alias ("Default (recommended)") whose description names the
 * model it uses ("Use the default model (currently Opus 5.5)"). Show that exact model: reuse its own
 * row when Claude also lists it, otherwise name the alias after it. Never invent a name.
 */
export function resolveClaudeDefault(raw, models) {
  const alias = models.find(m => m.id === 'claude/default');
  if (!alias) return { models, defaultModel: null };
  const entry = Array.isArray(raw) ? raw.find(m => m?.value === 'default') : undefined;
  const currently = typeof entry?.description === 'string' ? /currently ([^)\u00b7\n]+?)\s*(?:\)|\u00b7|$)/i.exec(entry.description)?.[1]?.trim() : undefined;
  const same = models.find(m => m !== alias && ((alias.resolvedModel && m.resolvedModel === alias.resolvedModel)
    || (currently && m.name.toLowerCase() === safeLabel(currently).toLowerCase())));
  if (same) return { models: models.filter(m => m !== alias), defaultModel: same.id };
  const name = currently ? safeLabel(currently) : /^default\b/i.test(alias.name) ? 'Claude Code default' : alias.name;
  return { models: models.map(m => m === alias ? { ...m, name } : m), defaultModel: alias.id };
}

/**
 * Claude's initialize catalog to picker rows: each model's own effort levels (supportsEffort and
 * supportedEffortLevels, never Codex's ultra), and Fast only where Claude reports supportsFastMode.
 */
export function claudeCatalogModels(raw) {
  return raw.filter(m => modelId(m?.value)).map(m => ({ id: `claude/${m.value}`, name: safeLabel(m.displayName) || m.value, ...(modelId(m.resolvedModel) ? { resolvedModel: m.resolvedModel } : {}),
    efforts: m.supportsEffort ? effortList(m.supportedEffortLevels).filter(e => e !== 'ultra') : [], defaultEffort: null, vision: true, ...(m.supportsFastMode === true ? { fast: true } : {}) }));
}

/** Current account's picker and usage. No hardcoded model versions or quota estimates. */
export const CODEX_EXEC_ONLY = true;
export const NATIVE_WEB_SEARCH = true;
const CLAUDE_USAGE_TIMEOUT_MS = 18_000;
export async function readCatalog(params, options = {}) {
  const provider = params?.provider;
  if (!Object.hasOwn(LABEL, provider)) throw new RunnerError('Provider must be codex or claude.');
  return deadline(options.signal, 28_000, async signal => {
    const cwd = await mkdtemp(join(tmpdir(), 'swarm-cli-catalog-'));
    try {
      const status = await providerStatus(provider, options, cwd, signal);
      if (!status.subscription) throw new RunnerError(status.error, 'auth');
      // Codex login status verifies the CLI's subscription. Model discovery and
      // quota require authenticated app-server APIs, which hosted services cannot use.
      // This is an execution alias, not an invented model or account catalog.
      if (provider === 'codex') return {
        complete: false,
        models: [{ id: 'codex/default', name: 'Codex CLI default', efforts: [], defaultEffort: null, vision: true }],
        defaultModel: 'codex/default', plan: null,
        usage: { windows: [], available: false, checkedAt: Date.now() },
      };
      const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--setting-sources', '', '--permission-mode', 'dontAsk', '--no-session-persistence', '--disable-slash-commands', '--safe-mode', '--settings', '{"disableAllHooks":true,"forceLoginMethod":"claudeai"}'];
      return await controlSession(provider, args, options, cwd, signal, async (request) => {
        let models, plan = null, windows = [], defaultModel = null;
        const init = await request('initialize');
        if (!claudeCatalogPlan(init?.account?.subscriptionType) || (init.account.apiProvider && init.account.apiProvider !== 'firstParty') || init.account.tokenSource === 'none') throw new RunnerError('Claude subscription authentication changed. Sign in again.', 'auth');
        if (!Array.isArray(init?.models)) throw new RunnerError('Claude returned an invalid model catalog.');
        plan = safeLabel(init.account?.subscriptionType) || null;
        models = claudeCatalogModels(init.models);
        ({ models, defaultModel } = resolveClaudeDefault(init.models, models));
        // Claude's own usage read allows 5s per attempt with retries, so a 5s budget here gave up on slow but
        // successful reads. Older CLIs reject get_usage; that only leaves usage unreported.
        let reason;
        try {
          const result = await request('get_usage', { skip_behaviors: true }, CLAUDE_USAGE_TIMEOUT_MS);
          ({ windows, reason } = claudeUsageWindows(result));
          plan = safeLabel(result?.subscription_type) || plan;
        } catch (error) { aborted(signal); reason = error?.code === 'timeout' ? 'timeout' : 'request-failed'; }
        aborted(signal);
        return { complete: true, models, defaultModel, plan, usage: { windows, available: windows.length > 0, checkedAt: Date.now(), ...(reason ? { reason } : {}) } };
      });
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });
}

/**
 * Plan usage for one provider, read through the signed-in official CLI without a prompt or a turn.
 * Codex: `codex app-server` → `account/read` (must be a ChatGPT login) → `account/rateLimits/read`.
 * Owner decision t209u (2026-12-04) allows this read; generation still uses `codex exec` only.
 */
export const CODEX_USAGE = true;
/** Claude replies stream while written (fine-grained tool input streaming). Bridges without it need a fresh download. */
export const CLAUDE_LIVE_PREVIEW = true;
/** S22: this bridge runs a named plan account in its own profile folder (params.account). Older bridges lack it. */
export const PLAN_ACCOUNTS = true;
const PLAN_ACCOUNT_KEY = /^[a-z0-9][a-z0-9-]{0,39}$/;

/**
 * S22 (multi_plan_accounts): the environment for a plan account on this computer. Each account has its own folder
 * (SWARM_PLAN_ACCOUNTS_DIR, default ~/.swarm/plan-accounts/<key>) holding HOME, CLAUDE_CONFIG_DIR, CODEX_HOME and the
 * XDG folders. No key or 'legacy': the base environment, as before. A malformed key, or an account this computer never
 * signed in, fails closed and never runs on the default profile. On macOS Claude Code keeps its sign-in in the
 * Keychain, shared by every folder, so a second Claude account cannot be told apart there: it is refused.
 */
export async function planAccountEnvironment(account, base = process.env, provider = undefined, platform = process.platform) {
  if (account === undefined || account === null || account === 'legacy') return undefined;
  if (typeof account !== 'string' || !PLAN_ACCOUNT_KEY.test(account)) throw new RunnerError('This plan account is not available. Choose another account to continue. No other account was used.', 'configuration');
  if (provider === 'claude' && platform === 'darwin') throw new RunnerError('On a Mac, Claude Code keeps one sign-in in the Keychain, so a second Claude account cannot run on this computer. Sign it in on the Swarm server instead. No other account was used.', 'configuration');
  const root = base.SWARM_PLAN_ACCOUNTS_DIR || join(base.HOME || homedir(), '.swarm', 'plan-accounts');
  const home = join(root, account);
  const info = await stat(home).catch(() => null);
  if (!info?.isDirectory()) throw new RunnerError('This computer has no sign-in for this plan account. Sign in to it on this computer, or choose another account to continue. No other account was used.', 'configuration');
  return { ...base, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEX_HOME: join(home, '.codex'),
    XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), XDG_DATA_HOME: join(home, '.local/share'), XDG_STATE_HOME: join(home, '.local/state') };
}
export async function readUsage(params, options = {}) {
  if (params?.provider !== 'codex') throw new RunnerError('Usage reads are available for Codex only.');
  return deadline(options.signal, 25_000, async signal => {
    const cwd = await mkdtemp(join(tmpdir(), 'swarm-cli-usage-'));
    try {
      const args = ['app-server', '-c', 'forced_login_method="chatgpt"', '-c', 'model_provider="openai"', '-c', 'features.hooks=false', '-c', 'features.plugins=false',
        '-c', 'features.apps=false', '-c', 'web_search="disabled"', '-c', 'mcp_servers={}', '-c', 'notify=[]'];
      if (options.fileCredentials === true) args.push('-c', 'cli_auth_credentials_store="file"');
      return await controlSession('codex', args, options, cwd, signal, async (request, send) => {
        await request('initialize', { clientInfo: { name: 'swarm', version: '1.0.0' } }, 10_000);
        send({ method: 'initialized' });
        const account = await request('account/read', { refreshToken: false }, 10_000);
        if (account?.account?.type !== 'chatgpt') return { available: false, checkedAt: Date.now(), windows: [], plan: null, reason: 'not-available' };
        let result, reason;
        try { result = await request('account/rateLimits/read', null, CODEX_USAGE_TIMEOUT_MS); }
        catch (error) { aborted(signal); reason = error?.code === 'timeout' ? 'timeout' : 'request-failed'; }
        aborted(signal);
        const parsed = result ? codexUsageWindows(result) : { windows: [], plan: null, reason };
        const plan = parsed.plan || safeLabel(account.account.planType) || null;
        return { available: parsed.windows.length > 0, checkedAt: Date.now(), windows: parsed.windows, plan, ...(parsed.reason ? { reason: parsed.reason } : {}) };
      });
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });
}
const CODEX_USAGE_TIMEOUT_MS = 15_000;

function validateParams(params) {
  if (!params || typeof params !== 'object' || !Object.hasOwn(LABEL, params.provider)) throw new RunnerError('Provider must be codex or claude.');
  if (typeof params.prompt !== 'string' || !params.prompt.trim()) throw new RunnerError('A nonempty prompt is required.');
  if (!params.schema || typeof params.schema !== 'object' || Array.isArray(params.schema)) throw new RunnerError('A JSON Schema object is required.');
  if (!Number.isSafeInteger(params.timeoutMs) || params.timeoutMs < 0 || params.timeoutMs > MAX_TIMEOUT_MS) throw new RunnerError('timeoutMs must be 0 (no generation deadline) or an integer from 1 to 900000.');
  if (params.model !== undefined && !modelId(params.model)) throw new RunnerError('Invalid CLI model.');
  if (params.effort !== undefined && !EFFORTS.has(params.effort)) throw new RunnerError('Invalid CLI effort.');
  // Ultra is a Codex level. Claude Code's --effort has no such value.
  if (params.effort === 'ultra' && params.provider !== 'codex') throw new RunnerError('Invalid CLI effort.');
  if (params.fast !== undefined && typeof params.fast !== 'boolean') throw new RunnerError('Invalid CLI fast mode.');
  if (params.serviceTier !== undefined && (typeof params.serviceTier !== 'string' || !SERVICE_TIER.test(params.serviceTier))) throw new RunnerError('Invalid CLI service tier.');
  if (params.actionNames !== undefined && (!Array.isArray(params.actionNames) || params.actionNames.some(name => typeof name !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(name)))) throw new RunnerError('Invalid Swarm action manifest.');
  const nativeTools = params.nativeTools === undefined ? [] : params.nativeTools;
  if (!Array.isArray(nativeTools) || nativeTools.length > 512) throw new RunnerError('Invalid native tool manifest.');
  const names = new Set();
  for (const tool of nativeTools) {
    if (!tool || typeof tool.name !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(tool.name) || names.has(tool.name)
      || (tool.description !== undefined && typeof tool.description !== 'string')
      || !tool.parameters || typeof tool.parameters !== 'object' || Array.isArray(tool.parameters)) throw new RunnerError('Invalid native tool manifest.');
    names.add(tool.name);
  }
  let schema, manifest;
  try { schema = JSON.stringify(params.schema); manifest = JSON.stringify(nativeTools); } catch { throw new RunnerError('Schema must be serializable JSON.'); }
  let bytes = Buffer.byteLength(params.prompt) + Buffer.byteLength(schema) + Buffer.byteLength(manifest) + Buffer.byteLength(JSON.stringify(params.actionNames ?? []));
  if (params.images !== undefined && (!Array.isArray(params.images) || params.images.length > 16)) throw new RunnerError('images must contain at most 16 images.');
  const images = (params.images ?? []).map((image) => {
    if (!image || !Object.hasOwn(IMAGE_EXT, image.mediaType) || typeof image.data !== 'string' || !image.data.length || image.data.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(image.data)) throw new RunnerError('Images require a supported mediaType and valid base64 data.');
    bytes += Buffer.byteLength(image.data);
    return image;
  });
  if (bytes > MAX_BYTES) throw new RunnerError('CLI input exceeded the 8 MB limit.');
  return { ...params, schema, images, nativeTools: JSON.parse(manifest) };
}

// Streamable HTTP MCP, kept inline because personal pairing downloads this file
// alone. A new authenticated loopback server belongs to exactly one generation;
// neither prompts nor remote parameters can select its endpoint or executable.
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (object(value)) return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  return JSON.stringify(value);
}
function mcpContent(output) {
  if (!Array.isArray(output)) {
    const text = typeof output === 'string' ? output : JSON.stringify(output ?? null);
    if (typeof text !== 'string') throw new RunnerError('Invalid native tool result.');
    return [{ type: 'text', text }];
  }
  return output.map(part => {
    if (part?.type === 'input_text' && typeof part.text === 'string') return { type: 'text', text: part.text };
    if (part?.type === 'input_image' && typeof part.image_url === 'string') {
      const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,((?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?)$/.exec(part.image_url);
      if (match && match[2]) return { type: 'image', mimeType: match[1], data: match[2] };
    }
    throw new RunnerError('Invalid native tool content. Only text and inline images are supported.');
  });
}

async function nativeMcp(params, options, controller) {
  if (typeof options.onToolCall !== 'function') throw new RunnerError('Native tools require an application tool handler.');
  const signal = controller.signal, token = randomBytes(32).toString('hex'), prefix = randomUUID();
  const tools = params.nativeTools.map(tool => ({ name: tool.name, ...(tool.description ? { description: tool.description } : {}), inputSchema: tool.parameters,
    // Official Claude extension keeps large application results inline; Read is
    // deliberately disabled. Bound text below its documented 500k ceiling too.
    ...(params.provider === 'claude' ? { _meta: { 'anthropic/maxResultSizeChars': 500000 } } : {}) }));
  const names = new Set(tools.map(tool => tool.name)), calls = new Map();
  let listed = false, closed = false, stopping = false, stopTimer, queue = Promise.resolve(), callBytes = 0;
  const stopReason = new RunnerError('Native generation stopped by the application.', 'native_stop');
  const fail = error => {
    if (!signal.aborted && !closed) controller.abort(error instanceof RunnerError ? error : new RunnerError('Native tool execution failed.'));
  };
  const bounded = work => new Promise((resolveResult, reject) => {
    const abort = () => reject(signal.reason instanceof RunnerError ? signal.reason : cancelled());
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) { abort(); signal.removeEventListener('abort', abort); return; }
    Promise.resolve().then(work).then(resolveResult, reject).finally(() => signal.removeEventListener('abort', abort));
  });
  const toolCall = request => {
    const args = request.params?.arguments ?? {}, name = request.params?.name;
    if (!names.has(name) || !object(args)) return Promise.resolve({ error: { code: -32602, message: 'Unknown native tool or invalid arguments.' } });
    const key = typeof request.id + ':' + request.id, payload = canonical({ name, arguments: args }), previous = calls.get(key);
    if (previous) return previous.payload === payload ? previous.result : Promise.resolve({ error: { code: -32602, message: 'Tool call ID was reused with different arguments.' } });
    callBytes += Buffer.byteLength(payload);
    if (calls.size >= 4096 || callBytes > MAX_BYTES) throw new RunnerError('Native tool requests exceeded the generation limit.');
    const result = queue.then(async () => {
      aborted(signal);
      // Fence admission immediately, including requests already queued behind the
      // approval. Leave them pending until shutdown so none can overtake its reply.
      if (stopping) return bounded(() => new Promise(() => {}));
      const reply = await bounded(() => options.onToolCall({ id: prefix + ':' + key, name, arguments: args }));
      aborted(signal);
      if (!object(reply) || !Object.hasOwn(reply, 'output') || (reply.stop !== undefined && typeof reply.stop !== 'boolean')
        || (reply.isError !== undefined && typeof reply.isError !== 'boolean')) throw new RunnerError('Invalid native tool result.');
      if (reply.stop === true) stopping = true;
      const content = mcpContent(reply.output);
      if (params.provider === 'claude') {
        let remaining = reply.isError ? 9000 : 400000, truncated = false;
        for (const part of content) if (part.type === 'text') {
          if (part.text.length > remaining) { part.text = part.text.slice(0, remaining); truncated = true; }
          remaining -= part.text.length;
        }
        if (truncated) content.push({ type: 'text', text: '\n[Swarm truncated this tool result to keep it inline. Request a smaller result or use the application tool to paginate. Do not read local files.]' });
      }
      if (stopping) content.push({ type: 'text', text: 'This turn has ended. Stop using tools and wait for Swarm to continue. Only the tool result establishes whether an action executed.' });
      const response = { result: { content, ...(reply.isError ? { isError: true } : {}), ...(stopping ? { _meta: { 'swarm/stop': true } } : {}) } };
      if (Buffer.byteLength(JSON.stringify(response)) > MAX_BYTES) throw new RunnerError('Native tool result exceeded the 8 MB limit.');
      return response;
    });
    // Serialize callbacks: a stop boundary cannot race a later action. Cache the
    // promise before executing so retried HTTP IDs never execute a tool twice.
    queue = result.catch(error => { fail(error); });
    calls.set(key, { payload, result });
    return result;
  };
  const server = createServer(async (req, res) => {
    const status = code => { res.writeHead(code); res.end(); };
    try {
      if (closed || signal.aborted) { status(503); return; }
      const address = server.address();
      if (req.url !== '/mcp' || req.headers.host !== `127.0.0.1:${address.port}`) { status(404); return; }
      if (req.headers.authorization !== `Bearer ${token}` || (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`)) { status(403); return; }
      if (req.method !== 'POST') { status(405); return; }
      if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) { status(415); return; }
      const chunks = []; let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > MAX_BYTES) { status(413); return; }
        chunks.push(chunk);
      }
      let request;
      try { request = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { status(400); return; }
      if (!object(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string') { status(400); return; }
      const hasId = Object.hasOwn(request, 'id');
      if (!hasId) { status(request.method.startsWith('notifications/') ? 202 : 400); return; }
      if (!(typeof request.id === 'string' && request.id.length > 0 && request.id.length <= 256) && !Number.isSafeInteger(request.id)) { status(400); return; }
      let reply;
      if (request.method === 'initialize') reply = { result: { protocolVersion: ['2025-03-26', '2025-06-18', '2025-11-25'].includes(request.params?.protocolVersion) ? request.params.protocolVersion : '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'swarm', version: '1.0.0' } } };
      else if (request.method === 'ping') reply = { result: {} };
      else if (request.method === 'tools/list') { listed = true; reply = { result: { tools } }; }
      else if (request.method === 'tools/call') reply = await toolCall(request);
      else reply = { error: { code: -32601, message: 'Method not supported.' } };
      if (signal.aborted || closed) { res.destroy(); return; }
      const data = JSON.stringify({ jsonrpc: '2.0', id: request.id, ...reply });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(data);
      // Send the real pending result before terminating the CLI. Bound delivery
      // even if the client drops its socket. Admission is already fenced above.
      if (reply.result?._meta?.['swarm/stop']) stopTimer ??= setTimeout(() => fail(stopReason), 250);
    } catch (error) { fail(error); res.destroy(); }
  });
  const close = () => {
    closed = true;
    clearTimeout(stopTimer);
    server.closeAllConnections();
    server.close();
  };
  signal.addEventListener('abort', close, { once: true });
  try {
    aborted(signal);
    await new Promise((resolveListen, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolveListen);
    });
    aborted(signal);
  } catch (error) { signal.removeEventListener('abort', close); close(); throw error; }
  server.on('error', () => fail(new RunnerError('Native MCP server failed.')));
  return {
    url: `http://127.0.0.1:${server.address().port}/mcp`, token,
    get stopped() { return stopping; },
    ready: () => { if (!listed) throw new RunnerError(`${LABEL[params.provider]} did not load the native Swarm MCP tools. Update the official CLI and retry.`, 'configuration'); },
    close: () => { signal.removeEventListener('abort', close); close(); calls.clear(); },
  };
}

function measuredCliUsage(provider, samples, final = false) {
  const result = {}, valid = value => Number.isSafeInteger(value) && value >= 0;
  const fields = provider === 'claude' ? ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'] : ['input_tokens', 'output_tokens', 'cached_input_tokens'];
  const sum = (keys, assign) => {
    let total = 0, measured = false;
    for (const sample of samples) for (const key of keys) if (valid(sample?.[key])) { measured = true; total += sample[key]; }
    if (measured && valid(total)) assign(total);
  };
  sum(provider === 'claude' ? ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'] : ['input_tokens'], value => { result.input_tokens = value; });
  sum(['output_tokens'], value => { result.output_tokens = value; });
  sum([provider === 'claude' ? 'cache_read_input_tokens' : 'cached_input_tokens'], value => { result.input_tokens_details = { cached_tokens: value }; });
  if (!Object.keys(result).length) return { usage_status: 'unavailable' };
  const complete = final && samples.length > 0 && samples.every(sample => valid(sample?.input_tokens) && valid(sample?.output_tokens)
    && fields.every(key => !Object.hasOwn(sample, key) || valid(sample[key]))) && valid(result.input_tokens) && valid(result.output_tokens);
  return { usage: result, usage_status: complete ? 'complete' : 'partial' };
}

function measuredClaudeResult(result) {
  const samples = Object.values(result.modelUsage ?? {}).map(u => ({ input_tokens: u?.inputTokens, output_tokens: u?.outputTokens,
    ...(u?.cacheCreationInputTokens !== undefined ? { cache_creation_input_tokens: u.cacheCreationInputTokens } : {}),
    ...(u?.cacheReadInputTokens !== undefined ? { cache_read_input_tokens: u.cacheReadInputTokens } : {}) }));
  const perModel = measuredCliUsage('claude', samples, true);
  const overall = measuredCliUsage('claude', [result.usage], true);
  if (perModel.usage_status === 'complete' || overall.usage_status === 'unavailable') return perModel;
  if (overall.usage_status === 'complete' || perModel.usage_status === 'unavailable') return overall;
  // Both describe the same result. Fill missing counters, but never add their
  // overlapping totals or promote incomplete observations to complete usage.
  const usage = { ...overall.usage, ...perModel.usage };
  // Cached tokens are a subset of their own source's input total.
  if (perModel.usage.input_tokens !== undefined && perModel.usage.input_tokens_details === undefined) {
    delete usage.input_tokens_details;
  }
  return { usage, usage_status: 'partial' };
}
// Completed assistant events can precede an application stop. Keep only counters
// actually reported so accounting can mark this lower bound as partial, without
// waiting for a final result or synthesizing missing counts as measured zeros.
function observedNativeUsage(provider, tools) {
  const decoder = new StringDecoder('utf8'), samples = new Map();
  const names = new Set(tools.map(tool => tool.name)), failures = [];
  let buffer = '', turn = 0, anonymous = 0, finalUsage;
  const valid = value => Number.isSafeInteger(value) && value >= 0;
  const observe = chunk => {
    buffer += decoder.write(chunk);
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      let event; try { event = JSON.parse(line); } catch { continue; }
      // Codex emits this as an error item, then can still complete the turn with
      // model prose. Classify the CLI event itself, never guess from that prose.
      if (provider === 'codex' && event.type === 'item.completed' && event.item?.type === 'error'
        && /Code Mode is unavailable because|code-mode host is disabled|failed to spawn code-mode host/.test(event.item.message ?? '')
        && failures.length < 512) {
        failures.push({ tool: null, errorClass: /code-mode host is disabled/.test(event.item.message) ? 'cli_tool_host_disabled' : 'cli_tool_host_unavailable' });
      }
      if (provider === 'codex' && event.type === 'item.completed' && event.item?.type === 'mcp_tool_call'
        && event.item.server === 'swarm' && names.has(event.item.tool) && event.item.error && failures.length < 512) {
        failures.push({ tool: event.item.tool, errorClass: /MCP tool call requires approval, but approval policy is never/.test(event.item.error.message ?? '') ? 'cli_approval_rejected' : 'mcp_transport' });
      }
      if (provider === 'codex' && event?.type === 'turn.started') turn++;
      const counts = provider === 'claude' ? event?.type === 'assistant' && event.message?.usage : event?.type === 'turn.completed' && event.usage;
      if (!object(counts)) continue;
      const key = provider === 'claude' ? event.message.id ?? event.uuid ?? `anonymous-${anonymous++}` : `turn-${turn}`;
      const sample = samples.get(key) ?? {};
      for (const field of ['input_tokens', 'output_tokens', 'cached_input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) {
        if (valid(counts[field])) sample[field] = Math.max(sample[field] ?? 0, counts[field]);
      }
      samples.set(key, sample);
    }
  };
  const snapshot = () => measuredCliUsage(provider, [...samples.values()]);
  return { observe, snapshot,
    diagnostics: () => failures.length ? { nativeDiagnostics: failures } : {},
    complete: value => { finalUsage = value; },
    result: () => finalUsage?.usage_status !== 'unavailable' ? finalUsage ?? snapshot() : snapshot(),
  };
}
function structuredText(value, provider) {
  const text = typeof value === 'string' ? value.trim() : JSON.stringify(value);
  if (!text) throw new RunnerError(`${LABEL[provider]} returned empty structured output.`);
  try { JSON.parse(text); }
  catch { throw diagnostic(provider, text, `${LABEL[provider]} returned malformed structured output.`); }
  return text;
}

// ---------- live reply preview ----------
// The final reply is a JSON object ({"text": ..., "tool_calls": [...]}) validated by Swarm after the
// CLI finishes. While the model writes it, these helpers read the "text" value from the partial
// JSON so the app can show the reply as it is written. Previews never replace the validated reply.

function readJsonString(source, start) {
  const escapes = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
  let out = '', i = start;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '"') return { value: out, end: i + 1, complete: true };
    if (ch === '\\') {
      if (i + 1 >= source.length) break;
      const next = source[i + 1];
      if (next === 'u') {
        const hex = source.slice(i + 2, i + 6);
        if (hex.length < 4) break;
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
        out += String.fromCharCode(parseInt(hex, 16)); i += 6; continue;
      }
      if (!Object.hasOwn(escapes, next)) return null;
      out += escapes[next]; i += 2; continue;
    }
    out += ch; i++;
  }
  return { value: out, end: source.length, complete: false };
}

function skipJsonValue(source, i) {
  const ch = source[i];
  if (ch === '"') { const read = readJsonString(source, i + 1); return read?.complete ? read.end : -1; }
  if (ch === '{' || ch === '[') {
    let depth = 0;
    while (i < source.length) {
      const c = source[i];
      if (c === '"') { const read = readJsonString(source, i + 1); if (!read?.complete) return -1; i = read.end; continue; }
      if (c === '{' || c === '[') depth++;
      else if (c === '}' || c === ']') { depth--; if (depth === 0) return i + 1; }
      i++;
    }
    return -1;
  }
  let j = i;
  while (j < source.length && !',}] \t\r\n'.includes(source[j])) j++;
  return j < source.length ? j : -1;
}

/** The top-level "text" string of a partial JSON object, decoded so far, or null when not reached yet. */
export function envelopeTextPrefix(source) {
  if (typeof source !== 'string') return null;
  const n = source.length;
  let i = 0;
  const space = () => { while (i < n && ' \t\r\n'.includes(source[i])) i++; };
  space();
  if (source[i] !== '{') return null;
  i++;
  for (;;) {
    space();
    if (i >= n || source[i] === '}') return null;
    if (source[i] === ',') { i++; continue; }
    if (source[i] !== '"') return null;
    const key = readJsonString(source, i + 1);
    if (!key?.complete) return null;
    i = key.end; space();
    if (source[i] !== ':') return null;
    i++; space();
    if (i >= n) return null;
    if (key.value === 'text') {
      if (source[i] !== '"') return null;
      const value = readJsonString(source, i + 1);
      if (!value) return null;
      // Hold back half of a surrogate pair until its other half arrives.
      return !value.complete && /[\ud800-\udbff]$/.test(value.value) ? value.value.slice(0, -1) : value.value;
    }
    i = skipJsonValue(source, i);
    if (i < 0) return null;
  }
}

/** Calls fn with the newest value at most once per interval. */
function throttled(fn, ms) {
  let latest, timer, last = 0;
  const flush = () => { timer = undefined; last = Date.now(); try { fn(latest); } catch {} };
  const call = (value) => { latest = value; if (!timer) timer = setTimeout(flush, Math.max(0, ms - (Date.now() - last))); };
  call.cancel = () => { clearTimeout(timer); timer = undefined; };
  return call;
}

/**
 * Reads Claude Code partial messages (--include-partial-messages stream_event lines) and reports the
 * reply text so far: the "text" field of the StructuredOutput tool input, or of a text block that
 * is the JSON reply itself. Narration between tool calls is not the reply and is never reported.
 */
export function claudeReplyPreview(onText) {
  const blocks = new Map();
  let sent = '';
  return (event) => {
    if (!event || typeof event !== 'object') return;
    if (event.type === 'message_start') { blocks.clear(); return; }
    if (event.type === 'content_block_start') {
      const block = event.content_block;
      if (block?.type === 'tool_use' && block.name === 'StructuredOutput') blocks.set(event.index, { json: true, text: '', sent: '' });
      else if (block?.type === 'text') blocks.set(event.index, { json: false, text: '', sent: '' });
      return;
    }
    if (event.type !== 'content_block_delta') return;
    const block = blocks.get(event.index), delta = event.delta;
    if (!block || !delta) return;
    if (block.json && delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') block.text += delta.partial_json;
    else if (!block.json && delta.type === 'text_delta' && typeof delta.text === 'string') block.text += delta.text;
    else return;
    if (block.text.length > MAX_BYTES) { blocks.delete(event.index); return; }
    const text = envelopeTextPrefix(block.text);
    // Within a block the preview only ever grows, whatever the chunk boundaries. A later reply block
    // (a new message after tool calls) starts over and replaces it.
    if (text === null || text.length <= block.sent.length || !text.startsWith(block.sent) || text === sent) return;
    block.sent = text;
    sent = text;
    onText(text);
  };
}

// BEGIN activity redactor: generated from server/src/activity/redact.ts.
// This bridge is downloaded as one standalone file. A regression checks parity.
/**
 * Secret redaction for activity shown to people: tool arguments, results and
 * run errors. Pure functions, shared by the server (before anything is stored
 * or streamed) and the web app (defense in depth when rendering).
 *
 * Two passes: by key name (an object key or a `key=value` / `key: value` pair
 * that names a secret) and by value pattern (well known token formats, bearer
 * credentials, private keys, credentials inside URLs and connection strings).
 */
export const REDACTED = '[redacted]';
/** Key names that always hold a secret. Matched against the whole key, case insensitive. */
const SECRET_KEY_PARTS = [
    String.raw `(?:x[_-]?)?api[_-]?key`, String.raw `apikey`, String.raw `(?:access|refresh|id|auth|bearer|session|csrf|xsrf|oauth|github|slack|bot|app|client|personal[_-]?access)?[_-]?token`,
    String.raw `tokens?`, String.raw `secret`, String.raw `[a-z_-]*[_-]secret`, String.raw `client[_-]?secret`, String.raw `pass(?:word|wd|phrase)?`, String.raw `[a-z_-]*[_-]password`, String.raw `pwd`,
    String.raw `authorization`, String.raw `proxy[_-]?authorization`, String.raw `auth`, String.raw `credentials?`, String.raw `(?:set[_-]?)?cookies?`, String.raw `session(?:[_-]?id)?`,
    String.raw `private[_-]?key`, String.raw `priv[_-]?key`, String.raw `ssh[_-]?key`, String.raw `signing[_-]?key`, String.raw `secret[_-]?key`, String.raw `access[_-]?key(?:[_-]?id)?`, String.raw `encryption[_-]?key`,
    String.raw `(?:auth(?:orization)?|verification|mfa|otp|2fa|one[_-]?time|sms|login|device|oauth)[_-]?code`, String.raw `otp`, String.raw `totp`, String.raw `pin`, String.raw `cvv`, String.raw `cvc`, String.raw `code[_-]?verifier`,
    String.raw `connection[_-]?string`, String.raw `conn[_-]?str`, String.raw `database[_-]?url`, String.raw `db[_-]?url`, String.raw `dsn`, String.raw `signature`, String.raw `sig`, String.raw `webhook[_-]?secret`,
];
const SECRET_KEY = new RegExp(SECRET_KEY_PARTS.join('|'), 'i');
const SECRET_KEY_EXACT = new RegExp(`^(?:${SECRET_KEY.source})$`, 'i');
const isSecretKey = (key) => SECRET_KEY_EXACT.test(key.trim());
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
const JWT_START = /\beyJ/g;
const JWT_CHAR = /[A-Za-z0-9_-]/;
/** Each base64url run is scanned at most three times, even with overlapping eyJ prefixes. */
function redactJwt(text) {
    const runEnd = (start) => {
        while (start < text.length && JWT_CHAR.test(text[start]))
            start++;
        return start;
    };
    const parts = [];
    let cursor = 0;
    JWT_START.lastIndex = 0;
    for (let match; (match = JWT_START.exec(text));) {
        const first = runEnd(JWT_START.lastIndex);
        // Later prefixes in this same run have less room and the same following dots.
        JWT_START.lastIndex = first;
        if (first - match.index < 11 || text[first] !== '.')
            continue;
        const second = runEnd(first + 1);
        if (second - first < 9 || text[second] !== '.')
            continue;
        const third = runEnd(second + 1);
        if (third - second < 9)
            continue;
        parts.push(text.slice(cursor, match.index), REDACTED);
        cursor = JWT_START.lastIndex = third;
    }
    parts.push(text.slice(cursor));
    return parts.join('');
}
/** Value patterns that are secrets wherever they appear. */
const VALUE_PATTERNS = [
    // Provider key formats.
    /\b(?:sk|pk|rk)[-_](?:live|test|proj|ant|or)[-_][A-Za-z0-9_-]{8,}/g,
    /\bsk-[A-Za-z0-9_-]{16,}/g,
    /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,
    /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
    /\bglpat-[A-Za-z0-9_-]{16,}/g,
    /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
    /\bxapp-[A-Za-z0-9-]{10,}/g,
    /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    /\bAIza[0-9A-Za-z_-]{30,}/g,
    /\bya29\.[0-9A-Za-z_-]{20,}/g,
    /\bxai-[A-Za-z0-9]{20,}/g,
    /\bhf_[A-Za-z0-9]{20,}/g,
    /\bnpm_[A-Za-z0-9]{30,}/g,
    /\bshpat_[a-fA-F0-9]{20,}/g,
    /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g,
];
/** `Authorization: Bearer x`, `Cookie: a=b` and similar header lines. */
const HEADER_LINE = /\b((?:proxy-)?authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token)(\s*[:=]\s*)("?)[^\r\n"]+\3/gi;
/** Bare bearer or basic credentials. */
const SCHEME_CREDENTIAL = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/g;
/** Credentials in URLs and connection strings: scheme://user:password@host. */
const URL_CREDENTIAL = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s:/@"']+):([^\s@/"']+)@/iy;
/** Secret query parameters. */
const QUERY_SECRET = /([?&#](?:access_token|refresh_token|id_token|token|api_key|apikey|key|password|secret|client_secret|code|sig|signature|auth)=)[^&#\s"']+/gi;
/** `key=value`, `key: value` and `"key": "value"` pairs in free text where the key names a secret. */
const PAIR = new RegExp(String.raw `(["']?)\b(${SECRET_KEY.source})\1(\s*[:=]\s*)(["']?)([^\s"',;&}]+)\4`, 'iy');
const QUOTED_PAIR = new RegExp(String.raw `(["']?)\b(${SECRET_KEY.source})\1(\s*[:=]\s*)(["'])((?:\\.|(?!\4)[^\\])*)\4`, 'iy');
const FIXED_SECRET_KEYS = SECRET_KEY_PARTS.filter(part => !part.startsWith('[a-z_-]*')).join('|');
const SECRET_PAIR_STARTS = new RegExp(String.raw `(?=(["']?)\b(?:${FIXED_SECRET_KEYS})\1\s*[:=])`, 'gi');
const SECRET_KEY_RUN = /[a-z_-]+/gi;
const SECRET_KEY_END = /[_-](?:secret|password)$/i;
const WORD_CHAR = /\w/;
const ASCII_LETTER = /[a-z]/i;
const SCHEME_RUN = /[a-z0-9+.-]+/gi;
/** Locate possible keys once, rather than retrying a long hyphenated prefix at every word boundary. */
function secretPairStarts(text) {
    const starts = new Uint8Array(text.length);
    // matchAll clones these regexes; their shared lastIndex remains zero.
    for (const match of text.matchAll(SECRET_PAIR_STARTS))
        starts[match.index] = 1;
    for (const match of text.matchAll(SECRET_KEY_RUN)) {
        if (!SECRET_KEY_END.test(match[0]))
            continue;
        const end = match.index + match[0].length;
        for (let i = match.index; i < end; i++) {
            if (WORD_CHAR.test(text[i]) === WORD_CHAR.test(text[i - 1] ?? ''))
                continue;
            starts[i] = 1;
            if (text[i - 1] === '"' || text[i - 1] === "'")
                starts[i - 1] = 1;
            break;
        }
    }
    return starts;
}
function redactPairs(text, quoted) {
    const starts = secretPairStarts(text);
    const pattern = quoted ? QUOTED_PAIR : PAIR;
    const parts = [];
    let cursor = 0;
    for (let i = 0; i < text.length; i++) {
        if (!starts[i])
            continue;
        pattern.lastIndex = i;
        const match = pattern.exec(text);
        if (!match)
            continue;
        const [full, q1, key, sep, q2, value] = match;
        const end = pattern.lastIndex;
        const replacement = !quoted && (value === REDACTED || value.startsWith('[redacted'))
            ? full : `${q1}${key}${q1}${sep}${q2}${REDACTED}${q2}`;
        parts.push(text.slice(cursor, i), replacement);
        cursor = end;
        i = end - 1;
    }
    parts.push(text.slice(cursor));
    return parts.join('');
}
function redactUrlCredentials(text) {
    const runs = SCHEME_RUN, credential = URL_CREDENTIAL;
    runs.lastIndex = 0;
    const parts = [];
    let cursor = 0;
    for (let match; (match = runs.exec(text));) {
        if (!text.startsWith('://', runs.lastIndex))
            continue;
        let start = match.index;
        while (start < runs.lastIndex && (!ASCII_LETTER.test(text[start]) || WORD_CHAR.test(text[start - 1] ?? '')))
            start++;
        if (start === runs.lastIndex)
            continue;
        credential.lastIndex = start;
        const found = credential.exec(text);
        if (!found)
            continue;
        parts.push(text.slice(cursor, start), `${found[1]}${found[2]}:${REDACTED}@`);
        cursor = runs.lastIndex = credential.lastIndex;
    }
    parts.push(text.slice(cursor));
    return parts.join('');
}
/** Redacts secrets in free text. */
export function redactText(text) {
    if (!text)
        return text;
    // Structured JSON needs key-aware redaction, including values with spaces.
    try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object')
            return JSON.stringify(redactValue(parsed), null, 2);
    }
    catch { /* Continue with free-text patterns. */ }
    // Preserve the original pass order: PEM, JWT, provider tokens, then credentials.
    let out = redactJwt(text.replace(PRIVATE_KEY, REDACTED));
    for (const pattern of VALUE_PATTERNS)
        out = out.replace(pattern, REDACTED);
    out = out.replace(HEADER_LINE, (_m, name, sep, quote) => `${name}${sep}${quote}${REDACTED}${quote}`);
    out = out.replace(SCHEME_CREDENTIAL, (_m, scheme) => `${scheme} ${REDACTED}`);
    out = redactUrlCredentials(out);
    out = out.replace(QUERY_SECRET, (_m, prefix) => `${prefix}${REDACTED}`);
    // Quoted free-text secrets may contain whitespace or escaped quotes.
    out = redactPairs(out, true);
    out = redactPairs(out, false);
    return out;
}
/** Redacts secrets in any JSON-like value: secret keys lose their value, strings pass through redactText. */
export function redactValue(value, depth = 0) {
    if (depth > 12)
        return REDACTED;
    if (typeof value === 'string')
        return redactText(value);
    if (Array.isArray(value))
        return value.map(item => redactValue(item, depth + 1));
    if (value && typeof value === 'object') {
        const out = {};
        for (const [key, item] of Object.entries(value)) {
            out[key] = isSecretKey(key) && item !== null && item !== undefined && item !== '' && typeof item !== 'boolean'
                ? REDACTED
                : redactValue(item, depth + 1);
        }
        return out;
    }
    return value;
}
export { isSecretKey };
// END activity redactor

const SEARCH_RESULT_CHARS = 16_000;

/** Keep already-redacted structured results valid JSON within the transport limit. */
function boundedSearchJson(value, limit, depth = 0) {
  const full = JSON.stringify(value);
  if (full.length <= limit) return full;
  if (typeof value === 'string') {
    let low = 0, high = Math.min(value.length, limit - 2);
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (JSON.stringify(value.slice(0, mid)).length <= limit) low = mid; else high = mid - 1;
    }
    return JSON.stringify(value.slice(0, low));
  }
  if (depth >= 12 || !value || typeof value !== 'object') return 'null';
  const array = Array.isArray(value), parts = [];
  let size = 2;
  for (const [key, item] of Object.entries(value)) {
    const prefix = array ? '' : `${JSON.stringify(key)}:`;
    const room = limit - size - (parts.length ? 1 : 0) - prefix.length;
    if (room < 4) break;
    const part = prefix + boundedSearchJson(item, room, depth + 1);
    size += part.length + (parts.length ? 1 : 0); parts.push(part);
  }
  return (array ? '[' : '{') + parts.join(',') + (array ? ']' : '}');
}

function searchResultPayload(result) {
  // Scrub the complete value before a cut can split a secret or its closing quote.
  result = typeof result === 'string' ? redactText(result) : redactValue(result);
  const text = typeof result === 'string' ? result : JSON.stringify(result);
  if (text.length <= SEARCH_RESULT_CHARS) return { result: text };
  let value = result;
  if (typeof value === 'string') { try { value = JSON.parse(value); } catch { /* Plain provider text. */ } }
  return { result: value && typeof value === 'object' ? boundedSearchJson(value, SEARCH_RESULT_CHARS) : text.slice(0, SEARCH_RESULT_CHARS), resultTruncated: true };
}

const citationHref = url => {
  // IPv6 authority brackets delimit the host; only escape Markdown punctuation after the authority.
  const authority = /^https?:\/\/[^/?#]+/i.exec(url)?.[0] ?? '';
  return authority + url.slice(authority.length).replace(/[()[\]\\]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());
};

function citationComponent(value) {
  const canonical = value.replace(/%[\da-f]{2}/gi, match => match.toUpperCase());
  try { return decodeURI(canonical); } catch { return canonical; }
}

/** Compare destinations, not their Markdown spelling or section anchors. */
function citationKey(raw) {
  try {
    const url = new URL(raw.replace(/\\([\\()[\]])/g, '$1'));
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return;
    const path = citationComponent(url.pathname);
    let end = path.length;
    while (end && path[end - 1] === '/') end--;
    return `${url.protocol}//${url.host}${path.slice(0, end)}${citationComponent(url.search)}`;
  } catch { /* Invalid source URL. */ }
}

// BEGIN web URL tokens
/** Also embedded in the standalone CLI bridge. The parity test prevents its generated copy drifting. */
export function webUrlTokens(text) {
    const tokens = [];
    const starts = /https?:\/\//gi;
    const pairs = { '(': ')', '[': ']', '{': '}' };
    for (let match; (match = starts.exec(text));) {
        const closers = [];
        let end = starts.lastIndex;
        for (; end < text.length; end++) {
            const char = text[end];
            if (/[\s"<>`\\]/.test(char))
                break;
            if (pairs[char])
                closers.push(pairs[char]);
            else if (')]}'.includes(char)) {
                if (closers.at(-1) !== char)
                    break;
                closers.pop();
            }
        }
        // Commas, apostrophes and Markdown punctuation are valid inside a URL, only trim its tail.
        // Walk backwards once; an unanchored suffix regex retries long interior runs in V8.
        let urlEnd = end;
        while (urlEnd > match.index && ".,;:!?'*_~".includes(text[urlEnd - 1]))
            urlEnd--;
        const url = text.slice(match.index, urlEnd);
        if (url.length > match[0].length)
            tokens.push({ index: match.index, url });
        starts.lastIndex = end;
    }
    return tokens;
}
// END web URL tokens

/** Existing clean links stay byte-for-byte intact. Secrets are redacted only in the destination. */
function redactCitationUrl(raw) {
  const marked = raw.replace(/%5bredacted%5d/gi, '[redacted]'), safe = redactText(marked);
  return safe === marked ? raw : citationHref(safe);
}

function citationMention(text, phrase) {
  if (!phrase) return false;
  const haystack = text.toLowerCase(), needle = phrase.toLowerCase();
  if (needle.length > haystack.length) return false;
  // KMP retains overlapping matches without comparing a long phrase at every offset.
  const fallback = new Uint32Array(needle.length), word = /[\p{L}\p{N}_]/u;
  for (let i = 1, matched = 0; i < needle.length; i++) {
    while (matched && needle[i] !== needle[matched]) matched = fallback[matched - 1];
    if (needle[i] === needle[matched]) matched++;
    fallback[i] = matched;
  }
  for (let i = 0, matched = 0; i < haystack.length; i++) {
    while (matched && haystack[i] !== needle[matched]) matched = fallback[matched - 1];
    if (haystack[i] === needle[matched]) matched++;
    if (matched === needle.length) {
      if (!word.test(haystack[i - matched] ?? '') && !word.test(haystack[i + 1] ?? '')) return true;
      matched = fallback[matched - 1];
    }
  }
  return false;
}

/** Code is preserved in the reply, but does not satisfy a clickable citation. */
function citationProse(text) {
  const blank = value => value.replace(/[^\n]/g, ' ');
  let fence = '';
  const lines = text.replace(/[^\n]*(?:\n|$)/g, line => {
    if (fence) {
      const close = /^ {0,3}(`+|~+)[\t \r]*(?:\n)?$/.exec(line)?.[1];
      if (close?.[0] === fence[0] && close.length >= fence.length) fence = '';
      return blank(line);
    }
    const open = /^ {0,3}(`{3,}|~{3,})([^\n]*)/.exec(line);
    if (open && (open[1][0] !== '`' || !open[2].includes('`'))) {
      fence = open[1]; return blank(line);
    }
    return line;
  });
  // Closing runs must have exactly the opener's length, even when escaped. Index
  // every maximal run once; each length's cursor only advances through this index.
  const runs = new Map();
  for (let i = 0; i < lines.length;) {
    if (lines[i] !== '`') { i++; continue; }
    const start = i;
    while (lines[i] === '`') i++;
    const length = i - start;
    if (!runs.has(length)) runs.set(length, { positions: [], cursor: 0 });
    runs.get(length).positions.push(start);
  }
  const out = [];
  let cursor = 0;
  for (let i = 0; i < lines.length;) {
    if (lines[i] === '\\') { i += 2; continue; }
    if (lines[i] !== '`') { i++; continue; }
    let after = i;
    while (lines[after] === '`') after++;
    const length = after - i, run = runs.get(length);
    // An escaped first tick can leave a shorter suffix as an opener.
    while (run && run.positions[run.cursor] <= i) run.cursor++;
    const close = run?.positions[run.cursor];
    if (close === undefined) { i = after; continue; }
    const end = close + length;
    out.push(lines.slice(cursor, i), blank(lines.slice(i, end)));
    cursor = i = end;
  }
  out.push(lines.slice(cursor));
  return { text: out.join(''), fence };
}

/** Collect only supplied source URLs. This never guesses a publisher's address. */
function searchCitations() {
  const sources = new Map();
  const add = (raw, title, cited) => {
    if (typeof raw !== 'string' || raw.length > 16_384 || !/^https?:\/\//i.test(raw) || /[\s<>]/.test(raw)) return;
    const key = citationKey(raw);
    if (!key) return;
    const existing = sources.get(key);
    if (existing) { existing.cited ||= cited; return; }
    if (sources.size >= 24) {
      const unused = cited && [...sources].find(([, source]) => !source.cited);
      if (!unused) return;
      sources.delete(unused[0]);
    }
    const url = new URL(raw);
    sources.set(key, { url: citationHref(url.href), title: typeof title === 'string' && title.trim() ? title : url.hostname, domain: url.hostname, cited });
  };
  const collect = (value, cited = false) => {
    let visited = 0;
    const walk = (item, depth = 0) => {
      if (++visited > 2048 || depth > 8 || (!cited && sources.size >= 24)) return;
      if (typeof item === 'string') {
        for (const { url } of webUrlTokens(item)) add(url, undefined, cited);
      } else if (Array.isArray(item)) { for (const child of item) walk(child, depth + 1); }
      else if (item && typeof item === 'object') {
        add(item.url, item.title ?? item.document_title, cited);
        for (const [key, child] of Object.entries(item)) if (key !== 'url' && key !== 'title' && key !== 'document_title') walk(child, depth + 1);
      }
    };
    walk(redactValue(value));
  };
  return {
    collect,
    reply(text) {
      let body;
      try { body = JSON.parse(text); } catch { return text; }
      // Only the final chat envelope, never arbitrary output schemas or pending tool actions.
      if (typeof body?.text !== 'string' || !body.text.trim() || !Array.isArray(body.tool_calls) || body.tool_calls.length) return text;
      // Preserve clean reply text; only existing secret redaction changes URL characters.
      let offset = 0, safeText = '';
      for (const { index, url } of webUrlTokens(body.text)) {
        safeText += body.text.slice(offset, index) + redactCitationUrl(url);
        offset = index + url.length;
      }
      body.text = safeText + body.text.slice(offset);
      const prose = citationProse(body.text);
      const keys = value => new Set(webUrlTokens(value).map(({ url }) => citationKey(url)).filter(Boolean));
      const present = keys(prose.text), anywhere = keys(body.text);
      const all = [...sources].filter(([key]) => !present.has(key));
      const codeOnly = all.filter(([key]) => anywhere.has(key));
      // Avoid appending unused search hits when a source is already linked, but code is not clickable.
      const candidates = [...sources.keys()].some(key => present.has(key)) ? codeOnly : all;
      const mentioned = candidates.filter(([key, source]) => anywhere.has(key) || source.cited || citationMention(prose.text, source.title) || citationMention(prose.text, source.domain))
        .sort(([a, left], [b, right]) => Number(anywhere.has(b)) - Number(anywhere.has(a)) || Number(right.cited) - Number(left.cited));
      const selected = mentioned.length ? mentioned.slice(0, 8) : candidates.slice(0, 5);
      if (selected.length) body.text += (prose.fence ? '\n' + prose.fence : '') + '\n\nSources:\n' + selected.map(([, { url, title }]) =>
        `- [${title.replace(/[\r\n]+/g, ' ').slice(0, 120).replace(/[\\\[\]]/g, '\\$&')}](${url})`).join('\n');
      return JSON.stringify(body);
    },
  };
}

/** Native search is reporting only; Swarm action execution still goes through MCP. */
export function nativeSearchObserver(provider, onSearch, onProgress) {
  const citations = searchCitations();
  const searches = new Map();
  const report = (id, status, query, result) => {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(id)) return;
    const previous = searches.get(id);
    if (!previous && searches.size >= 512) return;
    if (previous && previous.status !== 'in_progress') return;
    const search = { id, status, ...(typeof query === 'string' ? { query: query.slice(0, 2000) } : previous?.query !== undefined ? { query: previous.query } : {}) };
    if (JSON.stringify(search) === JSON.stringify(previous)) return;
    // Retain at most 512 small metadata records, never completed result bodies.
    searches.set(id, search);
    if (!previous) onProgress?.('searching');
    if (status === 'completed' && result != null) citations.collect(result);
    onSearch?.({ ...search, ...(status !== 'in_progress' && result != null ? searchResultPayload(result) : {}) });
  };
  const observe = event => {
    if (provider === 'codex') {
      if (event?.type === 'item.completed' && event.item?.type === 'agent_message') citations.collect(event.item.annotations, true);
      if (!['item.started', 'item.updated', 'item.completed'].includes(event?.type) || event.item?.type !== 'web_search') return;
      const item = event.item;
      report(item.id, event.type === 'item.completed' ? (item.status === 'failed' ? 'failed' : 'completed') : 'in_progress', item.query ?? item.action?.query ?? item.action?.queries?.join('; '), item.results);
      return;
    }
    const partial = event?.type === 'stream_event' ? event.event : undefined;
    if (partial?.type === 'content_block_start' && partial.content_block?.type === 'tool_use' && partial.content_block.name === 'WebSearch') onProgress?.('searching');
    if (!Array.isArray(event?.message?.content)) return;
    for (const block of event.message.content) {
      if (event.type === 'assistant' && block?.type === 'text') citations.collect(block.citations ?? block.annotations, true);
      if (event.type === 'assistant' && ((block?.type === 'tool_use' && block.name === 'WebSearch') || (block?.type === 'server_tool_use' && block.name === 'web_search'))) report(block.id, 'in_progress', block.input?.query);
      if (((event.type === 'user' && block?.type === 'tool_result') || (event.type === 'assistant' && block?.type === 'web_search_tool_result')) && searches.has(block.tool_use_id)) report(block.tool_use_id, block.is_error || block.content?.type === 'web_search_tool_result_error' ? 'failed' : 'completed', undefined, block.content);
    }
  };
  observe.citeReply = citations.reply;
  return observe;
}

/** Codex exec emits whole items, not reply tokens: report what it is doing instead. */
export function codexProgress(onProgress, { plain = false } = {}) {
  return (event) => {
    if (plain) { const status = plainCodexStatus(event); if (status) onProgress(status); return; }
    if (!event || (event.type !== 'item.started' && event.type !== 'item.completed')) return;
    if (event.item?.type === 'reasoning') onProgress('reasoning');
    else if (event.item?.type === 'agent_message') onProgress('writing');
    else if (event.item?.type === 'web_search') onProgress('searching');
  };
}

// Commands that only read a file. Codex may wrap them in a login shell ("bash -lc 'cat x'").
const READ_COMMAND = /^(?:cat|head|tail|less|more|nl|bat|wc|sed\s+-n)\b/;
const READ_TOOL = /^(?:read|read_?file|file_?read|view_?file|open_?file|read_?text_?file)$/i;
const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
function commandText(command) {
  let text = Array.isArray(command) ? command.filter((part) => typeof part === 'string').join(' ') : typeof command === 'string' ? command : '';
  text = text.trim().replace(/^(?:\/\S*\/)?(?:ba|z)?sh\s+-l?c\s+/, '').trim();
  return text.replace(/^(['"])([\s\S]*)\1$/, '$2').trim();
}
/**
 * One Codex exec item event as a progress status key (plain words are chosen by the app):
 * reasoning, writing, command, editing, reading, searching, planning, tool:<name>, or undefined
 * for anything else. Never carries event text, arguments or output.
 */
export function plainCodexStatus(event) {
  if (!event || typeof event !== 'object' || !['item.started', 'item.updated', 'item.completed'].includes(event.type)) return undefined;
  const item = event.item;
  if (!item || typeof item !== 'object') return undefined;
  switch (item.type) {
    case 'reasoning': return 'reasoning';
    case 'agent_message': return 'writing';
    case 'command_execution': return READ_COMMAND.test(commandText(item.command)) ? 'reading' : 'command';
    case 'file_change': return 'editing';
    case 'file_read': case 'read': return 'reading';
    case 'web_search': return 'searching';
    case 'todo_list': return 'planning';
    case 'mcp_tool_call': {
      const tool = typeof item.tool === 'string' ? item.tool : '', server = typeof item.server === 'string' ? item.server : '';
      if (READ_TOOL.test(tool)) return 'reading';
      // Swarm's own server name says nothing; its tool name does. Another server's name is the plainer word.
      const name = server && server !== 'swarm' ? server : tool;
      return TOOL_NAME.test(name) ? `tool:${name}` : 'tool';
    }
    default: return undefined;
  }
}

/** Plain Codex progress: one status per change, at most one update per interval. */
export function plainCodexProgress(onProgress, ms = 250) {
  let last;
  const report = throttled((status) => { if (status !== last) { last = status; onProgress(status); } }, ms);
  const observe = codexProgress(report, { plain: true });
  observe.cancel = report.cancel;
  return observe;
}

/** Splits a byte stream into JSON lines for a callback. */
function jsonLines(onEvent) {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  return (chunk) => {
    buffer += decoder.write(chunk);
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      if (!line.trim()) continue;
      let event; try { event = JSON.parse(line); } catch { continue; }
      try { onEvent(event); } catch {}
    }
    if (buffer.length > MAX_BYTES) buffer = '';
  };
}

const isPartialLine = (line) => line.startsWith('{"type":"stream_event"');

async function readBounded(file, remaining) {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile()) throw new RunnerError('Codex returned invalid structured output.');
    if (stat.size > remaining) throw new RunnerError('CLI output exceeded the 8 MB limit.', 'output_limit');
    const buffer = Buffer.alloc(Math.max(0, remaining) + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > remaining) throw new RunnerError('CLI output exceeded the 8 MB limit.', 'output_limit');
    return buffer.subarray(0, offset).toString('utf8');
  } catch (error) {
    if (error instanceof RunnerError) throw error;
    throw new RunnerError('Codex did not return a readable structured output file.');
  } finally { await handle?.close(); }
}

async function generateCodex(params, options, cwd, signal) {
  const schemaFile = join(cwd, 'schema.json'), outputFile = join(cwd, 'output.json');
  await writeFile(schemaFile, params.schema, { mode: 0o600 });
  // This loopback capability only delegates to Swarm's admission and approval
  // dispatcher. Codex auto prompts for unannotated MCP tools, then rejects them
  // under never before Swarm can persist its approval card. Approve delegation
  // for this exact manifest only; keep the sandbox and all Swarm checks intact.
  const args = ['exec', '--json', '--output-schema', schemaFile, '--output-last-message', outputFile,
    '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only',
    '-c', 'model_provider="openai"', '-c', params.webSearch === true ? 'web_search="live"' : 'web_search="disabled"',
    '-c', options.nativeMcp ? `mcp_servers={swarm={url=${JSON.stringify(options.nativeMcp.url)},http_headers={Authorization=${JSON.stringify('Bearer ' + options.nativeMcp.token)}},enabled_tools=${JSON.stringify(params.nativeTools.map(tool => tool.name))},tool_timeout_sec=${Math.ceil(nativeToolTimeout(params) / 1000)},required=true,default_tools_approval_mode="approve"}}` : 'mcp_servers={}', '-c', 'notify=[]', '-c', 'approval_policy="never"'];
  if (options.fileCredentials === true) args.push('-c', 'cli_auth_credentials_store="file"');
  // shell_tool is the supported command-execution gate. unified_exec alone is
  // insufficient (newer releases ignore user opt-outs for that feature).
  // Model metadata can require code-mode-only even when code_mode=false. Its
  // V8 host orchestrates registered tools; it is not the shell execution host.
  // Keep it available for those models while shell and local capabilities stay
  // disabled. Every Swarm call still enters the exact MCP manifest and callback.
  args.push('-c', 'features.code_mode_host=true');
  // Codex 0.167.1 exposes both native input tools even in exec/code mode.
  // They cannot create Swarm cards; this supported tools setting removes both.
  args.push('-c', 'tools.experimental_request_user_input={enabled=false}');
  for (const feature of ['shell_tool', 'shell_snapshot', 'unified_exec', 'code_mode', 'multi_agent', 'apps', 'plugins', 'hooks', 'browser_use', 'browser_use_external', 'computer_use', 'image_generation', 'view_image', 'goals']) {
    args.push('-c', `features.${feature}=false`);
  }
  for (const [index, image] of params.images.entries()) {
    const imageFile = join(cwd, `image-${index}.${IMAGE_EXT[image.mediaType]}`);
    await writeFile(imageFile, Buffer.from(image.data, 'base64'), { mode: 0o600 });
    args.push('--image', imageFile);
  }
  args.push(...codexSelectionArgs(params));
  args.push('-');
  // Codex exec has no reply token events; its item events become progress for the app.
  const progress = typeof options.onProgress === 'function'
    ? jsonLines(options.plainProgress === true ? plainCodexProgress(options.onProgress) : codexProgress(throttled(options.onProgress, 250))) : undefined;
  const searchObserver = params.webSearch === true ? nativeSearchObserver('codex', options.onSearch, options.onProgress) : undefined;
  const search = searchObserver ? jsonLines(searchObserver) : undefined;
  const onStdout = chunk => { options.nativeUsage?.observe(chunk); progress?.(chunk); search?.(chunk); return false; };
  const output = await execute(executable('codex', options), args, { cwd, env: childEnvironment(options.env), signal, input: params.prompt, onStdout });
  aborted(signal);
  if (output.code !== 0) throw diagnostic('codex', output.stderr + output.stdout, 'Codex CLI exited unsuccessfully.');
  const events = output.stdout.split(/\r?\n/).filter((line) => line.trim()).map((line) => {
    try { return JSON.parse(line); } catch { throw diagnostic('codex', output.stderr + output.stdout, 'Codex returned malformed JSON events.'); }
  });
  const samples = [];
  for (const event of events) {
    if (event?.type === 'error' || event?.type === 'turn.failed') throw diagnostic('codex', JSON.stringify(event), 'Codex generation failed.');
    if (event?.type === 'turn.completed') samples.push(event.usage);
  }
  if (!samples.length) throw new RunnerError('Codex returned no completed generation.');
  const accounting = measuredCliUsage('codex', samples, true);
  options.nativeUsage?.complete(accounting);
  const text = structuredText(await readBounded(outputFile, MAX_BYTES - output.bytes), 'codex');
  return { ...(params.model ? { model: params.model } : {}), text: searchObserver ? searchObserver.citeReply(text) : text,
    ...accounting };
}

async function generateClaude(params, options, cwd, signal) {
  // Observe complete assistant events so Swarm actions accidentally emitted as native
  // tool_use blocks can return to the app before Claude loops on "No such tool" errors.
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--json-schema', params.schema, '--tools', params.webSearch === true ? 'WebSearch' : '',
    '--strict-mcp-config', '--mcp-config', options.nativeMcp ? JSON.stringify({ mcpServers: { swarm: { type: 'http', url: options.nativeMcp.url, headers: { Authorization: 'Bearer ' + options.nativeMcp.token }, alwaysLoad: true, timeout: nativeToolTimeout(params) } } }) : '{"mcpServers":{}}', '--setting-sources', '', '--permission-mode', 'dontAsk',
    '--no-session-persistence', '--disable-slash-commands', options.nativeMcp ? '--restricted' : '--safe-mode', '--settings', options.nativeMcp ? '{"disableAllHooks":true,"forceLoginMethod":"claudeai","autoMemoryEnabled":false,"enabledPlugins":{}}' : '{"disableAllHooks":true,"forceLoginMethod":"claudeai"}',
    '--system-prompt', options.nativeMcp
      ? 'You are the stateless reasoning engine for Swarm. Follow the supplied conversation roles. Use the registered Swarm MCP tools for Swarm actions and consume their results in this generation. Only application tool results establish execution outcomes. Return the requested final JSON schema with text and an empty tool_calls array.'
      : 'You are the stateless reasoning engine for Swarm. Follow the supplied conversation roles and return the requested JSON schema. Available Swarm tools are actions for the outer application, not native CLI tools. Put requested actions in tool_calls with JSON-encoded arguments, then stop so Swarm can execute them. Do not attempt native tool_use calls for Swarm actions, use local tools, or infer that a Swarm action is unavailable from the CLI tool registry. Only supplied application tool results establish execution outcomes.'];
  if (params.webSearch === true) args[args.indexOf('--system-prompt') + 1] += ' Native WebSearch is allowed for public information. Cite known sources as Markdown links [source name](https://source-url) in your reply text. Publisher names and native citation markers alone are not links. Never invent URLs. Fetch pages with Swarm fetch_url; use Swarm browser tools for interactive pages.';
  const allowedTools = [...(options.nativeMcp ? params.nativeTools.map(tool => `mcp__swarm__${tool.name}`) : []), ...(params.webSearch === true ? ['WebSearch'] : [])];
  if (allowedTools.length) args.push('--allowedTools', allowedTools.join(','));
  // Partial messages let the app show the reply while Claude writes it.
  const sendPreview = typeof options.onTextDelta === 'function' ? throttled(options.onTextDelta, 80) : undefined;
  const preview = sendPreview ? claudeReplyPreview(sendPreview) : undefined;
  if (preview) args.push('--include-partial-messages');
  args.push(...claudeSelectionArgs(params));
  let input = params.prompt;
  if (params.images.length) {
    args.push('--input-format', 'stream-json');
    input = JSON.stringify({ type: 'user', message: { role: 'user', content: [
      { type: 'text', text: params.prompt },
      ...params.images.map((image) => ({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } })),
    ] } }) + '\n';
  }
  const names = JSON.parse(params.schema)?.properties?.tool_calls?.items?.properties?.name?.enum;
  // Explicit metadata distinguishes action envelopes from arbitrary structured
  // output schemas, which may coincidentally contain a field called tool_calls.
  const allowed = new Set((options.nativeMcp ? [] : params.actionNames ?? []).filter(name => Array.isArray(names) && names.includes(name)));
  const search = params.webSearch === true ? nativeSearchObserver('claude', options.onSearch, options.onProgress) : undefined;
  let actionMessage;
  let actionText;
  let pending = '';
  const decoder = new StringDecoder('utf8');
  const onStdout = chunk => {
    options.nativeUsage?.observe(chunk);
    options.planUsage?.observe(chunk);
    if (!allowed.size && !preview && !search) return false;
    pending += decoder.write(chunk);
    let end;
    while ((end = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, end); pending = pending.slice(end + 1);
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      search?.(event);
      if (event?.type === 'stream_event') { try { preview?.(event.event); } catch {} continue; }
      if (!allowed.size) continue;
      if (event?.type !== 'assistant' || event.error || event.message?.role !== 'assistant' || !Array.isArray(event.message.content)) continue;
      const calls = event.message.content.filter(block => block?.type === 'tool_use' && !(params.webSearch === true && block.name === 'WebSearch'));
      if (!calls.length || calls.length > 32 || !calls.every(call => allowed.has(call.name) && call.input && typeof call.input === 'object' && !Array.isArray(call.input))) continue;
      const tool_calls = calls.map(call => ({ name: call.name, arguments: JSON.stringify(call.input) }));
      if (tool_calls.some(call => call.arguments.length > 1_000_000)) throw new RunnerError('CLI action arguments are too large.');
      actionMessage = event.message;
      // Drop native narration: an attempted action has no execution result yet.
      actionText = JSON.stringify({ text: '', tool_calls });
      return true;
    }
    return false;
  };
  let output;
  try { output = await execute(executable('claude', options), args, { cwd, env: claudeGenerationEnvironment(options.env), signal, input, onStdout, ...(preview ? { dropLine: isPartialLine } : {}) }); }
  finally { sendPreview?.cancel(); }
  aborted(signal);
  if (output.intercepted && actionMessage) {
    const model = typeof actionMessage.model === 'string' ? actionMessage.model : params.model;
    return { ...(model ? { model } : {}), text: actionText, ...measuredCliUsage('claude', [actionMessage.usage]) };
  }
  if (output.code !== 0) throw diagnostic('claude', output.stderr + output.stdout, 'Claude CLI exited unsuccessfully.');
  let result;
  try {
    const events = output.stdout.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
    const results = events.filter((event) => event?.type === 'result');
    if (results.length !== 1) throw new Error('Missing or duplicate result');
    result = results[0];
  }
  catch { throw diagnostic('claude', output.stderr + output.stdout, 'Claude returned malformed JSON output.'); }
  if (!result || typeof result !== 'object' || result.is_error || (typeof result.subtype === 'string' && result.subtype.startsWith('error'))) throw diagnostic('claude', output.stdout, 'Claude generation failed.');
  const text = structuredText(result.structured_output ?? result.result, 'claude');
  const accounting = measuredClaudeResult(result);
  options.nativeUsage?.complete(accounting);
  const actualModels = Object.keys(result.modelUsage ?? {});
  return { ...(actualModels.length === 1 || params.model ? { model: actualModels.length === 1 ? actualModels[0] : params.model } : {}), text: search ? search.citeReply(text) : text, ...accounting };
}

/** Generate JSON text using subscription auth. Options never come from the server. */
export async function runGeneration(params, options = {}) {
  const valid = validateParams(params);
  if (valid.nativeTools.length && typeof options.onToolCall !== 'function') throw new RunnerError('Native tools require an application tool handler.');
  return deadline(options.signal, valid.timeoutMs, async (signal) => {
    const cwd = await mkdtemp(join(tmpdir(), 'swarm-cli-generate-'));
    let mcp;
    const nativeUsage = valid.nativeTools.length ? observedNativeUsage(valid.provider, valid.nativeTools) : undefined;
    // Claude reports its plan windows during the turn (rate_limit_event). The server keeps the latest reading.
    const planUsage = valid.provider === 'claude' ? observedClaudeRateLimits() : undefined;
    const reading = () => planUsage?.reading() ? { planUsage: planUsage.reading() } : {};
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason instanceof RunnerError ? signal.reason : cancelled());
    signal.addEventListener('abort', abort, { once: true });
    try {
      if (signal.aborted) abort();
      const status = await providerStatus(valid.provider, options, cwd, signal);
      aborted(signal);
      // Generation fails closed with the policy wording whatever the probe's user-facing hint says.
      if (!status.subscription) throw new RunnerError(status.installed && status.authenticated ? status.error : SUBSCRIPTION_REQUIRED[valid.provider], 'auth');
      if (valid.nativeTools.length) mcp = await nativeMcp(valid, options, controller);
      const result = await (valid.provider === 'codex' ? generateCodex : generateClaude)(valid, { ...options, nativeMcp: mcp, nativeUsage, planUsage }, cwd, controller.signal);
      mcp?.ready();
      if (mcp?.stopped) return { text: JSON.stringify({ text: '', tool_calls: [] }), stopped: true, ...nativeUsage.snapshot(), ...reading() };
      if (!mcp) return { ...result, ...reading() };
      const { usage: _usage, usage_status: _usageStatus, ...nativeResult } = result;
      return { ...nativeResult, ...nativeUsage.result(), ...nativeUsage.diagnostics(), ...reading() };
    } catch (error) {
      if ((mcp?.stopped && !signal.aborted) || (controller.signal.reason instanceof RunnerError && controller.signal.reason.code === 'native_stop')) return { text: JSON.stringify({ text: '', tool_calls: [] }), stopped: true, ...nativeUsage.snapshot(), ...reading() };
      throw error;
    } finally {
      // Also release callbacks when a CLI exits while its tool call is pending.
      controller.abort(cancelled()); mcp?.close(); signal.removeEventListener('abort', abort);
      await rm(cwd, { recursive: true, force: true });
    }
  });
}

// This helper owns a real Unix controlling terminal. Its only parent commands
// are terminal input, window size, and cancellation; CLI argv is fixed by JS.
const LOGIN_PTY_HELPER = String.raw`
import base64, errno, fcntl, json, os, pty, select, signal, struct, sys, termios, time

pid, master, status = 0, -1, None
stopping = False
def stop(*_):
    global stopping
    stopping = True
for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
    signal.signal(sig, stop)
def emit(event):
    try:
        sys.stdout.write(json.dumps(event, separators=(',', ':')) + '\n')
        sys.stdout.flush()
    except (OSError, BrokenPipeError):
        stop()
def kill_group(sig):
    if pid:
        try: os.killpg(pid, sig)
        except ProcessLookupError: pass
def resize(fd, cols, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))
try:
    argv, cols, rows, timeout_ms = json.loads(sys.argv[1])
    expires = time.monotonic() + timeout_ms / 1000
    err_r, err_w = os.pipe()
    pid, master = pty.fork()
    if pid == 0:
        try:
            os.close(err_r)
            resize(0, cols, rows)
            os.execvpe(argv[0], argv, os.environ)
        except BaseException:
            try: os.write(err_w, b'cli')
            except OSError: pass
            os._exit(127)
    os.close(err_w)
    emit({'type': 'spawn', 'pid': pid})
    exec_error = os.read(err_r, 16)
    os.close(err_r)
    if exec_error:
        emit({'type': 'error', 'code': 'cli'})
        stopping = True
    if not stopping:
        os.set_blocking(master, False)
        os.set_blocking(0, False)
        emit({'type': 'ready'})
    incoming, queued, output_bytes, eof = b'', b'', 0, False
    while not stopping:
        if time.monotonic() >= expires:
            emit({'type': 'error', 'code': 'timeout'})
            break
        if status is None:
            waited, value = os.waitpid(pid, os.WNOHANG)
            if waited:
                status = value
                # Descendants must not keep the terminal open after CLI exit.
                kill_group(signal.SIGKILL)
        if status is not None and eof: break
        readers = ([] if eof else [master]) + ([0] if status is None else [])
        readable, writable, _ = select.select(readers, [master] if queued and not eof else [], [], 0.05)
        if 0 in readable:
            block = os.read(0, 16384)
            if not block:
                stopping = True
                break
            incoming += block
            if len(incoming) > 65536:
                emit({'type': 'error', 'code': 'input'})
                break
            while b'\n' in incoming:
                line, incoming = incoming.split(b'\n', 1)
                try:
                    command = json.loads(line)
                    if command['type'] == 'cancel':
                        stopping = True
                        break
                    elif command['type'] == 'write':
                        data = base64.b64decode(command['data'], validate=True)
                        if len(data) > 8192 or len(queued) + len(data) > 65536: raise ValueError()
                        queued += data
                    elif command['type'] == 'resize':
                        c, r = command['cols'], command['rows']
                        if type(c) is not int or type(r) is not int or not 1 <= c <= 1000 or not 1 <= r <= 1000: raise ValueError()
                        resize(master, c, r)
                    else: raise ValueError()
                except (ValueError, KeyError, TypeError, OSError):
                    emit({'type': 'error', 'code': 'input'})
                    stopping = True
                    break
        if stopping: break
        if master in writable:
            try: queued = queued[os.write(master, queued):]
            except BlockingIOError: pass
            except OSError:
                queued = b''
        if master in readable:
            try:
                data = os.read(master, 16384)
                if not data: eof = True
                elif output_bytes + len(data) > 524288:
                    emit({'type': 'error', 'code': 'output'})
                    break
                else:
                    output_bytes += len(data)
                    emit({'type': 'data', 'data': base64.b64encode(data).decode('ascii')})
            except BlockingIOError: pass
            except OSError as error:
                if error.errno == errno.EIO: eof = True
                else: raise
except BaseException:
    emit({'type': 'error', 'code': 'pty'})
finally:
    if pid:
        if status is None:
            kill_group(signal.SIGTERM)
            end = time.monotonic() + 0.2
            while time.monotonic() < end:
                try:
                    waited, value = os.waitpid(pid, os.WNOHANG)
                    if waited:
                        status = value
                        break
                except ChildProcessError: break
                time.sleep(0.01)
        kill_group(signal.SIGKILL)
        if status is None:
            try: _, status = os.waitpid(pid, 0)
            except ChildProcessError: pass
    if master >= 0:
        try: os.close(master)
        except OSError: pass
    code = os.WEXITSTATUS(status) if status is not None and os.WIFEXITED(status) else None
    emit({'type': 'exit', 'exitCode': code})
`;

const LOGIN_ERRORS = {
  cli: 'Official login CLI could not be started. Install or update the selected CLI.',
  pty: 'Login terminal could not be created. Python 3 with Unix PTY support is required.',
  timeout: 'CLI login timed out. Start a new login session.',
  input: 'Login terminal input could not be delivered.',
  output: 'CLI login output exceeded the 512 KiB limit. Start a new login session.',
};
function loginDimensions(cols, rows) {
  if (![cols, rows].every((value) => Number.isSafeInteger(value) && value >= 1 && value <= 1000)) throw new RunnerError('Login terminal dimensions must be integers from 1 to 1000.');
}

/** Server-owned interactive login, never exposed as a local bridge RPC.
 * Options are local only: executable paths, env, signal, onData, cols, rows.
 * pythonPath and timeoutMs (at most 10 minutes) support offline test injection.
 * cancel/abort resolve done with exitCode:null; infrastructure failures reject.
 */
export async function startLogin(provider, options = {}) {
  if (typeof provider !== 'string' || !Object.hasOwn(LABEL, provider)) throw new RunnerError('Provider must be codex or claude.');
  if (process.platform === 'win32') throw new RunnerError(LOGIN_ERRORS.pty);
  if (typeof options.onData !== 'function') throw new RunnerError('Login terminal output callback is required.');
  const cols = options.cols ?? 80, rows = options.rows ?? 24, timeoutMs = options.timeoutMs ?? 600_000;
  loginDimensions(cols, rows);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000) throw new RunnerError('CLI login timeout must be an integer from 1 to 600000.');
  if (options.signal?.aborted) throw new RunnerError('CLI login cancelled.', 'cancelled');
  const cli = executable(provider, options), python = options.pythonPath === undefined ? 'python3' : executable('python', options);
  const startedAt = Date.now();
  let root, cwd, browser;
  try {
    root = await mkdtemp(join(tmpdir(), 'swarm-cli-login-'));
    cwd = join(root, 'work'); browser = join(root, 'print-login-url');
    await mkdir(cwd, { mode: 0o700 });
    // BROWSER is a fixed, private URL printer. Arguments are data to printf;
    // neither terminal input nor the server can supply shell program text.
    await writeFile(browser, '#!/bin/sh\nprintf \'%s\\n\' "$@"\n', { mode: 0o700 });
  } catch {
    if (root) await rm(root, { recursive: true, force: true }).catch(() => {});
    throw new RunnerError('Login terminal working directory could not be created.');
  }
  const env = childEnvironment(options.env);
  delete env.NO_COLOR;
  Object.assign(env, { TERM: 'xterm-256color', FORCE_COLOR: '1', CLICOLOR: '1', BROWSER: browser });
  const args = provider === 'codex' ? ['login', '--device-auth', '-c', 'cli_auth_credentials_store="file"'] : ['auth', 'login', '--claudeai'];
  const remaining = Math.max(1, timeoutMs - (Date.now() - startedAt));
  let child;
  try {
    child = spawn(python, ['-I', '-u', '-c', LOGIN_PTY_HELPER, JSON.stringify([[cli, ...args], cols, rows, remaining])], {
      cwd, env, detached: true, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch {
    await rm(root, { recursive: true, force: true }).catch(() => {});
    throw new RunnerError('Python 3 login terminal helper could not be started.');
  }
  let readyResolve, readyReject, doneResolve, doneReject;
  const ready = new Promise((resolveReady, rejectReady) => { readyResolve = resolveReady; readyReject = rejectReady; });
  const done = new Promise((resolveDone, rejectDone) => { doneResolve = resolveDone; doneReject = rejectDone; });
  // A very fast failed startup may finish before callers can attach to done.
  done.catch(() => {});
  let loginPid = 0, receivedReady = false, receivedExit = false, exitCode = null;
  let closed = false, stopping = false, wasCancelled = false, failure, stopTimer;
  let protocol = '', outputBytes = 0, stderrBytes = 0;
  const decoder = new StringDecoder('utf8');
  const killLoginGroup = (force) => {
    if (loginPid > 1) { try { process.kill(-loginPid, force ? 'SIGKILL' : 'SIGTERM'); } catch {} }
  };
  const stop = () => {
    if (closed || stopping) return;
    stopping = true;
    try { child.stdin.end(JSON.stringify({ type: 'cancel' }) + '\n'); } catch {}
    killLoginGroup(false);
    // pty.fork creates a separate session; terminating Python alone is insufficient.
    try { child.kill('SIGTERM'); } catch {}
    stopTimer = setTimeout(() => { killLoginGroup(true); killTree(child, true); }, 750);
  };
  const fail = (message, code = 'login') => {
    if (closed || failure) return;
    failure = new RunnerError(message, code);
    stop();
  };
  const cancel = () => {
    if (closed) return;
    wasCancelled = true;
    stop();
  };
  const send = (command) => {
    if (closed || stopping || !receivedReady || child.stdin.destroyed) throw new RunnerError('Login terminal is closed.');
    const data = JSON.stringify(command) + '\n';
    if (child.stdin.writableLength + Buffer.byteLength(data) > 65_536) throw new RunnerError('Login terminal input buffer is full.');
    try { child.stdin.write(data); } catch { fail(LOGIN_ERRORS.input); throw new RunnerError(LOGIN_ERRORS.input); }
  };
  const handle = {
    write(data) {
      if (typeof data !== 'string' || Buffer.byteLength(data) > 8192) throw new RunnerError('Login input chunks must be strings of at most 8 KiB.');
      send({ type: 'write', data: Buffer.from(data, 'utf8').toString('base64') });
    },
    resize(newCols, newRows) { loginDimensions(newCols, newRows); send({ type: 'resize', cols: newCols, rows: newRows }); },
    cancel,
    done,
  };
  const emitData = (data) => {
    if (!data || failure || wasCancelled) return;
    try { options.onData(data); }
    catch {
      failure ??= new RunnerError('Login terminal output could not be delivered.');
      stop();
    }
  };
  child.stdout.on('data', (chunk) => {
    if (closed) return;
    protocol += chunk.toString('ascii');
    while (protocol.includes('\n')) {
      const end = protocol.indexOf('\n'), line = protocol.slice(0, end);
      protocol = protocol.slice(end + 1);
      if (line.length > 65_536) { fail('Login terminal helper returned invalid output.'); return; }
      let event;
      try { event = JSON.parse(line); } catch { fail('Login terminal helper returned invalid output.'); return; }
      if (event?.type === 'spawn' && !loginPid && Number.isSafeInteger(event.pid) && event.pid > 1 && event.pid !== process.pid) {
        loginPid = event.pid;
        if (stopping) killLoginGroup(false);
      } else if (event?.type === 'ready' && loginPid && !receivedReady) {
        receivedReady = true;
        clearTimeout(startupTimer);
        if (!stopping) readyResolve(handle);
      } else if (event?.type === 'data' && receivedReady && typeof event.data === 'string' && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(event.data)) {
        const bytes = Buffer.from(event.data, 'base64');
        outputBytes += bytes.length;
        if (outputBytes > 524_288) fail(LOGIN_ERRORS.output, 'output_limit');
        else emitData(decoder.write(bytes));
      } else if (event?.type === 'exit' && (event.exitCode === null || (Number.isSafeInteger(event.exitCode) && event.exitCode >= 0 && event.exitCode <= 255))) {
        receivedExit = true; exitCode = event.exitCode;
      } else if (event?.type === 'error' && typeof event.code === 'string' && Object.hasOwn(LOGIN_ERRORS, event.code)) fail(LOGIN_ERRORS[event.code], event.code);
      else { fail('Login terminal helper returned invalid output.'); return; }
    }
    if (protocol.length > 65_536) fail('Login terminal helper returned invalid output.');
  });
  child.stdout.on('error', () => fail('Login terminal output could not be read.'));
  child.stderr.on('data', (chunk) => {
    // Python infrastructure diagnostics are never an authentication transcript.
    // Drain them without retaining or disclosing executable paths or internals.
    stderrBytes += chunk.length;
    if (stderrBytes > 8192) fail('Python 3 login terminal helper failed.');
  });
  child.stderr.on('error', () => fail('Python 3 login terminal helper failed.'));
  child.stdin.on('error', () => { if (!stopping && !receivedExit) fail(LOGIN_ERRORS.input); });
  child.once('error', () => fail('Python 3 login terminal helper could not be started.'));
  const timer = setTimeout(() => fail(LOGIN_ERRORS.timeout, 'timeout'), remaining);
  const startupTimer = setTimeout(() => fail('Login terminal did not become ready within 10 seconds. Check the Python 3 and CLI installation.', 'startup'), 10_000);
  options.signal?.addEventListener('abort', cancel, { once: true });
  if (options.signal?.aborted) cancel();
  child.once('close', async (code) => {
    closed = true;
    clearTimeout(timer); clearTimeout(startupTimer); clearTimeout(stopTimer);
    options.signal?.removeEventListener('abort', cancel);
    killLoginGroup(true); killTree(child, true);
    if (!failure && !wasCancelled && (!receivedExit || code !== 0 || protocol.trim())) failure = new RunnerError('Python 3 login terminal helper exited unexpectedly.');
    emitData(decoder.end());
    try { await rm(root, { recursive: true, force: true }); }
    catch { failure ??= new RunnerError('Login terminal working directory could not be cleaned up.'); }
    if (!receivedReady || stopping && !wasCancelled && failure) readyReject(failure ?? new RunnerError('CLI login cancelled.', 'cancelled'));
    else if (wasCancelled) readyReject(new RunnerError('CLI login cancelled.', 'cancelled'));
    if (failure) doneReject(failure);
    else doneResolve({ exitCode: wasCancelled ? null : exitCode });
  });
  return ready;
}

function bridgeURL(server) {
  let url;
  try { url = new URL(server); } catch { throw new RunnerError('A valid --server URL is required.'); }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) || url.username || url.password) throw new RunnerError('--server must use http(s) or ws(s) without embedded credentials.');
  url.protocol = ['https:', 'wss:'].includes(url.protocol) ? 'wss:' : 'ws:';
  url.pathname = '/api/cli-bridge'; url.search = ''; url.hash = '';
  return url.href;
}

function pause(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((done) => {
    const finish = () => { clearTimeout(timer); signal?.removeEventListener('abort', finish); done(); };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

async function connection(url, options) {
  const controllers = new Map(), pending = new Set(), toolReplies = new Map(), usedRequests = new Set();
  let socket, closed = false, openedAt = 0, welcomed = false, terminal, finish;
  const done = new Promise((resolveDone) => { finish = resolveDone; });
  const stop = () => {
    if (closed) return;
    closed = true;
    for (const controller of controllers.values()) controller.abort(cancelled());
    try { socket?.close(); } catch {}
    finish();
  };
  const send = (value) => {
    if (closed || socket?.readyState !== 1) return;
    try {
      const data = JSON.stringify(value);
      if (socket.bufferedAmount > MAX_BYTES) { stop(); return; }
      if (Buffer.byteLength(data) > MAX_BYTES) {
        if (typeof value.id === 'string') socket.send(JSON.stringify({ id: value.id, error: 'CLI bridge response exceeded the 8 MB limit.' }));
        else stop();
        return;
      }
      socket.send(data);
    } catch { stop(); }
  };
  const receive = (event) => {
    if (closed) return;
    if (typeof event.data !== 'string' || Buffer.byteLength(event.data) > MAX_BYTES) { stop(); return; }
    let message;
    try { message = JSON.parse(event.data); } catch { stop(); return; }
    if (!message || typeof message !== 'object') { stop(); return; }
    if (message.type === 'welcome') {
      if (!welcomed) { welcomed = true; options.log?.('Connected to Swarm CLI bridge.'); }
      return;
    }
    // Node's WebSocket automatically answers control-frame pings. Also support
    // optional application heartbeats, without depending on them for liveness.
    if (message.type === 'ping') { send({ type: 'pong' }); return; }
    if (message.type === 'pong') return;
    if (typeof message.id !== 'string' || !message.id || message.id.length > 256) return;
    if (message.type === 'tool_result') {
      if (typeof message.callId !== 'string') return;
      const waiting = toolReplies.get(message.id)?.get(message.callId);
      if (!waiting) return; // Late, duplicate, cancelled, or different connection.
      if (Object.hasOwn(message, 'error')) waiting.reject(new RunnerError('Application native tool callback failed.'));
      else if (Object.hasOwn(message, 'result')) waiting.resolve(message.result);
      else waiting.reject(new RunnerError('Invalid application native tool response.'));
      return;
    }
    if (message.method === 'cancel') { controllers.get(message.id)?.abort(cancelled()); return; }
    if (!['status', 'generate', 'catalog'].includes(message.method)) { send({ id: message.id, error: 'Unsupported bridge method.' }); return; }
    if (usedRequests.has(message.id)) { send({ id: message.id, error: 'Request ID is already in use.' }); return; }
    if (usedRequests.size >= 65536) { stop(); return; }
    usedRequests.add(message.id);
    const controller = new AbortController();
    controllers.set(message.id, controller);
    const replies = new Map(); toolReplies.set(message.id, replies);
    const onToolCall = call => new Promise((resolveReply, rejectReply) => {
      const finishReply = (work, value) => { replies.delete(call.id); controller.signal.removeEventListener('abort', abort); work(value); };
      const abort = () => finishReply(rejectReply, cancelled());
      if (closed || controller.signal.aborted || controllers.get(message.id) !== controller) { rejectReply(cancelled()); return; }
      if (replies.has(call.id)) { rejectReply(new RunnerError('Native tool call ID is already in use.')); return; }
      replies.set(call.id, { resolve: value => finishReply(resolveReply, value), reject: error => finishReply(rejectReply, error) });
      controller.signal.addEventListener('abort', abort, { once: true });
      send({ id: message.id, type: 'tool_call', call });
    });
    // Live reply text and progress for this generation. Servers that predate them ignore these messages.
    const onTextDelta = text => { if (!closed && controllers.get(message.id) === controller && typeof text === 'string') send({ id: message.id, type: 'delta', text }); };
    const onProgress = status => { if (!closed && controllers.get(message.id) === controller && typeof status === 'string') send({ id: message.id, type: 'progress', status }); };
    // A server with plain progress on asks for it per generation; status keys stay short, never event text.
    const onSearch = search => { if (!closed && controllers.get(message.id) === controller) send({ id: message.id, type: 'search', search }); };
    const localOptions = { codexPath: options.codexPath, claudePath: options.claudePath, env: options.env, signal: controller.signal, onToolCall, ...(message.method === 'generate' ? { onTextDelta, onProgress, onSearch, ...(message.progress === 'plain' ? { plainProgress: true } : {}) } : {}) };
    // S22: a plan account named by the server runs in its own folder on this computer, or fails closed.
    const job = planAccountEnvironment(message.params?.account, options.env ?? process.env, message.params?.provider ?? (message.params?.account ? 'claude' : undefined)).then(accountEnv => { if (accountEnv) localOptions.env = accountEnv; }).then(() => message.method === 'status' ? checkProviders(localOptions) : message.method === 'catalog' ? readCatalog(message.params, localOptions) : message.method === 'usage' ? readUsage(message.params, localOptions) : runGeneration(message.params, localOptions))
      .then((result) => send({ id: message.id, result }), (error) => send({ id: message.id, error: safeError(error), ...limitFields(error), ...(error instanceof RunnerError && error.contextOverflow === true ? { contextOverflow: true } : {}) }))
      .finally(() => {
        for (const reply of replies.values()) reply.reject(cancelled());
        toolReplies.delete(message.id); controllers.delete(message.id); pending.delete(job);
      });
    pending.add(job);
  };
  options.signal?.addEventListener('abort', stop, { once: true });
  const handshake = setTimeout(stop, 10_000);
  try {
    aborted(options.signal);
    socket = new options.WebSocketImpl(url);
    socket.addEventListener('open', () => {
      if (closed) { try { socket.close(); } catch {} return; }
      clearTimeout(handshake); openedAt = Date.now();
      send({ type: 'hello', token: options.token, version: 1, device: hostname(), nativeMcp: true, nativeWebSearch: NATIVE_WEB_SEARCH, noGenerationDeadline: true, codexExecOnly: CODEX_EXEC_ONLY, codexUltra: CODEX_ULTRA, codexUsage: CODEX_USAGE, claudeLivePreview: CLAUDE_LIVE_PREVIEW, planAccounts: PLAN_ACCOUNTS });
    });
    socket.addEventListener('message', receive);
    socket.addEventListener('close', (event) => {
      if ([4400, 4401, 4403, 4409].includes(event.code)) {
        terminal = new RunnerError(event.code === 4400
          ? 'Bridge protocol is incompatible. Update the bridge and pair this computer again.'
          : event.code === 4409
            ? 'This bridge connection was replaced. Re-pair this computer before reconnecting.'
            : 'Bridge pairing is invalid or revoked. Re-pair this computer before reconnecting.', 'terminal');
      }
      stop();
    }, { once: true });
    socket.addEventListener('error', stop, { once: true });
    await done;
  } finally {
    stop(); clearTimeout(handshake);
    options.signal?.removeEventListener('abort', stop);
    socket?.removeEventListener('message', receive);
    await Promise.allSettled(pending);
  }
  if (terminal) throw terminal;
  return openedAt && Date.now() - openedAt >= 5_000;
}

/** Connect until signal aborts. WebSocketImpl is injectable for offline tests. */
export async function startBridge(options) {
  const url = bridgeURL(options.server);
  if (typeof options.token !== 'string' || !options.token.trim() || options.token.length > 8192) throw new RunnerError('A nonempty --token is required.');
  const local = { ...options, WebSocketImpl: options.WebSocketImpl ?? globalThis.WebSocket };
  if (typeof local.WebSocketImpl !== 'function') throw new RunnerError('Node 22 or newer with global WebSocket is required.');
  // Resolve explicit operator paths before any subprocess enters a temporary cwd.
  for (const provider of ['codex', 'claude']) if (local[`${provider}Path`] !== undefined) local[`${provider}Path`] = executable(provider, local);
  let attempts = 0;
  while (!local.signal?.aborted) {
    let stable = false;
    try { stable = await connection(url, local); }
    catch (error) {
      if (error instanceof RunnerError && error.code === 'terminal') throw error;
      if (local.signal?.aborted) break;
    }
    if (local.signal?.aborted) break;
    if (stable) attempts = 0;
    const delay = Math.min(30_000, 500 * 2 ** Math.min(attempts++, 6)) * (0.8 + Math.random() * 0.2);
    local.log?.('CLI bridge disconnected; reconnecting.');
    await pause(delay, local.signal);
  }
}

async function main() {
  let values;
  try { ({ values } = parseArgs({ options: { server: { type: 'string' }, token: { type: 'string' }, 'codex-path': { type: 'string' }, 'claude-path': { type: 'string' }, help: { type: 'boolean', short: 'h' } }, strict: true })); }
  catch { throw new RunnerError('Invalid CLI arguments. Run with --help for usage.'); }
  if (values.help) { console.log('Usage: node cli-bridge.mjs --server URL --token TOKEN [--codex-path PATH] [--claude-path PATH]'); return; }
  const controller = new AbortController();
  const stop = () => controller.abort(cancelled());
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try {
    await startBridge({ server: values.server, token: values.token, codexPath: values['codex-path'], claudePath: values['claude-path'], signal: controller.signal, log: (message) => console.error(message) });
  } finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(safeError(error)); process.exitCode = 1; });
}
