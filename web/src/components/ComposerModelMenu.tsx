import { selectedPlanLabel } from '../lib/planLabel';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Check, ChevronDown, ChevronLeft, ChevronRight, Eye, EyeOff, GripVertical, RotateCw, Search, X, Zap } from 'lucide-react';
import type { Bot } from '@shared/types';
import { configApi } from '../lib/configApi';
import { effortLabel, effortNote, exactModelName, isTopEffort, effectiveEffort, effortsFor, fallbackShort, modelSelection, useModels, MODELS_ERROR, type PickerModel } from '../lib/models';
import { useStore } from '../store';
import { LabelWords, ProviderMark } from './ProviderMark';
import { providerBrand } from '../lib/providerBrand';
import { ModelUsageDetails } from './ModelUsageDetails';
import { PlanConnections } from './PlanConnections';
import { useConfigUI } from '../configStore';

import { toast } from '../lib/toast';
import { nextEffort } from '../lib/effortCycle';
import { lastModelLabel, rememberModelLabel } from '../lib/modelMemory';
import { useComposerLabel } from '../lib/useComposerLabel';
import { planMenuLabel } from '../lib/planConnections';
import { getCachedCliStatus, subscribeCliStatus } from '../lib/cliApi';
import { CHOOSE_MODEL, composerLabelSteps, composerModelLabel } from '../lib/composerModelLabel';


const isPhone = () => window.matchMedia('(max-width: 480px)').matches;
const subscribePhone = (changed: () => void) => {
  const media = window.matchMedia('(max-width: 480px)');
  media.addEventListener('change', changed);
  return () => media.removeEventListener('change', changed);
};

async function patchBot(bot: Bot, p: Partial<Pick<Bot, 'model' | 'effort' | 'fast'>>) {
  const st = useStore.getState();
  st.set({ bots: st.bots.map((b) => (b.id === bot.id ? { ...b, ...p } : b)) });
  try {
    const { bot: saved } = await configApi.updateBot(bot.id, p);
    const now = useStore.getState();
    now.set({ bots: now.bots.map((b) => (b.id === saved.id ? saved : b)) });
  } catch {
    const now = useStore.getState();
    now.set({ bots: now.bots.map((b) => (b.id === bot.id ? bot : b)) });
  }
}

/** Next effort in the cycle (weakest to strongest, then wraps), skipping "No thinking". Shows a toast. */
export function cycleEffort(bot: Bot, m: PickerModel | undefined) {
  const current = modelSelection(bot, useModels.getState()).effort ?? effectiveEffort(bot.effort, m);
  const next = nextEffort(effortsFor(m), current);
  if (!next) return;
  toast(`Effort: ${effortLabel(next, m)}`);
  void patchBot(bot, { effort: next, ...(m?.billing === 'plan' ? { model: m.id } : {}) });
}

export const toggleFast = (bot: Bot) => void patchBot(bot, { fast: !bot.fast });


