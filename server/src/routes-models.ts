import { accountAgentCli, cachedCliCatalog, cliDisplayCatalog, cliModelCatalog, connectedCliProviders } from './cli/catalog.js';
import { accountDefaultLabel, apiModelFor, apiProviderFor, blockedText, botBilling, bindingOn, CHOICE_LABEL, choicePlan, effortName, isBotBilling, modelEffortText, refreshedPlanModelName, setBotBilling, BOT_BILLINGS } from './agent/binding.js';
import { cliPlanUsageReport } from './plan-usage.js';
import type { CliProvider } from './cli/store.js';
import { createHash } from 'node:crypto';
import { MetadataCache } from './lib/metadata-cache.js';
import { cliRuntime, selectedCli } from './cli/store.js';
import { LEGACY_PROFILE_KEY, runPlanAccount } from './providers/plan-accounts.js';
import { Hono } from 'hono';
import { db } from './db.js';
import { env } from './env.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { defaultModel, hasModelAccess, modelAccessByBot, llmProvider, openrouterModels, type ModelInfo } from './lib/llm.js';
import { withUsage } from './usage-context.js';
import { verifyDirectKey } from './settings.js';
import { getBotRow } from './store.js';
import { ANALYTICS_RANGES, botAnalytics, type AnalyticsRange } from './analytics.js';
import { agentCli } from './cli/catalog.js';
import { backupPlanOn, backupSettingView, isBackupChoice, setBotBackupChoice } from './providers/backup-plan.js';

/**
 * /api/models: the composer's model picker (every signed-in user, not just the owner): the models the
 * server's provider offers, with their effort levels, the user's favourites, and provider icons.
 * Also /api/bots/:id/analytics (a Bot's messages and estimated time saved).
 */
export const modelsApi = new Hono<AuthVars>();
modelsApi.use('*', requireUser);
modelsApi.use('/models', async (c, next) => {
  const started = performance.now();
  await next();
  c.header('Server-Timing', `models;dur=${(performance.now() - started).toFixed(1)}`);
  c.header('Cache-Control', 'no-store');
});
const directModels = new MetadataCache<string[]>();

/** "Anthropic: Claude Opus 5.5" → "Opus 5.5"; "OpenAI: GPT-5.5" → "GPT-5.5". */
export function shortName(m: Pick<ModelInfo, 'name' | 'author'>): string {
  let n = m.name.includes(': ') ? m.name.slice(m.name.indexOf(': ') + 2) : m.name;
  if (m.author === 'anthropic') n = n.replace(/^Claude /, '');
  return n;
}

/** Suggested favourites when the user hasn't chosen any: the first few of these the catalog has. */
const SUGGESTED = ['anthropic/claude-opus-5.5', 'openai/gpt-5.5', 'anthropic/claude-sonnet-5.5', 'google/gemini-4-argon', 'x-ai/grok-4.7'];

function favouritesOf(userId: string): string[] | null {
  const raw = (db.prepare('SELECT favorite_models FROM users WHERE id=?').get(userId) as any)?.favorite_models;
  if (!raw) return null;
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : null; } catch { return null; }
}

/**
 * Other connected plans retain complete cached rows. Codex shares the active plan's bounded display
 * read; a missing Claude catalog warms in the background.
 */
async function otherPlans(userId: string, active: CliProvider) {
  const plans: { provider: CliProvider; models: unknown[]; defaultModel: string | null; catalogComplete: boolean; stale: boolean }[] = [];
  for (const provider of connectedCliProviders(userId)) {
    if (provider === active) continue;
    const cached = cachedCliCatalog(userId, provider);
    if (cached?.complete) {
      plans.push({ provider, models: cached.models, defaultModel: cached.defaultModel, catalogComplete: true, stale: false });
    } else if (cached || provider === 'codex') {
      const data = await cliDisplayCatalog(userId, provider).catch(() => null);
      plans.push({ provider, models: data?.models ?? [], defaultModel: data?.defaultModel ?? null,
        catalogComplete: data?.complete ?? false, stale: data?.stale ?? true });
    } else {
      void cliModelCatalog(userId, provider).catch(() => {});
      plans.push({ provider, models: [], defaultModel: null, catalogComplete: false, stale: true });
    }
  }
  return plans;
}

