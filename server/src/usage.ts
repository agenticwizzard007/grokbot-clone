import { reportDay, reportDayStart, reportTimezone, shiftDay } from './report-days.js';
import { attribution } from './usage-context.js';
import { isTenant } from './deployment.js';
import { usesPersonalOpenRouter } from './providers/openrouter.js';
import { migrateUsageKeyKind, responseUsageKey, type UsageKeyKind } from './usage-key-kind.js';
import { hub } from './lib/hub.js';
import { afterCommit } from './lib/commit-effects.js';
import { withRun } from './agent/run-scope.js';
import { billingNote, type BillingSource } from './usage-summary.js';
export { withUsage } from './usage-context.js';
import { db, now } from './db.js';
import { llmProvider, openrouterModels } from './lib/llm.js';
import { computerByDay, computerByUser, computerCsvRows, computerTotals, type ComputerTotals } from './usage-vm.js';

/**
 * AI usage monitor: one row per billable AI request (model calls, transcription, speech, voice
 * minutes), attributed to the account and Bot it was for. Costs come from the provider when it
 * reports them (OpenRouter `usage.cost` in USD, xAI `usage.cost_in_usd_ticks`), otherwise they're
 * estimated from OpenRouter's public price list and marked as estimates; unknown stays unknown.
 *
 * Attribution: callers pass userId/botId explicitly where they know them; otherwise the ambient
 * context (withUsage) set around each Bot turn and each signed-in API request fills them in.
 */

export type UsageKind = 'background_review' | 'chat' | 'compaction' | 'memory' | 'voice' | 'voice_summary' | 'transcription' | 'speech' | 'other';

db.exec(`
CREATE TABLE IF NOT EXISTS usage_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT,
  bot_id TEXT,
  kind TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  units REAL,
  unit TEXT,
  cost_usd REAL,
  cost_source TEXT,
  byok INTEGER,
  request_id TEXT,
  usage_status TEXT NOT NULL DEFAULT 'complete',
  token_fields TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_user_time ON usage_events(user_id, created_at);
CREATE INDEX IF NOT EXISTS usage_time ON usage_events(created_at);
`);
// Existing databases keep their recorded counters; new partial model
// records identify exactly which counters were observed, without a table rebuild.
const usageColumns = new Set((db.prepare('PRAGMA table_info(usage_events)').all() as { name: string }[]).map(column => column.name));
if (!usageColumns.has('usage_status')) db.exec("ALTER TABLE usage_events ADD COLUMN usage_status TEXT NOT NULL DEFAULT 'complete'");
if (!usageColumns.has('token_fields')) db.exec('ALTER TABLE usage_events ADD COLUMN token_fields TEXT');

for (const column of ['job_id','review_id']) if (!usageColumns.has(column)) db.exec(`ALTER TABLE usage_events ADD COLUMN ${column} TEXT`);
db.exec('CREATE INDEX IF NOT EXISTS usage_job ON usage_events(user_id,job_id,id)');
migrateUsageKeyKind(db);

// ---------- recording ----------

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0);

/** Server-side tool calls (web/X search) in a Responses API output, for providers that don't count them. */
const countSearchItems = (output: unknown) => (Array.isArray(output) ? output.filter((o: any) => /search/.test(String(o?.type ?? '')) && o?.type !== 'function_call').length : 0);

/** Price per million tokens for a model, from OpenRouter's catalog (exact id, or "vendor/<model>"). */
async function priceFor(model: string): Promise<{ input: number; output: number } | null> {
  const list = await openrouterModels().catch(() => []);
  model = model.replace(/:nitro$/, '');
  const m = list.find((x) => x.id === model) ?? list.find((x) => x.id.endsWith(`/${model}`));
  return m?.price ?? null;
}

export interface RecordOpts {
  keyKind?: UsageKeyKind;
  userId?: string | null;
  botId?: string | null;
  kind?: UsageKind;
  jobId?: string | null;
  reviewId?: string | null;
  model: string;
  provider?: string;
}

/**
 * Record a Responses API (or Chat Completions) result. Never throws: usage tracking must not
 * break the request it describes.
 */
