import { EFFORT_ORDER, supportedModelEfforts, modelDefaultEffort } from '../../../server/src/lib/model-efforts';
import { create } from 'zustand';
import { useStore } from '../store';
import type { Bot, Effort } from '@shared/types';
import { modelDisplayName } from './modelDisplay';
import { readDeadline } from './readDeadline';

/** The composer's model picker: the provider's models, the user's favourites, effort levels. */

export interface PlanUsage {
  available: boolean; checkedAt: number;
  /** Epoch ms after which the reading is no longer current (older servers: checkedAt + 30s). */
  currentUntil?: number;
  /** Why there is no reading: see PlanUsageReason. */
  reason?: 'checking' | 'read-failed' | 'bridge-outdated' | 'not-shared';
  windows: { label: string; usedPercent: number; resetsAt: number | null; kind?: 'session' | 'weekly' }[];
}
export type ModelProvider = 'openrouter' | 'direct' | 'codex-cli' | 'claude-cli';

export interface PickerModel {
  billing?: 'api' | 'plan';
  resolvedModel?: string;
  id: string;
  name: string;
  /** Short display name: "Opus 5.5", "GPT-5.5". */
  short: string;
  author: string;
  /** Effort levels the model accepts: null = use a verified fallback, [] = no effort selection. */
  efforts: string[] | null;
  defaultEffort: string | null;
  reasoning: boolean;
  vision: boolean;
  context: number;
  /** Plan models: the connected CLI reports Fast mode for this exact model. */
  fast?: boolean;
  /** The CLI's own description of each level, when it gives one (Codex). */
  effortNotes?: Partial<Record<string, string>>;
}

/** Another connected plan, listed under its own heading. Its models come from what the server already knows. */
export interface OtherPlan { provider: 'codex' | 'claude'; models: PickerModel[]; defaultModel: string | null; catalogComplete?: boolean }

/** The picker gives up waiting after this long and offers Retry. Background retries continue. */
export const MODEL_LOAD_TIMEOUT_MS = 10_000;
export const MODELS_ERROR = "Couldn't load models";