export const ComposerModelMenu = memo(function ComposerModelMenu({ bot }: { bot: Bot }) {
  const [open, setOpen] = useState(false);
  const models = useModels();
  const sheet = useSyncExternalStore(subscribePhone, isPhone, () => false);
  const detailsOpen = useStore((s) => s.detailsOpen);
  const accountId = useStore(s => s.user?.id);
  const trigger = useRef<HTMLButtonElement>(null);
  const historyClose = useRef<((afterClose?: () => void) => void) | null>(null);
  // Focus returns to the chip on close. A picker opened by click or tap gets no visible ring
  // (no blue box after clicking); one opened from the keyboard keeps the neutral keyboard ring.
  const openedByPointer = useRef(true);
  const refocusTrigger = useCallback(() => {
    const el = trigger.current;
    if (!el) return;
    if (openedByPointer.current) el.setAttribute('data-pointer-focus', ''); else el.removeAttribute('data-pointer-focus');
    el.focus({ preventScroll: true, focusVisible: !openedByPointer.current } as FocusOptions);
  }, []);
  const close = useCallback((afterClose?: () => void) => {
    if (historyClose.current) { historyClose.current(afterClose); return; }
    setOpen(false); refocusTrigger(); afterClose?.();
  }, []);
  useEffect(() => {
    if (!open || !sheet) return;
    const url = location.href;
    const marker = `model-picker-${Date.now()}`;
    let after: (() => void) | undefined;
    let closing = false;
    history.pushState({ ...history.state, swarmModelPicker: marker }, '', url);
    const pop = () => {
      historyClose.current = null;
      setOpen(false); refocusTrigger();
      after?.();
    };
    historyClose.current = callback => {
      if (closing) return;
      closing = true; after = callback;
      if (history.state?.swarmModelPicker === marker && location.href === url) history.back();
      else pop();
    };
    window.addEventListener('popstate', pop);
    return () => {
      window.removeEventListener('popstate', pop); historyClose.current = null;
      if (history.state?.swarmModelPicker === marker && location.href === url) history.back();
    };
  }, [open, sheet]);
  useLayoutEffect(() => { setOpen(false); }, [accountId, bot.id]);
  // Let Details take focus, and allow the picker to reopen while it stays open.
  useLayoutEffect(() => { if (detailsOpen) setOpen(false); }, [detailsOpen]);
  useEffect(() => { void models.load(); }, [accountId, models.load]);

  const known = models.status === 'ready' && !models.error && !!models.provider && !!models.billing;
  const planMode = known && models.billing === 'plan';
  const selection = modelSelection(bot, models);
  const current = known ? selection.current : undefined;
  const effort = known ? selection.effort : null;
  const loading = models.status === 'loading' || models.status === 'idle';
  const pendingLabel = current ? fallbackShort(current.id, current.short) : /^(codex|claude)\//.test(bot.model ?? '') ? fallbackShort(bot.model!) : 'Loading models';
  const label = models.status === 'error' || models.error ? 'Models unavailable' : loading ? lastModelLabel(accountId, bot) : models.status === 'ready' && !selection.catalogComplete ? pendingLabel : !known ? CHOOSE_MODEL : current ? fallbackShort(current.id, current.short) : (planMode ? 'CLI default' : bot.model ? fallbackShort(bot.model) : CHOOSE_MODEL);
  const rememberedLabel = composerModelLabel(label, models.provider, planMode);
  useEffect(() => { if (known) rememberModelLabel(accountId, bot, rememberedLabel); }, [accountId, bot.id, bot.model, known, rememberedLabel]);
  // Name the plan this model really runs on: a Codex model saved on a Claude account uses the Codex plan.
  const currentPlan = selectedPlanLabel(selection, models.provider, models.plan);
  const billingDescription = planMode ? `Uses your ${currentPlan}` : 'Uses API billing';
  const efforts = effortsFor(current);
  const ultra = isTopEffort(effort, current);
  const markProvider = providerBrand(current?.author) ?? current?.id ?? (known && planMode ? models.provider : loading ? providerBrand(label) ?? bot.model : bot.model);
  const hasMark = !!(providerBrand(markProvider) ?? providerBrand(known ? models.provider : null));
  const fullEffort = efforts.length ? effort ? effortLabel(effort, current) : 'Default' : '';
  const fastOn = bot.fast && supportsFast(current, models.canFast);
  const fellBack = known && selection.fellBack ? ` ${fallbackShort(selection.savedModel ?? '')} is not on this plan, so the plan default runs.` : '';
  const shown = useComposerLabel(trigger, composerLabelSteps(label, known ? models.provider : null, planMode, models.plan, fullEffort, hasMark));

  return (
    <span className="model-pill-anchor">
      <button ref={trigger} type="button" onPointerDown={() => { openedByPointer.current = true; }} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') openedByPointer.current = false; e.currentTarget.removeAttribute('data-pointer-focus'); }} onBlur={e => e.currentTarget.removeAttribute('data-pointer-focus')} className={`model-pill${ultra ? ' is-ultracode' : ''}${shown.compact ? ' is-compact' : ''}`} onClick={() => { if (open) close(); else { if (!loading) void models.load(true); setOpen(true); } }} aria-haspopup="dialog" aria-expanded={open} aria-busy={loading}
        title={`${rememberedLabel}${known ? `. ${billingDescription}` : ''}${fullEffort ? `. ${fullEffort} effort` : ''}${fastOn ? '. Fast' : ''}.${fellBack}`}
        aria-label={`${shown.name}${fullEffort ? ` ${shown.effort}` : ''}${fastOn ? ' Fast' : ''}. Model: ${label}${known ? `, ${billingDescription}` : ''}${efforts.length ? `, ${effort ? effortLabel(effort, current) : 'Default'} effort` : ''}${fastOn ? ', fast' : ''}.${fellBack} Change`}>
        <span className="model-pill__provider" aria-hidden>
          <ProviderMark provider={markProvider} fallbackProvider={known ? models.provider : undefined} reserve />
        </span>
        {/* MP2: the chip is the model name and its effort label. Billing stays in the title and accessible name. */}
        <span className="model-pill__name">{shown.name}</span>{' '}
        {fullEffort && <span className="model-pill__effort">{shown.effort}</span>}{' '}
        {fastOn && <span className="model-pill__fast" title="Fast"><Zap size={12} aria-hidden /></span>}
        <ChevronDown size={14} strokeWidth={1.75} aria-hidden className="model-pill__chev" />
      </button>
      {open && <ModelMenu bot={bot} current={current} label={rememberedLabel} onClose={close} sheet={sheet} />}
    </span>
  );
});

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
/** Shortcut for the nth model of the agent's provider while the picker is open (not drawn on rows; see aria-keyshortcuts). */
export const shortcutHint = (n: number) => isMac ? `⌥${n}` : `Alt+${n}`;
const PLAN_NAMES = { codex: 'Codex CLI', claude: 'Claude Code' } as const;
const supportsFast = (m: PickerModel | undefined, canFast: boolean) => !!m && (m.billing === 'plan' ? !!m.fast : canFast);