export async function recordModelUsage(opts: RecordOpts & { response: any }): Promise<void> {
  try {
    const subscription = opts.response?.billing === 'subscription';
    const suppliedUsage = opts.response?.usage;
    const u = suppliedUsage && typeof suppliedUsage === 'object' && !Array.isArray(suppliedUsage) ? suppliedUsage : {};
    const observed = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
    const tokenValues: Record<string, unknown> = {
      input_tokens: u.input_tokens ?? u.prompt_tokens, cached_tokens: u.input_tokens_details?.cached_tokens ?? u.prompt_tokens_details?.cached_tokens,
      output_tokens: u.output_tokens ?? u.completion_tokens, reasoning_tokens: u.output_tokens_details?.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens,
    };
    let tokenFields = Object.keys(tokenValues).filter(key => observed(tokenValues[key]));
    const suppliedStatus = opts.response?.usage_status;
    const usageStatus: 'complete' | 'partial' | 'unavailable' = subscription && (suppliedStatus === 'complete' || suppliedStatus === 'partial' || suppliedStatus === 'unavailable') ? suppliedStatus
      : !tokenFields.length ? 'unavailable'
      : subscription && opts.response.stopped || !observed(tokenValues.input_tokens) || !observed(tokenValues.output_tokens) ? 'partial' : 'complete';
    // Keep the request even when its provider counters are unknown. Storage
    // zeros are placeholders behind this explicit mask, never measurements.
    if (usageStatus === 'unavailable') tokenFields = [];
    const who = attribution(opts);
    const captured = responseUsageKey(opts.response);
    const provider = captured?.provider ?? opts.provider ?? opts.response?.provider ?? llmProvider();
    const keyKind = subscription ? 'subscription' : captured?.keyKind ?? opts.keyKind ?? requestKeyKind(who.userId, provider);
    const count = (field: string) => tokenFields.includes(field) ? tokenValues[field] as number : 0;
    const input = count('input_tokens');
    const cached = count('cached_tokens');
    const output = count('output_tokens');
    const reasoning = count('reasoning_tokens');
    const tools = num(u.num_server_side_tools_used) || countSearchItems(opts.response?.output);
    let cost: number | null = null;
    let source: 'provider' | 'estimate' | 'subscription' | null = null;
    if (subscription) { cost = 0; source = 'subscription'; }
    else if (typeof u.cost === 'number' && Number.isFinite(u.cost)) { cost = u.cost; source = 'provider'; }
    else if (u.cost_in_usd_ticks != null && Number.isFinite(Number(u.cost_in_usd_ticks))) { cost = Number(u.cost_in_usd_ticks) / 1e10; source = 'provider'; }
    else if (tokenFields.includes('input_tokens') && tokenFields.includes('output_tokens')) {
      const p = await priceFor(opts.model);
      if (p && (input || output)) { cost = (input * p.input + output * p.output) / 1e6; source = 'estimate'; }
    }
    insert({
      userId: who.userId, botId: who.botId, kind: who.kind, jobId: who.jobId, reviewId: who.reviewId, provider, keyKind, model: opts.response?.billing === 'subscription' && typeof opts.response.model === 'string' ? opts.response.model : opts.model,
      input, cached, output, reasoning, tools, units: null, unit: null, cost, source,
      byok: typeof u.is_byok === 'boolean' ? (u.is_byok ? 1 : 0) : null, requestId: typeof opts.response?.id === 'string' ? opts.response.id : null,
      usageStatus, tokenFields,
    });
  } catch (e) {
    console.warn('[usage] could not record', (e as Error)?.message);
  }
}

/** Record a non-token request (audio seconds, characters, voice minutes), with a cost if the provider reported one. */
export function recordUnits(opts: RecordOpts & { units: number; unit: string; costUsd?: number | null; requestId?: string | null }) {
  try {
    const who = attribution(opts);
    const provider = opts.provider ?? llmProvider();
    insert({
      userId: who.userId, botId: who.botId, kind: who.kind, jobId: who.jobId, reviewId: who.reviewId, provider, keyKind: opts.keyKind ?? requestKeyKind(who.userId, provider), model: opts.model,
      input: 0, cached: 0, output: 0, reasoning: 0, tools: 0, units: opts.units, unit: opts.unit,
      cost: opts.costUsd ?? null, source: opts.costUsd != null ? 'provider' : null, byok: null, requestId: opts.requestId ?? null,
      usageStatus: 'complete', tokenFields: [],
    });
  } catch (e) {
    console.warn('[usage] could not record', (e as Error)?.message);
  }
}