/** No answer from the server: offline, a restart, or a gateway saying the app is starting. */
class ServerUnanswered extends Error {}
/** The server answered with an error status. 5xx is the server's own trouble, so it is transient. */
class RequestFailed extends Error { constructor(message: string, readonly status: number) { super(message); } }
async function req<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let r: Response;
  try {
    r = await fetch(`/api${path}`, { method, signal, credentials: 'include', headers: body ? { 'content-type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
  } catch (error) {
    if ((error as Error | undefined)?.name === 'AbortError') throw error;
    throw new ServerUnanswered('The server did not answer.');
  }
  if (r.status === 502 || r.status === 503 || r.status === 504) throw new ServerUnanswered(`The server is restarting (${r.status}).`);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new RequestFailed(j.error ?? `Request failed (${r.status})`, r.status);
  return j as T;
}

interface ModelsState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  stale: boolean;
  catalogComplete: boolean;
  provider: ModelProvider | null;
  billing: 'api' | 'plan' | null;
  /** 'none': no connected plan and no API key, so chat shows the connect prompt instead of sending into an error. */
  access: 'ready' | 'none' | null;
  botAccess: Record<string, 'ready' | 'none'>;
  defaultModel: string | null;
  plan: string | null;
  usage: PlanUsage | null;
  canFast: boolean;
  models: PickerModel[];
  byId: Map<string, PickerModel>;
  favourites: string[];
  plans: OtherPlan[];
  error: string | null;
  /** The provider's reason when it gave one (for example a signed out plan). */
  errorDetail: string | null;
  load(force?: boolean): Promise<void>;
  /** User Retry: shows loading again and restarts the bounded wait. */
  retry(): Promise<void>;
  setFavourites(ids: string[]): Promise<void>;
}

let loadVersion = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
let retryAttempt = 0;
let activeVersion: number | undefined;
/**
 * The last failure got no answer from the server (offline, a restart, or the app reconnecting).
 * That is transient: it never ends in "Models unavailable", which needs an answer from the server.
 */
let waitingForServer = false;
const retryDelays = [1000, 2000, 4000, 8000];
/** An error the server or provider answered with keeps doubling up to five minutes. */
export const ANSWERED_RETRY_MAX_MS = 5 * 60_000;
/** Right after the live stream reconnects a provider may still be starting: its error keeps the list. */
export const RECONNECT_GRACE_MS = 30_000;
let reconnectGrace: ReturnType<typeof setTimeout> | undefined;
function endReconnectGrace() { clearTimeout(reconnectGrace); reconnectGrace = undefined; }
/** A loaded list stays only while the failure is transient: no answer, a 5xx, offline or just reconnected. */
function keepsLoadedList(error?: unknown) {
  if (!useStore.getState().sseConnected || reconnectGrace !== undefined) return true;
  if (error === undefined) return false;
  if (error instanceof RequestFailed) return error.status >= 500;
  return true;
}
// A known background refresh is checked within eight seconds of completion.
// Transport failures back off to ten seconds, the same ceiling as the live stream reconnect.
// An answered error (a provider reason or a 4xx) backs off further, up to ANSWERED_RETRY_MAX_MS.
function retryLoad(version: number, refreshing = false, answered = false) {
  clearTimeout(retryTimer);
  const delay = answered ? Math.min(1000 * 2 ** retryAttempt, ANSWERED_RETRY_MAX_MS) : retryDelays[retryAttempt] ?? 10_000;
  retryAttempt++;
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    if (version === loadVersion) void useModels.getState().load(true);
  }, refreshing ? Math.min(delay, 8000) : delay);
}
/** Bounded wait: without a catalog after MODEL_LOAD_TIMEOUT_MS the picker shows the error and Retry. */
function armDeadline() {
  if (deadlineTimer !== undefined) return;
  deadlineTimer = setTimeout(() => {
    deadlineTimer = undefined;
    if (useModels.getState().status !== 'ready' && !waitingForServer) useModels.setState({ status: 'error', error: MODELS_ERROR });
  }, MODEL_LOAD_TIMEOUT_MS);
}
function clearDeadline() { clearTimeout(deadlineTimer); deadlineTimer = undefined; }
const EMPTY = { status: 'idle' as const, stale: false, catalogComplete: true, provider: null, billing: null, access: null, botAccess: {}, defaultModel: null, plan: null, usage: null, canFast: false, models: [], byId: new Map(), favourites: [], plans: [], error: null, errorDetail: null };
export const useModels = create<ModelsState>((set, get) => ({
  ...EMPTY,
  async load(force) {
    // Session restoration owns the account identity. Never cache an anonymous
    // response or let a previous account's request populate this account.
    if (!useStore.getState().user?.id) return;
    if (!force && (get().status === 'ready' || activeVersion !== undefined || retryTimer !== undefined)) return;
    clearTimeout(retryTimer); retryTimer = undefined;
    const version = ++loadVersion;
    activeVersion = version;
    // A refresh keeps a loaded list on screen. Only a first load shows loading, with a bounded wait.
    const loaded = get().status === 'ready';
    if (!loaded) { if (get().status !== 'error') set({ status: 'loading', error: null }); armDeadline(); }
    try {
      const r = await readDeadline(signal => req<{ provider: ModelProvider; billing: 'api' | 'plan'; access?: 'ready' | 'none'; botAccess?: Record<string, 'ready' | 'none'>; defaultModel?: string | null; plan?: string | null; usage?: PlanUsage; canFast: boolean; models: PickerModel[]; favourites: string[]; plans?: OtherPlan[]; stale?: boolean; catalogComplete?: boolean; error?: string }>('GET', '/models', undefined, signal), 5000);
      if (version !== loadVersion) return;
      waitingForServer = false;
      if (r.error && get().status === 'ready' && get().models.length && keepsLoadedList()) {
        // A provider that briefly fails right after a reconnect keeps the last list and selection.
        set({ stale: true, catalogComplete: r.catalogComplete !== false });
        retryLoad(version);
      } else if (r.error) {
        // The provider answered with a reason: show it now instead of waiting. Retries continue, backing off.
        clearDeadline(); set({ status: 'error', error: MODELS_ERROR, errorDetail: r.error, stale: true, catalogComplete: r.catalogComplete !== false, plans: Array.isArray(r.plans) ? r.plans : get().plans });
        retryLoad(version, false, true);
      } else if (r.stale && !r.models.length) {
        set({ stale: true, catalogComplete: r.catalogComplete !== false });
        retryLoad(version, true);
      } else {
        clearDeadline();
        const plans = Array.isArray(r.plans) ? r.plans : [];
        // Other connected plans' models resolve per agent too (an agent can run on any connected plan).
        const byId = new Map([...plans.flatMap(p => p.models), ...r.models].map((m) => [m.id, m]));
        set({ status: 'ready', stale: !!r.stale, catalogComplete: r.catalogComplete !== false, provider: r.provider, billing: r.billing, access: r.access === 'none' ? 'none' : 'ready', botAccess: r.botAccess ?? {}, defaultModel: r.defaultModel ?? null, plan: r.plan ?? null, usage: r.usage ?? null, canFast: r.canFast, models: r.models, byId, favourites: r.favourites, plans, error: null, errorDetail: null });
        if (r.stale) retryLoad(version, true);
        else retryAttempt = 0;
      }
    } catch (error) {
      if (version !== loadVersion) return;
      waitingForServer = error instanceof ServerUnanswered || !useStore.getState().sseConnected;
      // A failed read is recoverable, including an auth-restore race or abort. A loaded list and
      // its selection stay on screen through a transient failure; an answered 4xx shows the error.
      // A first load keeps neutral loading copy while retrying, bounded by the deadline only while
      // the server is answering.
      const answered = error instanceof RequestFailed && error.status < 500;
      if (get().status === 'ready' && keepsLoadedList(error)) set({ stale: true });
      else if (get().status === 'ready') {
        clearDeadline(); set({ status: 'error', error: MODELS_ERROR, errorDetail: (error as Error).message, stale: true });
      } else {
        if (get().status !== 'error') set({ status: 'loading', stale: true, error: null });
        armDeadline();
      }
      retryLoad(version, false, answered);
    } finally {
      if (activeVersion === version) activeVersion = undefined;
    }
  },
  async retry() {
    clearDeadline(); retryAttempt = 0;
    if (get().status !== 'ready') set({ status: 'loading', error: null, errorDetail: null });
    await get().load(true);
  },
  async setFavourites(ids) {
    const version = loadVersion;
    const prev = get().favourites;
    set({ favourites: ids });
    try { await req('PUT', '/models/favourites', { ids }); } catch { if (version === loadVersion) set({ favourites: prev }); }
  },
}));