type GroupKey = 'codex' | 'claude' | 'api';
/** The provider group a model belongs to: a plan CLI, or API billing. */
const groupOf = (m: PickerModel | undefined): GroupKey | null => !m ? null : m.id.startsWith('claude/') ? 'claude' : m.id.startsWith('codex/') ? 'codex' : 'api';
interface Group { key: GroupKey; name: string; mark: string; models: PickerModel[]; editable: boolean; connect: boolean }

/**
 * MP2 picker (docs/design/model-picker-v2/DESIGN.md): the current model on top with its Effort and Fast
 * controls, search, providers as collapsible groups (only the current model's provider open), and one
 * footer row. Model rows carry no effort pill, drag handle or shortcut hint; Edit shows reorder and hide.
 */
function ModelMenu({ bot, current, label, onClose, sheet }: { bot: Bot; current: PickerModel | undefined; label: string; onClose: (afterClose?: () => void) => void; sheet: boolean }) {
  const catalog = useModels();
  const { models, byId, favourites, canFast, status, setFavourites, provider, billing, plans } = catalog;
  // Use the existing account snapshot without starting a provider status probe.
  const plansLabel = planMenuLabel(useSyncExternalStore(subscribeCliStatus, getCachedCliStatus, getCachedCliStatus));
  const [q, setQ] = useState('');
  const [view, setView] = useState<'main' | 'effort' | 'usage' | 'connections'>('main');
  const [editing, setEditing] = useState(false);
  const [drag, setDrag] = useState<string | null>(null);
  const activeKey: GroupKey | null = billing === 'plan' ? (provider === 'codex-cli' ? 'codex' : provider === 'claude-cli' ? 'claude' : null) : billing === 'api' ? 'api' : null;
  const currentKey = groupOf(current) ?? activeKey;
  // Only the provider of the agent's current model starts open. Opening another keeps this one open.
  const [expanded, setExpanded] = useState<Set<GroupKey>>(() => new Set(currentKey ? [currentKey] : []));
  // Opened while loading: open the current provider once it is known, unless the user already chose.
  const toggled = useRef(false);
  useEffect(() => { if (currentKey && !toggled.current) setExpanded(prev => prev.has(currentKey) ? prev : new Set([...prev, currentKey])); }, [currentKey]);
  const ref = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const usageTrigger = useRef<HTMLButtonElement>(null);
  const connectionsTrigger = useRef<HTMLButtonElement>(null);
  const effortTrigger = useRef<HTMLButtonElement>(null);
  const loading = status === 'idle' || status === 'loading';
  const failed = status === 'error';
  const selection = modelSelection(bot, catalog);
  const back = () => {
    const previous = view;
    setView('main');
    requestAnimationFrame(() => (previous === 'connections' ? connectionsTrigger.current : previous === 'effort' ? effortTrigger.current : usageTrigger.current)?.focus());
  };
  useLayoutEffect(() => {
    const anchor = ref.current?.parentElement;
    const chat = anchor?.closest('.chat');
    const composer = anchor?.closest('.composer');
    const measure = () => {
      const anchorBox = anchor?.getBoundingClientRect();
      const composerTop = composer?.getBoundingClientRect().top ?? anchorBox?.top ?? innerHeight;
      const viewport = window.visualViewport;
      const viewportTop = viewport?.offsetTop ?? 0;
      const viewportBottom = viewportTop + (viewport?.height ?? innerHeight);
      const menuBottom = sheet ? viewportBottom : Math.min(composerTop - 10, viewportBottom - 12);
      ref.current?.style.setProperty('--mm-available-height', `${Math.max(0, menuBottom - viewportTop - 12)}px`);
      ref.current?.style.setProperty('--mm-bottom', `${innerHeight - menuBottom}px`);
      // Paper: the popover sits directly above the composer, right aligned to its edge.
      const width = ref.current?.querySelector<HTMLElement>('.model-menu')?.offsetWidth || 340;
      const edge = composer?.getBoundingClientRect().right ?? (anchorBox?.right ?? innerWidth) + 4;
      const right = Math.min(edge, Math.min(innerWidth, chat?.getBoundingClientRect().right ?? innerWidth) - 12);
      ref.current?.style.setProperty('--mm-left', `${Math.max(12, right - width)}px`);
    };
    const observer = new ResizeObserver(measure);
    if (chat) observer.observe(chat);
    if (anchor) observer.observe(anchor);
    if (composer) observer.observe(composer);
    measure(); window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    window.visualViewport?.addEventListener('resize', measure);
    window.visualViewport?.addEventListener('scroll', measure);
    return () => {
      observer.disconnect(); window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
      window.visualViewport?.removeEventListener('resize', measure);
      window.visualViewport?.removeEventListener('scroll', measure);
    };
  }, [sheet]);

  const favs = favourites.map(id => byId.get(id)).filter(Boolean) as PickerModel[];
  // The account provider's ordered, visible list (Edit reorders and hides). Hidden models stay reachable by search.
  const shown = useMemo(() => {
    const list = favs.length ? [...favs] : models.slice(0, 12);
    if (current && models.some(m => m.id === current.id) && !list.some(m => m.id === current.id)) list.push(current);
    return list;
  }, [models, favourites, current]);
  const hidden = models.filter(m => !shown.some(v => v.id === m.id));
  const visibleModels = useMemo(() => {
    const query = q.trim().toLowerCase();
    if (!query) return shown;
    const pool = [...models, ...plans.flatMap(p => p.models)].filter((m, i, all) => all.findIndex(x => x.id === m.id) === i);
    return pool.filter(m => `${exactModelName(m)} ${fallbackShort(m.id, m.short)} ${m.name} ${m.id}`.toLowerCase().includes(query)).slice(0, 40);
  }, [q, models, plans, shown]);
  const effort = selection.effort;
  const efforts = [...effortsFor(current)].reverse();
  // Per agent: picking a model, including one from another connected plan, saves it on this agent only.
  const choose = (m: PickerModel) => {
    void patchBot(bot, { model: m.id, effort: effectiveEffort(bot.effort, m), fast: bot.fast && supportsFast(m, canFast) });
    onClose();
  };
  const saveOrder = (ids: string[]) => void setFavourites(ids.slice(0, 12));
  const move = (id: string, to: number) => {
    const ids = shown.map(m => m.id);
    const from = ids.indexOf(id);
    if (from < 0 || to < 0 || to >= ids.length || from === to) return;
    ids.splice(from, 1); ids.splice(to, 0, id);
    saveOrder(ids);
  };
  const hide = (id: string) => saveOrder(shown.map(m => m.id).filter(x => x !== id));
  const unhide = (id: string) => saveOrder([...shown.map(m => m.id), id]);
  // Pointer reorder (Edit only) works for mouse, pen and touch on the drag handle.
  const startDrag = (id: string) => (e: React.PointerEvent<HTMLElement>) => {
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    setDrag(id);
  };
  const dragMove = (e: React.PointerEvent<HTMLElement>) => {
    if (!drag) return;
    const rows = [...(ref.current?.querySelectorAll<HTMLElement>('[data-mm-order]') ?? [])];
    const target = rows.findIndex(row => { const box = row.getBoundingClientRect(); return e.clientY >= box.top && e.clientY < box.bottom; });
    if (target >= 0) move(drag, target);
  };
  useEffect(() => {
    const down = (e: PointerEvent) => { if (ref.current && !ref.current.contains(e.target as Node) && !(e.target as Element).closest?.('.model-pill')) onClose(); };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); return; }
      // Alt (Option) + 1 to 9 picks the nth model of the agent's provider. Not drawn on the rows.
      const digit = /^Digit([1-9])$/.exec(e.code);
      if (digit && e.altKey && !e.ctrlKey && !e.metaKey && view === 'main') {
        const m = visibleModels[Number(digit[1]) - 1];
        if (m) { e.preventDefault(); e.stopPropagation(); choose(m); }
        return;
      }
      const items = () => [...(ref.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), a[href]') ?? [])].filter(el => el.getClientRects().length > 0);
      // Arrow keys move through the controls, heads and rows; Home and End jump. Alt+Arrow is Edit's reorder.
      const inside = !!ref.current?.contains(document.activeElement);
      const inField = document.activeElement instanceof HTMLInputElement;
      if (inside && !e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || (!inField && (e.key === 'Home' || e.key === 'End')))) {
        const list = items();
        if (!list.length) return;
        const at = list.indexOf(document.activeElement as HTMLElement);
        const next = e.key === 'Home' ? 0 : e.key === 'End' ? list.length - 1 : e.key === 'ArrowDown' ? Math.min(list.length - 1, at + 1) : Math.max(0, at < 0 ? 0 : at - 1);
        e.preventDefault(); list[next]?.focus();
        return;
      }
      if (e.key !== 'Tab') return;
      const list = items();
      const first = list[0], last = list.at(-1);
      if (!first || !last) { e.preventDefault(); return; }
      const within = list.includes(document.activeElement as HTMLElement);
      if (e.shiftKey && (!within || document.activeElement === first)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (!within || document.activeElement === last)) { e.preventDefault(); first.focus(); }
    };
    const t = setTimeout(() => document.addEventListener('pointerdown', down));
    document.addEventListener('keydown', key, true);
    return () => { clearTimeout(t); document.removeEventListener('pointerdown', down); document.removeEventListener('keydown', key, true); };
  }, [onClose, view, visibleModels]);
  useEffect(() => { (sheet ? ref.current?.querySelector<HTMLElement>('[role=dialog]') : search.current)?.focus({ preventScroll: true }); }, [sheet]);
  useLayoutEffect(() => { if (view !== 'main') ref.current?.querySelector<HTMLElement>('.mm-back')?.focus({ preventScroll: true }); }, [view]);

  const rowKeys = (id: string, i: number) => (e: ReactKeyboardEvent) => {
    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) { e.preventDefault(); move(id, i + (e.key === 'ArrowUp' ? -1 : 1)); }
  };
  const modelRow = (m: PickerModel, index: number, options: { order?: boolean; hiddenRow?: boolean } = {}) => {
    const selected = m.id === current?.id;
    const name = exactModelName(m);
    const reorder = editing && options.order;
    const shortcut = !options.hiddenRow && options.order && index < 9 ? `Alt+${index + 1}` : undefined;
    return <li key={m.id} className={`mm-row${selected ? ' is-selected' : ''}${drag === m.id ? ' is-dragging' : ''}`} {...(options.order ? { 'data-mm-order': m.id } : {})}>
      {reorder && <span className="mm-row__grip" role="button" tabIndex={-1} aria-label={`Reorder ${name}`} title="Drag to reorder"
        onPointerDown={startDrag(m.id)} onPointerMove={dragMove} onPointerUp={() => setDrag(null)} onPointerCancel={() => setDrag(null)}><GripVertical size={16} aria-hidden /></span>}
      <button type="button" className="mm-row__main" onClick={() => choose(m)} onKeyDown={reorder ? rowKeys(m.id, index) : undefined} aria-current={selected || undefined}
        aria-label={`${name}${selected ? ', selected' : ''}`} aria-keyshortcuts={shortcut}>
        <span className="mm-row__mark"><ProviderMark provider={providerBrand(m.author) ?? m.id} fallbackProvider={provider} /></span>
        <span className="mm-row__text">
          <span className="mm-row__name"><LabelWords>{name}</LabelWords></span>
          {m.billing !== 'plan' && !m.vision && <small className="mm-row__resolved">Text only</small>}
        </span>
        {selected && <Check size={16} className="mm-row__check" aria-hidden />}
      </button>
      {editing && !options.hiddenRow && options.order && <button type="button" className="mm-row__act" onClick={() => hide(m.id)} aria-label={`Hide ${name}`} title="Hide"><EyeOff size={16} aria-hidden /></button>}
      {editing && options.hiddenRow && <button type="button" className="mm-row__act" onClick={() => unhide(m.id)} aria-label={`Show ${name}`} title="Show"><Eye size={16} aria-hidden /></button>}
    </li>;
  };
  const status_ = loading ? <div className="mm-state" role="status"><span className="mm-spinner" aria-hidden />Loading models</div>
    : failed ? <div className="mm-state mm-state--error" role="alert"><span className="mm-state__text"><strong>{MODELS_ERROR}</strong>{catalog.errorDetail && <small>{catalog.errorDetail}</small>}</span>
      <button type="button" className="btn btn--secondary mm-retry" onClick={() => void useModels.getState().retry()}><RotateCw size={16} aria-hidden />Retry</button></div> : null;
  const query = q.trim();

  // Provider groups: the account's provider (its ordered list, editable), then every other connected plan.
  const groups: Group[] = [];
  if (activeKey) groups.push({ key: activeKey, name: activeKey === 'api' ? 'API billing' : PLAN_NAMES[activeKey], mark: activeKey === 'api' ? provider ?? 'openrouter' : activeKey,
    models: status === 'ready' ? shown : [], editable: true, connect: false });
  for (const plan of plans) if (plan.provider !== activeKey) groups.push({ key: plan.provider, name: PLAN_NAMES[plan.provider], mark: plan.provider, models: plan.models, editable: false, connect: !plan.models.length });
  // The current model's provider comes first, directly under the summary.
  groups.sort((a, b) => Number(b.key === currentKey) - Number(a.key === currentKey));
  const isOpen = (g: Group) => expanded.has(g.key) || (editing && g.editable);
  const toggleGroup = (key: GroupKey) => { toggled.current = true; setExpanded(prev => { const next = new Set(prev); if (next.has(key)) next.delete(key); else next.add(key); return next; }); };
  const group = (g: Group) => {
    if (g.connect) return <div key={g.key} className="mm-group" data-mm-group={g.key}>
      <button type="button" className="mm-group-head" onClick={() => setView('connections')}>
        <span className="mm-row__mark"><ProviderMark provider={g.mark} /></span><span className="mm-group-head__name">Use {g.name}</span><ChevronRight size={16} aria-hidden className="mm-group-head__chev" />
      </button>
    </div>;
    const open = isOpen(g);
    const id = `mm-group-${g.key}`;
    return <div key={g.key} className={`mm-group${open ? ' is-open' : ''}`} data-mm-group={g.key}>
      <button type="button" className="mm-group-head" aria-expanded={open} aria-controls={id} onClick={() => toggleGroup(g.key)} disabled={editing && g.editable}>
        <span className="mm-row__mark"><ProviderMark provider={g.mark} /></span>
        <span className="mm-group-head__name">{g.name}</span>
        {!open && g.models.length > 0 && <span className="mm-group-head__count" aria-label={`${g.models.length} models`}>{g.models.length}</span>}
        <ChevronDown size={16} aria-hidden className="mm-group-head__chev" />
      </button>
      {open && <div id={id} role="group" aria-label={g.name}>
        {g.editable && status_}
        {g.models.length > 0 && <ul className="mm-list" onPointerMove={g.editable ? dragMove : undefined} onPointerUp={g.editable ? () => setDrag(null) : undefined}>
          {g.models.map((m, i) => modelRow(m, i, g.editable ? { order: true } : { hiddenRow: true }))}
        </ul>}
        {g.editable && editing && hidden.length > 0 && <><div className="mm-subhead">Hidden</div><ul className="mm-list">{hidden.map((m, i) => modelRow(m, i, { hiddenRow: true }))}</ul></>}
      </div>}
    </div>;
  };

  // The current model summary: exact name, its plan, then one row with Effort and (when offered) Fast.
  const fastOffered = supportsFast(current, canFast);
  const caption = current ? current.billing === 'plan' ? PLAN_NAMES[groupOf(current) === 'claude' ? 'claude' : 'codex'] : 'API' : '';
  // Without a loaded catalog (loading or error), the summary keeps the agent's remembered model name.
  const remembered = current ? '' : lastModelLabel(useStore.getState().user?.id, bot);
  const pendingName = remembered && remembered !== 'Loading model' ? remembered : loading ? label : CHOOSE_MODEL;
  const summary = <div className="mm-summary">
    <div className="mm-summary__model">
      <span className="mm-row__mark"><ProviderMark provider={current ? providerBrand(current.author) ?? current.id : providerBrand(pendingName) ?? bot.model} fallbackProvider={provider} /></span>
      <span className="mm-summary__text">
        <span className="mm-summary__name">{current ? <LabelWords>{exactModelName(current)}</LabelWords> : pendingName}</span>
        {caption && <small className="mm-summary__plan">{caption}</small>}
      </span>
      <button type="button" className="mm-close" aria-label="Close model picker" onClick={() => onClose()}><X size={18} aria-hidden /></button>
    </div>
    {current && (efforts.length > 0 || fastOffered) && <div className="mm-summary__controls">
      {efforts.length > 0 ? <button ref={effortTrigger} type="button" className="mm-ctl mm-ctl--effort mm-item--effort" onClick={() => setView('effort')} aria-haspopup="true">
        <span className="mm-ctl__label">Effort</span>
        <span className={`mm-item__value${isTopEffort(effort, current) ? ' is-ultracode' : ''}`}>{effort ? effortLabel(effort, current) : 'Default'}<ChevronRight size={16} aria-hidden /></span>
      </button> : <span className="mm-ctl mm-ctl--spacer" aria-hidden />}
      {fastOffered && <span className="mm-ctl mm-ctl--fast mm-item--fast"><Zap size={16} aria-hidden /><span>Fast</span>
        <button type="button" role="switch" aria-checked={bot.fast} aria-label="Fast" className={`toggle${bot.fast ? ' is-on' : ''}`} onClick={() => toggleFast(bot)}><span className="toggle__knob" /></button></span>}
    </div>}
  </div>;

  return <>
    {sheet && <div className="mm-scrim" aria-hidden onClick={() => onClose()} />}
    <div ref={ref} className={`mm-wrap${sheet ? ' is-sheet' : ''}`}>
      <div className={`model-menu mm-v2${sheet ? ' is-sheet' : ''}`} role="dialog" aria-modal="true" tabIndex={-1} aria-label={view === 'connections' ? plansLabel : view === 'usage' ? 'Connection details' : view === 'effort' ? 'Effort' : 'Model and effort'}>
        {sheet && <div className="mm-grabber" aria-hidden />}
        {view !== 'main' && <div className="mm-sheet-head">
          <button type="button" className="mm-back" onClick={back}><ChevronLeft size={18} aria-hidden /><span>{view === 'effort' ? 'Effort' : 'Back to models'}</span></button>
          <button type="button" className="mm-close" aria-label="Close model picker" onClick={() => onClose()}><X size={18} aria-hidden /></button>
        </div>}
        {view === 'usage' ? <ModelUsageDetails onClose={onClose} /> : view === 'connections' ? <div className="usage-mode__panel"><PlanConnections onClose={onClose} /></div>
        : view === 'effort' && current ? <>
          <div className="mm-view-sub"><span className="mm-row__mark"><ProviderMark provider={providerBrand(current.author) ?? current.id} fallbackProvider={provider} /></span><span className="mm-view-sub__name"><LabelWords>{exactModelName(current)}</LabelWords></span></div>
          <ul className="mm-list mm-effort-list" role="radiogroup" aria-label={`Effort for ${exactModelName(current)}`}>
            {efforts.map(level => {
              const note = effortNote(level, current);
              return <li key={level}><button type="button" role="radio" aria-checked={level === effort} data-effort-level={level}
                className={`mm-row__main mm-effort-option${level === effort ? ' is-selected' : ''}${isTopEffort(level, current) ? ' is-ultracode' : ''}`}
                onClick={() => { void patchBot(bot, { model: current.id, effort: level }); back(); }}>
                <span className="mm-effort-option__text"><span className="mm-effort-option__label">{effortLabel(level, current)}</span>{note && <small className="mm-effort-option__note">{note}</small>}</span>
                {level === effort && <Check size={16} className="mm-row__check" aria-hidden />}
              </button></li>;
            })}
          </ul>
        </> : <>
          {summary}
          {!query && selection.fellBack && current && <p className="mm-notice" role="status">{fallbackShort(selection.savedModel ?? '')} is not offered by this plan. Using {fallbackShort(current.id, current.short)}.</p>}
          <label className="mm-search"><Search size={16} aria-hidden /><input ref={search} type="search" placeholder="Search models" value={q} onChange={e => setQ(e.target.value)} aria-label="Search models" /></label>
          {/* Groups scroll on their own between the pinned summary and footer. */}
          <div className="mm-body">{query ? <section className="mm-results" aria-label="Search results">
            {status_}
            <ul className="mm-list">{visibleModels.map((m, i) => modelRow(m, i))}</ul>
            {!loading && !failed && !visibleModels.length && <div className="mm-empty">No models found</div>}
          </section> : <section className="mm-groups" aria-label="Models">
            {!activeKey && status_}
            {groups.map(group)}
          </section>}</div>
          <div className="mm-foot">
            <button ref={connectionsTrigger} type="button" className="mm-foot__link" onClick={() => setView('connections')}>{plansLabel}</button>
            <button type="button" className="mm-foot__link" aria-label="Manage API keys" title="Manage API keys" onClick={() => onClose(() => useConfigUI.getState().openAppSettings('keys'))}>API keys</button>
            <button ref={usageTrigger} type="button" className="mm-foot__link" onClick={() => setView('usage')}>Usage</button>
            <span className="mm-foot__spacer" />
            <button type="button" className="mm-foot__link mm-foot__edit" onClick={() => setEditing(!editing)} aria-pressed={editing} disabled={status !== 'ready'}>{editing ? 'Done' : 'Edit'}</button>
          </div>
        </>}
      </div>
    </div>
  </>;
}