function requestKeyKind(userId: string | null, provider: string): UsageKeyKind {
  return isTenant || provider === 'openrouter' && usesPersonalOpenRouter(userId) ? 'personal' : 'native';
}

function insert(r: {
  keyKind: UsageKeyKind;
  userId: string | null; botId: string | null; kind: string; jobId: string|null; reviewId: string|null; provider: string; model: string;
  input: number; cached: number; output: number; reasoning: number; tools: number;
  units: number | null; unit: string | null; cost: number | null; source: string | null; byok: number | null; requestId: string | null;
  usageStatus: 'complete' | 'partial' | 'unavailable'; tokenFields: string[] | null;
}) {
  db.prepare(`INSERT INTO usage_events(user_id,bot_id,kind,provider,model,input_tokens,cached_tokens,output_tokens,reasoning_tokens,tool_calls,units,unit,cost_usd,cost_source,byok,request_id,usage_status,token_fields,created_at,job_id,review_id,key_kind)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(r.userId, r.botId, r.kind, r.provider, r.model, r.input, r.cached, r.output, r.reasoning, r.tools, r.units, r.unit, r.cost, r.source, r.byok, r.requestId, r.usageStatus, r.tokenFields === null ? null : JSON.stringify(r.tokenFields), now(), r.jobId, r.reviewId, r.keyKind);
  // A recorded charge still invalidates usage after its originating run stops.
  if (r.userId) afterCommit(() => withRun(undefined, () => hub.emit(r.userId!, { type: 'usage' })));
}

// ---------- reporting ----------

export type UsageRange = 'today' | '7d' | '30d' | 'month';

/** Calendar days in the report account's zone; daily message limits remain UTC. */
export function rangeBounds(range: UsageRange, at = Date.now(), timezone = 'UTC'): { from: number; to: number; days: number } {
  const today = reportDay(at, timezone);
  const days = range === 'today' ? 1 : range === '7d' ? 7 : range === 'month' ? Number(today.slice(-2)) : 30;
  return { from: reportDayStart(shiftDay(today, 1 - days), timezone), to: at, days };
}

export function usageTimezone(userId: string | null, fallback?: string | null): string {
  // Internal callers can use the base account schema before profile fields are installed.
  const user = userId ? db.prepare('SELECT * FROM users WHERE id=?').get(userId) as { timezone?: string | null } | undefined : null;
  // Without a saved account zone, reports use the zone the browser reports instead of UTC.
  return reportTimezone(user?.timezone || fallback);
}

db.function('usage_day', { deterministic: true }, (at, timezone) => reportDay(Number(at), String(timezone)));

const KIND_LABEL: Record<string, string> = {
  background_review: 'Background learning reviews', chat: 'Bot conversations', compaction: 'Memory: compacting history', memory: 'Memory: learning facts', voice: 'Voice calls',
  voice_summary: 'Voice call summaries', transcription: 'Voice notes & dictation', speech: 'Spoken replies', other: 'Other',
};

interface UsageCoverage { partialUsageRequests: number; unavailableUsageRequests: number; knownTokenRequests: number; knownInputRequests: number; knownOutputRequests: number }
interface Totals extends UsageCoverage { costUsd: number; estimatedUsd: number; unpricedRequests: number; unpricedVoice: number; inputTokens: number; cachedTokens: number; outputTokens: number; reasoningTokens: number; requests: number; toolCalls: number; voiceMinutes: number }

export interface UsageRow extends UsageCoverage { key: string; label: string; costUsd: number; tokens: number; requests: number; unpriced: number; minutes: number; recordings: number; characters: number; computerUsd?: number; computerHours?: number }

const known = (field: string) => `((token_fields IS NULL AND unit IS NULL) OR EXISTS (SELECT 1 FROM json_each(token_fields) WHERE value='${field}'))`;
const measured = (field: string) => `CASE WHEN ${known(field)} THEN ${field} ELSE 0 END`;
const measuredTokens = `(${measured('input_tokens')} + ${measured('output_tokens')})`;
const coverageSql = `COALESCE(SUM(CASE WHEN usage_status='partial' THEN 1 ELSE 0 END),0) partial,
  COALESCE(SUM(CASE WHEN usage_status='unavailable' THEN 1 ELSE 0 END),0) unavailable,
  COALESCE(SUM(CASE WHEN ${known('input_tokens')} OR ${known('output_tokens')} THEN 1 ELSE 0 END),0) known_tokens,
  COALESCE(SUM(CASE WHEN ${known('input_tokens')} THEN 1 ELSE 0 END),0) known_input,
  COALESCE(SUM(CASE WHEN ${known('output_tokens')} THEN 1 ELSE 0 END),0) known_output`;
const coverage = (row: any = {}): UsageCoverage => ({ partialUsageRequests: row.partial ?? 0, unavailableUsageRequests: row.unavailable ?? 0, knownTokenRequests: row.known_tokens ?? 0, knownInputRequests: row.known_input ?? 0, knownOutputRequests: row.known_output ?? 0 });

export interface UsageReport {
  timezone: string;
  range: { key: UsageRange; from: number; to: number };
  totals: Totals;
  billing: { sources: BillingSource[]; note: string };
  accounting: { unavailableUsage: 'counted'; tokenTotals: 'observed' };
  /** costUsd is AI only; computerUsd is the estimated computer (VM) cost that day. */
  days: ({ day: string; costUsd: number; computerUsd: number; tokens: number; requests: number } & UsageCoverage)[];
  computer: ComputerTotals;
  byBot: UsageRow[];
  byModel: UsageRow[];
  byKind: UsageRow[];
  byUser?: UsageRow[];
}

/** Usage for one account (userId) or for the whole server (userId null). */
export function usageReport(userId: string | null, range: UsageRange, timezone = usageTimezone(userId), at = Date.now()): UsageReport {
  timezone = reportTimezone(timezone);
  const { from, to, days } = rangeBounds(range, at, timezone);
  const where = userId ? 'user_id=? AND created_at>=? AND created_at<=?' : 'created_at>=? AND created_at<=?';
  const args = userId ? [userId, from, to] : [from, to];
  const SUMS = `COALESCE(SUM(cost_usd),0) cost, COALESCE(SUM(CASE WHEN cost_source='estimate' THEN cost_usd END),0) est,
    SUM(CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END) unpriced, COALESCE(SUM(${measured('input_tokens')}),0) inp, COALESCE(SUM(${measured('cached_tokens')}),0) cached,
    COALESCE(SUM(${measured('output_tokens')}),0) outp, COALESCE(SUM(${measured('reasoning_tokens')}),0) reas, COUNT(*) n, COALESCE(SUM(tool_calls),0) tools,
    COALESCE(SUM(CASE WHEN unit='minutes' THEN units END),0) mins, SUM(CASE WHEN cost_usd IS NULL AND kind='voice' THEN 1 ELSE 0 END) unpriced_voice, ${coverageSql}`;
  const t = db.prepare(`SELECT ${SUMS} FROM usage_events WHERE ${where}`).get(...args) as any;
  const totals: Totals = {
    costUsd: t.cost, estimatedUsd: t.est, unpricedRequests: t.unpriced ?? 0, unpricedVoice: t.unpriced_voice ?? 0, inputTokens: t.inp, cachedTokens: t.cached,
    outputTokens: t.outp, reasoningTokens: t.reas, requests: t.n, toolCalls: t.tools, voiceMinutes: t.mins, ...coverage(t),
  };

  const fromDay = reportDay(from, timezone);
  const sources = db.prepare(`SELECT CASE WHEN cost_source='subscription' THEN 'subscription' ELSE 'api' END source,
      provider, COUNT(*) requests, COALESCE(SUM(cost_usd),0) costUsd,
      COALESCE(SUM(CASE WHEN cost_source='estimate' THEN cost_usd END),0) estimatedUsd,
      SUM(CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END) unpricedRequests
    FROM usage_events WHERE ${where} GROUP BY source, provider ORDER BY source, provider`).all(...args) as BillingSource[];
  const billing = { sources, note: billingNote(sources) };
  const toDay = reportDay(to, timezone);
  const vmDays = computerByDay(userId, fromDay, toDay, timezone, to);
  const dayRows = db.prepare(`SELECT usage_day(created_at, ?) day, COALESCE(SUM(cost_usd),0) cost,
      COALESCE(SUM(${measuredTokens}),0) tokens, COUNT(*) n, ${coverageSql} FROM usage_events WHERE ${where} GROUP BY day`).all(timezone, ...args) as any[];
  const byDay = new Map(dayRows.map((r) => [r.day, r]));
  const dayList = Array.from({ length: days }, (_, i) => {
    const day = shiftDay(fromDay, i);
    const r = byDay.get(day);
    return { day, costUsd: r?.cost ?? 0, computerUsd: vmDays.get(day) ?? 0, tokens: r?.tokens ?? 0, requests: r?.n ?? 0, ...coverage(r) };
  });

  const group = (col: string) =>
    (db.prepare(`SELECT ${col} k, COALESCE(SUM(cost_usd),0) cost, COALESCE(SUM(${measuredTokens}),0) tokens, COUNT(*) n,
        SUM(CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END) unpriced,
        COALESCE(SUM(CASE WHEN unit='minutes' THEN units END),0) mins, COALESCE(SUM(CASE WHEN unit='recordings' THEN units END),0) recs,
        COALESCE(SUM(CASE WHEN unit='characters' THEN units END),0) chars, ${coverageSql}
      FROM usage_events WHERE ${where} GROUP BY ${col} ORDER BY cost DESC, tokens DESC`).all(...args) as any[]);
  const extra = (r: any) => ({ unpriced: r.unpriced ?? 0, minutes: r.mins, recordings: r.recs, characters: r.chars, ...coverage(r) });

  // Across accounts several Bots share a name (everyone starts with Quinn), so name the owner too.
  const botNames = new Map((db.prepare(`SELECT b.id, b.name, COALESCE(u.name, u.email, '') owner FROM bots b LEFT JOIN users u ON u.id=b.user_id`).all() as { id: string; name: string; owner: string }[])
    .map((b) => [b.id, userId || !b.owner ? b.name : `${b.name} · ${b.owner}`]));
  const byBot = group('bot_id').map((r) => ({ key: r.k ?? '', label: r.k ? botNames.get(r.k) ?? 'Removed Bot' : 'Not tied to a Bot', costUsd: r.cost, tokens: r.tokens, requests: r.n, ...extra(r) }));
  const byModel = group('model').map((r) => ({ key: r.k, label: r.k, costUsd: r.cost, tokens: r.tokens, requests: r.n, ...extra(r) }));
  const byKind = group('kind').map((r) => ({ key: r.k, label: KIND_LABEL[r.k] ?? r.k, costUsd: r.cost, tokens: r.tokens, requests: r.n, ...extra(r) }));

  const report: UsageReport = { timezone, range: { key: range, from, to }, totals, billing, accounting: { unavailableUsage: 'counted', tokenTotals: 'observed' }, days: dayList, computer: computerTotals(userId, fromDay, toDay, timezone, to), byBot, byModel, byKind };
  if (!userId) {
    const users = new Map((db.prepare('SELECT id, name, email, phone FROM users').all() as any[]).map((u) => [u.id, u]));
    const vmUsers = computerByUser(fromDay, toDay, timezone, to);
    const nameOf = (id: string) => {
      const u = id ? users.get(id) : null;
      return u ? (u.name || u.email || (u.phone ? `+${u.phone}` : id)) : id ? 'Deleted account' : 'Not tied to an account';
    };
    const rows: UsageRow[] = group('user_id').map((r) => {
      const vm = vmUsers.get(r.k ?? '');
      return { key: r.k ?? '', label: nameOf(r.k ?? ''), costUsd: r.cost, tokens: r.tokens, requests: r.n, ...extra(r), computerUsd: vm?.costUsd ?? 0, computerHours: vm?.runningHours ?? 0 };
    });
    // Accounts whose only cost is their computer.
    for (const [id, vm] of vmUsers) {
      if (!rows.some((r) => r.key === id)) rows.push({ key: id, label: nameOf(id), costUsd: 0, tokens: 0, requests: 0, unpriced: 0, minutes: 0, recordings: 0, characters: 0, ...coverage(), computerUsd: vm.costUsd, computerHours: vm.runningHours });
    }
    report.byUser = rows;
  }
  return report;
}

/** CSV of raw events (no message content is ever stored here). */
export function usageCsv(userId: string | null, range: UsageRange, timezone = usageTimezone(userId), at = Date.now()): string {
  timezone = reportTimezone(timezone);
  const { from, to } = rangeBounds(range, at, timezone);
  const rows = (userId
    ? db.prepare('SELECT * FROM usage_events WHERE user_id=? AND created_at>=? AND created_at<=? ORDER BY created_at').all(userId, from, to)
    : db.prepare('SELECT * FROM usage_events WHERE created_at>=? AND created_at<=? ORDER BY created_at').all(from, to)) as any[];
  const cols = ['time_utc', 'account', 'bot', 'activity', 'provider', 'model', 'input_tokens', 'cached_tokens', 'output_tokens', 'reasoning_tokens', 'tool_calls', 'units', 'unit', 'cost_usd', 'cost_source', 'usage_status', 'day', 'timezone'];
  const esc = (v: unknown) => {
    const s = v == null ? '' : String(v);
    return /[",\n]/.test(s) || /^[=+\-@]/.test(s) ? `"${s.replace(/"/g, '""').replace(/^([=+\-@])/, "'$1")}"` : s;
  };
  const lines = rows.map((r) => {
    const fields: string[] | null = r.token_fields === null ? null : JSON.parse(r.token_fields);
    const token = (key: string) => (fields === null ? r.unit === null : fields.includes(key)) ? r[key] : null;
    return [new Date(r.created_at).toISOString(), r.user_id, r.bot_id, r.kind, r.provider, r.model, token('input_tokens'), token('cached_tokens'), token('output_tokens'), token('reasoning_tokens'), r.tool_calls, r.units, r.unit, r.cost_usd, r.cost_source, r.usage_status, reportDay(r.created_at, timezone), timezone].map(esc).join(',');
  });
  const fromDay = reportDay(from, timezone);
  const toDay = reportDay(to, timezone);
  // Computer time: one row per day, computer and state (hours, estimated cost).
  for (const v of computerCsvRows(userId, fromDay, toDay, timezone, to)) {
    const size = v.cpus ? `${v.cpus} vCPU${v.memory_mb ? ` / ${v.memory_mb} MB` : ''}${v.disk_gb ? ` / ${v.disk_gb} GB disk` : ''}` : '';
    lines.push([new Date(reportDayStart(v.day, timezone)).toISOString(), v.user_id, '', `computer_${v.state}`, v.provider, size, 0, 0, 0, 0, 0, Math.round((v.seconds / 3600) * 1000) / 1000, 'hours', v.cost_usd, 'estimate', 'complete', v.day, timezone].map(esc).join(','));
  }
  return [cols.join(','), ...lines].join('\n') + '\n';
}