// A sign-out/reauthentication within the same page must not retain another account’s plan data.
useStore.subscribe((state, previous) => {
  if (state.user?.id === previous.user?.id) return;
  loadVersion++;
  clearTimeout(retryTimer); retryTimer = undefined; retryAttempt = 0; activeVersion = undefined; clearDeadline(); endReconnectGrace(); waitingForServer = false;
  useModels.setState({ ...EMPTY, byId: new Map() });
});

// Reconnection can complete login or restore a provider while this tab was away.
const resumeModels = () => {
  if (activeVersion === undefined && useStore.getState().user?.id) void useModels.getState().load(true);
};
if (typeof window !== 'undefined') window.addEventListener('focus', resumeModels);
useStore.subscribe((state, previous) => {
  if (state.sseConnected && !previous.sseConnected) {
    endReconnectGrace();
    reconnectGrace = setTimeout(endReconnectGrace, RECONNECT_GRACE_MS);
    retryAttempt = 0; resumeModels();
  }
});

const ORDER = EFFORT_ORDER;
/** Real levels only, strongest first. A saved ultracode value is an alias, not an extra level. */
export function effortsFor(m: PickerModel | undefined): Effort[] {
  if (!m) return [];
  const accepted = supportedModelEfforts(m);
  const order: Effort[] = [...ORDER, 'ultracode'];
  return order.filter(e => accepted.includes(e)).reverse();
}

/** Closest supported level, with ties going lower, matching server effortFor. */
export function effectiveEffort(effort: Effort, m: PickerModel | undefined): Effort {
  const supported = effortsFor(m);
  if (!supported.length) return effort;
  // Ultracode (a Swarm prompt mode) runs on the model's max level, never on Codex's separate ultra level.
  if (effort === 'ultracode') return supported.includes('max') ? 'max' : supported.find(e => e !== 'ultra' && e !== 'none') ?? supported[0];
  if (supported.includes(effort)) return effort;
  const at = ORDER.indexOf(effort);
  return [...supported].sort((a, b) => {
    const ai = ORDER.indexOf(a as Exclude<Effort, 'ultracode'>), bi = ORDER.indexOf(b as Exclude<Effort, 'ultracode'>);
    return Math.abs(ai - at) - Math.abs(bi - at) || ai - bi;
  })[0];
}

/** The provider's default, not the Bot's previously saved preference. */
export function defaultEffortFor(m: PickerModel | undefined): Effort | null {
  const levels = effortsFor(m);
  if (!m || !levels.length) return null;
  return modelDefaultEffort(m);
}

export function isTopEffort(effort: Effort | null, m: PickerModel | undefined): boolean {
  const top = effortsFor(m)[0];
  return !!effort && !!top && effectiveEffort(effort, m) === top;
}