modelsApi.get('/models', async (c) => {
  const user = c.get('user');
  const provider = llmProvider();
  const cli = selectedCli(user.id);
  const botAccess = modelAccessByBot(user.id);
  if (cli) {
    c.header('Cache-Control', 'no-store');
    try {
      const data = await cliDisplayCatalog(user.id, cli);
      const ids = new Set(data.models.map(m => m.id));
      const saved = favouritesOf(user.id)?.filter(id => ids.has(id));
      // Plan models carry their own Fast support; canFast says whether any of them has it.
      return c.json({ provider, botAccess, billing: 'plan', canFast: data.models.some(m => (m as { fast?: boolean }).fast), ...data, catalogComplete: data.complete, usage: cliPlanUsageReport(user.id, cli), plans: await otherPlans(user.id, cli), favourites: saved?.length ? saved : data.models.slice(0, 12).map(m => m.id) });
    } catch (e) { return c.json({ provider, botAccess, billing: 'plan', catalogComplete: false, canFast: false, models: [], favourites: [], plans: await otherPlans(user.id, cli).catch(() => []), error: (e as Error).message }); }
  }
  let models: (ModelInfo & { short: string })[] = [];
  let error: string | undefined;
  if (provider === 'openrouter') {
    try { models = (await openrouterModels()).map((m) => ({ ...m, short: shortName(m) })); }
    catch (e: any) { error = String(e?.message ?? e); }
  } else if (env.directKey) {
    try {
      const key = createHash('sha256').update(JSON.stringify([user.id, env.directBaseUrl, env.directKey, env.directModel])).digest('hex');
      const ids = await directModels.read(key, async signal => {
        const r = await verifyDirectKey(env.directKey, env.directModel, signal);
        if (!r.ok) throw new Error(r.error);
        return r.models;
      });
      models = ids.map((id) => ({ id, name: id, short: id, author: 'custom', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium', vision: true, reasoning: true, context: 0, price: { input: 0, output: 0 } }));
    } catch (e) { error = (e as Error).message; }
  }
  const ids = new Set(models.map((m) => m.id));
  const saved = favouritesOf(user.id);
  const favourites = (saved ?? SUGGESTED).filter((id) => ids.has(id)).slice(0, 12);
  // access: 'none' when no plan or key can run a model; the composer shows the connect prompt.
  return c.json({ provider, botAccess, billing: 'api', access: hasModelAccess(user.id) ? 'ready' : 'none', canFast: provider === 'openrouter', defaultModel: defaultModel(), models: models.map(m => ({ ...m, billing: 'api' })), favourites, suggested: saved === null, error });
});

modelsApi.put('/models/favourites', async (c) => {
  const p = await c.req.json().catch(() => ({}));
  const ids = Array.isArray(p.ids) ? [...new Set(p.ids.filter((x: unknown): x is string => typeof x === 'string' && x.length > 0 && x.length <= 120))].slice(0, 12) : null;
  if (!ids) return c.json({ error: 'ids must be a list of model ids' }, 400);
  db.prepare('UPDATE users SET favorite_models=? WHERE id=?').run(JSON.stringify(ids), c.get('user').id);
  return c.json({ favourites: ids });
});

async function modelDefaultView(userId: string, plan: CliProvider | null) {
  const id = plan ? `${plan}/default` : apiModelFor(userId, null);
  const provider = plan ? `${plan}-cli` : apiProviderFor(userId);
  // Display metadata may use the last known catalog. A cold bundled Codex read can take over 3s.
  const catalog = plan ? await cliModelCatalog(userId, plan, AbortSignal.timeout(30_000)).catch(() => cachedCliCatalog(userId, plan)) : null;
  const info = catalog?.models.find(model => model.id === catalog.defaultModel);
  const name = info?.name ?? (id === 'codex/default' ? 'Codex CLI default' : id === 'claude/default' ? 'Claude Code default' : id);
  return { provider, id: info?.id ?? id, name };
}

// A new Bot has no binding yet and starts on the account default.
modelsApi.get('/models/default', async (c) => {
  c.header('Cache-Control', 'no-store');
  const userId = c.get('user').id, draft = c.req.query('model');
  if (draft !== undefined && draft.length > 120) return c.json({ error: 'model is too long' }, 400);
  return c.json(await withUsage({ userId }, () => modelDefaultView(userId, agentCli(userId, null, draft === undefined ? undefined : draft || null))));
});

/** Read-only default for this Bot, using the same provider scope and catalog as a new run. */
modelsApi.get('/bots/:id/model-default', async (c) => {
  const userId = c.get('user').id;
  const bot = getBotRow(c.req.param('id'));
  if (!bot || bot.user_id !== userId) return c.json({ error: 'not found' }, 404);
  c.header('Cache-Control', 'no-store');
  const draft = c.req.query('model');
  if (draft !== undefined && draft.length > 120) return c.json({ error: 'model is too long' }, 400);
  return c.json(await withUsage({ userId, botId: bot.id }, () => modelDefaultView(userId, agentCli(userId, bot.id, draft === undefined ? undefined : draft || null))));
});

// ---------- provider icons: OpenRouter's, fetched once and served from here ----------

const ICON_FILES: Record<string, string> = {
  anthropic: 'Anthropic.svg', openai: 'OpenAI.svg', google: 'GoogleGemini.svg', meta: 'Meta.png', 'meta-llama': 'Meta.png',
  mistralai: 'Mistral.png', deepseek: 'DeepSeek.png', qwen: 'Qwen.png', moonshotai: 'MoonshotAI.png', cohere: 'Cohere.png',
};
const icons = new Map<string, { at: number; type: string; body: ArrayBuffer } | { at: number; missing: true }>();

modelsApi.get('/models/icon/:author', async (c) => {
  const author = c.req.param('author').toLowerCase();
  const file = ICON_FILES[author];
  if (!file) return c.body(null, 404);
  let hit = icons.get(author);
  const fresh = hit && Date.now() - hit.at < ('missing' in hit ? 3_600_000 : 86_400_000);
  if (!hit || !fresh) {
    try {
      const r = await fetch(`https://openrouter.ai/images/icons/${file}`, { signal: AbortSignal.timeout(8000) });
      const type = r.headers.get('content-type') ?? '';
      const body = await r.arrayBuffer();
      hit = r.ok && /^image\/(svg\+xml|png)/.test(type) && body.byteLength < 400_000 ? { at: Date.now(), type: type.split(';')[0], body } : { at: Date.now(), missing: true };
    } catch { hit = { at: Date.now(), missing: true }; }
    icons.set(author, hit);
  }
  if ('missing' in hit) return c.body(null, 404);
  return c.body(hit.body, 200, {
    'Content-Type': hit.type,
    'Cache-Control': 'private, max-age=86400',
    // A third party's SVG: never let it run script, even if opened directly.
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:",
    'X-Content-Type-Options': 'nosniff',
  });
});

// ---------- a Bot's billing choice (S16, flag per_bot_binding; B11.1 and B11.2) ----------

/** What Bot settings shows under "Runs on". With the flag off or log: { enabled: false } and no UI. */
async function botBindingView(userId: string, botId: string) {
  const bot = getBotRow(botId);
  const choice = botBilling(userId, botId);
  const accountPlan = accountAgentCli(userId, botId);
  const chosen = choicePlan(choice);
  const plan = chosen === undefined ? accountPlan : chosen;
  let model: string;
  if (plan) model = await refreshedPlanModelName(userId, plan, bot.model);
  else {
    // The model an API run would use for this Bot (the account's API provider, the Bot's saved API model if it suits).
    const id = apiModelFor(userId, bot.model);
    const known = apiProviderFor(userId) === 'openrouter' ? (await openrouterModels().catch(() => [] as ModelInfo[])).find(m => m.id === id) : undefined;
    model = known ? shortName(known) : id;
  }
  const account = plan ? runPlanAccount(userId, plan, botId, null) : undefined;
  const signedIn = account && (!account.ok || account.account.profileKey !== LEGACY_PROFILE_KEY)
    ? account.ok && account.account.location === cliRuntime(userId)
    : !!plan && connectedCliProviders(userId).includes(plan);
  return {
    enabled: true as const,
    billing: choice,
    planAccountRef: (db.prepare('SELECT plan_account_ref FROM bots WHERE id=?').get(botId) as { plan_account_ref: string | null } | undefined)?.plan_account_ref ?? null,
    options: [{ value: null, label: accountDefaultLabel(accountPlan) }, ...BOT_BILLINGS.map(value => ({ value, label: CHOICE_LABEL[value] }))],
    runsOn: { billing: plan ? 'plan' as const : 'api' as const, plan },
    detail: modelEffortText(model, effortName(bot.effort, plan)),
    blocked: plan && !signedIn ? { plan, text: blockedText(bot.name, plan) } : null,
  };
}

modelsApi.get('/bots/:id/binding', async (c) => {
  const user = c.get('user');
  const b = getBotRow(c.req.param('id'));
  if (!b || b.user_id !== user.id) return c.json({ error: 'not found' }, 404);
  c.header('Cache-Control', 'no-store');
  if (!bindingOn(user.id)) return c.json({ enabled: false });
  return c.json(await botBindingView(user.id, b.id));
});

modelsApi.put('/bots/:id/binding', async (c) => {
  const user = c.get('user');
  const b = getBotRow(c.req.param('id'));
  if (!b || b.user_id !== user.id || !bindingOn(user.id)) return c.json({ error: 'not found' }, 404);
  const p = await c.req.json().catch(() => null) as { billing?: unknown } | null;
  if (!p || !('billing' in p) || !(p.billing === null || isBotBilling(p.billing))) return c.json({ error: 'billing must be null, plan_claude, plan_codex or api' }, 400);
  // Only new runs read it: a running run keeps the binding it was admitted with.
  setBotBilling(user.id, b.id, p.billing);
  return c.json(await botBindingView(user.id, b.id));
});

// ---------- a Bot's plan backup (S21, flag backup_plan; MPR-03.7) ----------

/** "If this plan hits its limit". With the flag off or log: { enabled: false } and no UI. */
modelsApi.get('/bots/:id/backup-plan', (c) => {
  const user = c.get('user');
  const b = getBotRow(c.req.param('id'));
  if (!b || b.user_id !== user.id) return c.json({ error: 'not found' }, 404);
  c.header('Cache-Control', 'no-store');
  return c.json(backupSettingView(user.id, b.id, agentCli(user.id, b.id)));
});

modelsApi.put('/bots/:id/backup-plan', async (c) => {
  const user = c.get('user');
  const b = getBotRow(c.req.param('id'));
  if (!b || b.user_id !== user.id || !backupPlanOn(user.id)) return c.json({ error: 'not found' }, 404);
  const p = await c.req.json().catch(() => null) as { choice?: unknown } | null;
  if (!p || !isBackupChoice(p.choice)) return c.json({ error: 'choice must be wait or other_plan' }, 400);
  setBotBackupChoice(user.id, b.id, p.choice);
  return c.json(backupSettingView(user.id, b.id, agentCli(user.id, b.id)));
});

// ---------- a Bot's analytics ----------

modelsApi.get('/bots/:id/analytics', (c) => {
  const b = getBotRow(c.req.param('id'));
  if (!b || b.user_id !== c.get('user').id) return c.json({ error: 'not found' }, 404);
  const range = ANALYTICS_RANGES.includes(c.req.query('range') as AnalyticsRange) ? (c.req.query('range') as AnalyticsRange) : '7d';
  return c.json(botAnalytics(b.id, range));
});