/** Meter export is explicitly UTC and scoped to one account. No tokens, prompts or provider identities leave the tenant.
 * Re-send the last 32 days, including empty days, so late prices and month rollover converge by replacement.
 * Cost has the same recorded/estimated semantics as usageReport.totals.costUsd, not a provider invoice.
 */
export function dailyMeterClaims(userId: string, at = Date.now()): import('./runtime/meter-contract.js').MeterDay[] {
  const dayMs = 86_400_000, last = new Date(at).toISOString().slice(0,10), start = Date.parse(last)-31*dayMs;
  const events = db.prepare(`SELECT strftime('%Y-%m-%d',created_at/1000,'unixepoch') day,
    COALESCE(sum(cost_usd),0) modelSpendUsd, COALESCE(sum(CASE WHEN unit='minutes' THEN units ELSE 0 END),0) voiceMinutes
    FROM usage_events WHERE user_id=? AND created_at>=? AND created_at<=? GROUP BY day`).all(userId,start,at) as {day:string;modelSpendUsd:number;voiceMinutes:number}[];
  const computers = db.prepare(`SELECT day,COALESCE(sum(seconds),0)/60 AS minutes FROM vm_usage
    WHERE user_id=? AND state='running' AND day>=? AND day<=? GROUP BY day`).all(userId,new Date(start).toISOString().slice(0,10),last) as {day:string;minutes:number}[];
  return Array.from({length:32},(_,i)=>{
    const day=new Date(start+i*dayMs).toISOString().slice(0,10),event=events.find(e=>e.day===day);
    return {day,modelSpendUsd:event?.modelSpendUsd??0,voiceMinutes:event?.voiceMinutes??0,computerMinutes:computers.find(c=>c.day===day)?.minutes??0};
  });
}