/**
 * The name the model's own CLI or provider shows for a level. Stored values and CLI arguments stay the ids.
 * Claude Code's selector calls xhigh "Extra" (model_selector_config), so Claude Code plan models use it.
 * Codex and the API providers (including Claude over an API key) use their ids, capitalised:
 * Low, Medium, High, Xhigh, Max, and Codex's Ultra (docs/qa/R3-EFFORT-PICKER.md).
 */
export function levelName(level: string, m: Pick<PickerModel, 'author' | 'billing'> | undefined): string {
  if (level === 'xhigh' && m?.author === 'anthropic' && m.billing === 'plan') return 'Extra';
  return level.charAt(0).toUpperCase() + level.slice(1);
}

export function effortLabel(effort: Effort, m: PickerModel | undefined): string {
  const value = effectiveEffort(effort, m);
  if (value === 'ultracode' && !m?.efforts?.includes('ultracode')) return 'Default';
  return levelName(value, m);
}

/** The CLI's own one line description of a level, when it reports one. Nothing is invented. */
export function effortNote(effort: Effort, m: PickerModel | undefined): string | null {
  return m?.effortNotes?.[effort] ?? null;
}

/**
 * Exact versioned name for the picker rows and summary. Claude Code lists aliases by family ("Fable")
 * and reports the model behind each one (resolvedModel "claude-fable-5-2"), so the row reads "Fable 5.2".
 */
export function exactModelName(m: PickerModel): string {
  const name = fallbackShort(m.id, m.short);
  const resolved = m.resolvedModel?.replace(/^claude-/, '');
  if (!resolved || /\d/.test(name) || !resolved.toLowerCase().startsWith(name.toLowerCase())) return name;
  const exact = fallbackShort(resolved);
  return /\d/.test(exact) ? exact : name;
}

export function effortDescription(effort: Effort, m: PickerModel | undefined): string {
  if (m?.author === 'custom') return 'Compatible direct-provider effort';
  if (isTopEffort(effort, m)) return 'Highest effort for this model';
  const value = effectiveEffort(effort, m);
  return value === 'none' ? 'Reasoning disabled' : `${effortLabel(value, m)} reasoning effort`;
}

/** Resolve defaults like the server. An explicit model removed from the catalog stays unavailable. */
export function modelSelection(bot: Pick<Bot, 'model' | 'effort'>, catalog: Pick<ModelsState, 'provider' | 'billing' | 'defaultModel' | 'byId'> & { plans?: OtherPlan[]; catalogComplete?: boolean }) {
  const accountCli = catalog.provider === 'codex-cli' ? 'codex' : catalog.provider === 'claude-cli' ? 'claude' : null;
  // Like the server's agentCli: an agent saved on another connected plan runs on that plan.
  const otherPlan = accountCli ? catalog.plans?.find(p => bot.model?.startsWith(`${p.provider}/`)) : undefined;
  const cli = otherPlan?.provider ?? accountCli;
  const planDefault = otherPlan ? otherPlan.defaultModel : catalog.defaultModel;
  const implicitPlanDefault = !!cli && !bot.model?.startsWith(`${cli}/`);
  let id = bot.model;
  if (cli) {
    if (implicitPlanDefault || id === `${cli}/default`) id = planDefault;
  } else if (!id || /^(claude|codex)\//.test(id) || (catalog.provider === 'openrouter') !== id.includes('/')) {
    id = catalog.defaultModel;
  }
  let current = id ? catalog.byId.get(id) : undefined;
  // A saved plan model the CLI no longer reports runs on the plan default (the server does the same).
  const complete = (otherPlan ? otherPlan.catalogComplete : catalog.catalogComplete) !== false;
  const fellBack = complete && !!cli && !current && !!id && catalog.byId.size > 0 && !!planDefault && catalog.byId.has(planDefault);
  if (fellBack) current = catalog.byId.get(planDefault!);
  const supported = effortsFor(current);
  // An implicit CLI default runs with the CLI's default effort until the user picks one.
  const effort = !current || !supported.length ? null : implicitPlanDefault || fellBack
    ? implicitPlanDefault ? defaultEffortFor(current) : effectiveEffort(bot.effort, current)
    : effectiveEffort(bot.effort, current);
  // `planProvider` is the connected plan this agent really runs on (another plan's model runs on that plan).
  return { current, effort, fellBack, savedModel: fellBack ? bot.model : null, catalogComplete: complete, planProvider: cli, onAccountPlan: !otherPlan };
}

/** Readable labels for models missing from the catalog. */
export const fallbackShort = modelDisplayName;
