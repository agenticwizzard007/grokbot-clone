import { planLabel } from '../lib/planLabel';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Check, ChevronDown, ChevronLeft, ChevronRight, Eye, EyeOff, GripVertical, RotateCw, Search, X, Zap } from 'lucide-react';
import type { Bot } from '@shared/types';
import { configApi } from '../lib/configApi';
import { effortLabel, isTopEffort, effectiveEffort, effortsFor, fallbackShort, modelSelection, useModels, MODELS_ERROR, type PickerModel } from '../lib/models';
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
  const label = loading ? lastModelLabel(accountId, bot) : models.status === 'error' || models.error ? 'Models unavailable' : !known ? CHOOSE_MODEL : current ? fallbackShort(current.id, current.short) : (planMode ? 'CLI default' : bot.model ? fallbackShort(bot.model) : CHOOSE_MODEL);
  const rememberedLabel = composerModelLabel(label, models.provider, planMode);
  useEffect(() => { if (known) rememberModelLabel(accountId, bot, rememberedLabel); }, [accountId, bot.id, bot.model, known, rememberedLabel]);
  const currentPlan = planLabel(models.provider, models.plan);
  const billingDescription = planMode ? `Uses your ${currentPlan}` : 'Uses API billing';
  const efforts = effortsFor(current);
  const ultra = isTopEffort(effort, current);
  const markProvider = providerBrand(current?.author) ?? current?.id ?? (known && planMode ? models.provider : loading ? providerBrand(label) ?? bot.model : bot.model);
  const hasMark = !!(providerBrand(markProvider) ?? providerBrand(known ? models.provider : null));
  const fullEffort = efforts.length ? effort ? effortLabel(effort, current) : 'Default' : '';
  const fastOn = bot.fast && supportsFast(current, models.canFast);
  const fellBack = known && selection.fellBack ? ` ${fallbackShort(selection.savedModel ?? '')} is not offered by this plan, so the plan default runs.` : '';
  const shown = useComposerLabel(trigger, composerLabelSteps(label, known ? models.provider : null, planMode, models.plan, fullEffort, hasMark));

  return (
    <span className="model-pill-anchor">
      <button ref={trigger} type="button" onPointerDown={() => { openedByPointer.current = true; }} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') openedByPointer.current = false; e.currentTarget.removeAttribute('data-pointer-focus'); }} onBlur={e => e.currentTarget.removeAttribute('data-pointer-focus')} className={`model-pill${ultra ? ' is-ultracode' : ''}${shown.compact ? ' is-compact' : ''}`} onClick={() => { if (open) close(); else { if (!loading) void models.load(true); setOpen(true); } }} aria-haspopup="dialog" aria-expanded={open} aria-busy={loading}
        title={`${rememberedLabel}${known ? `. ${billingDescription}` : ''}${fullEffort ? `. ${fullEffort} effort` : ''}${fastOn ? '. Fast' : ''}.${fellBack}`}
        aria-label={`${shown.name}${known && shown.billing ? ` ${shown.billing}` : ''}${fullEffort ? ` ${shown.effort}` : ''}${fastOn ? ' Fast' : ''}. Model: ${label}${known ? `, ${billingDescription}` : ''}${efforts.length ? `, ${effort ? effortLabel(effort, current) : 'Default'} effort` : ''}${fastOn ? ', fast' : ''}.${fellBack} Change`}>
        <span className="model-pill__provider" aria-hidden>
          <ProviderMark provider={markProvider} fallbackProvider={known ? models.provider : undefined} reserve />
        </span>
        <span className="model-pill__name">{shown.name}</span>{' '}
        {known && shown.billing && <span className="model-billing" title={billingDescription}>{shown.billing}</span>}{' '}
        {fullEffort && <span className="model-pill__effort">{shown.effort}</span>}{' '}
        {fastOn && <span className="model-pill__fast" title="Fast"><Zap size={12} aria-hidden /></span>}
        <ChevronDown size={14} strokeWidth={1.75} aria-hidden className="model-pill__chev" />
      </button>
      {open && <ModelMenu bot={bot} current={current} onClose={close} sheet={sheet} />}
    </span>
  );
});

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
/** Shortcut hint for the nth visible model row while the picker is open. */
export const shortcutHint = (n: number) => isMac ? `⌥${n}` : `Alt+${n}`;
const PLAN_NAMES = { codex: 'Codex CLI', claude: 'Claude Code' } as const;
const supportsFast = (m: PickerModel | undefined, canFast: boolean) => !!m && (m.billing === 'plan' ? !!m.fast : canFast);

function ModelMenu({ bot, current, onClose, sheet }: { bot: Bot; current: PickerModel | undefined; onClose: (afterClose?: () => void) => void; sheet: boolean }) {
  const catalog = useModels();
  const { models, byId, favourites, canFast, status, setFavourites, provider, billing, plans } = catalog;
  // Use the existing account snapshot without starting a provider status probe.
  const plansLabel = planMenuLabel(useSyncExternalStore(subscribeCliStatus, getCachedCliStatus, getCachedCliStatus));
  const [q, setQ] = useState('');
  const [view, setView] = useState<'main' | 'effort' | 'usage' | 'connections'>('main');
  const [editing, setEditing] = useState(false);
  const [drag, setDrag] = useState<string | null>(null);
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
  // The ordered, visible list (Edit reorders and hides). Hidden models stay reachable by search.
  const shown = useMemo(() => {
    const list = favs.length ? [...favs] : models.slice(0, 12);
    if (current && models.some(m => m.id === current.id) && !list.some(m => m.id === current.id)) list.push(current);
    return list;
  }, [models, favourites, current]);
  const hidden = models.filter(m => !shown.some(v => v.id === m.id));
  const visibleModels = useMemo(() => {
    const query = q.trim().toLowerCase();
    if (!query) return shown;
    const pool = [...models, ...plans.flatMap(p => p.models)];
    return pool.filter(m => `${fallbackShort(m.id, m.short)} ${m.name} ${m.id}`.toLowerCase().includes(query)).slice(0, 40);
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
  // Pointer reorder works for mouse, pen and touch on the drag handle.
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
      // Alt (Option) + 1 to 9 picks the nth visible model, shown as a hint on each row.
      const digit = /^Digit([1-9])$/.exec(e.code);
      if (digit && e.altKey && !e.ctrlKey && !e.metaKey && view === 'main') {
        const m = visibleModels[Number(digit[1]) - 1];
        if (m) { e.preventDefault(); e.stopPropagation(); choose(m); }
        return;
      }
      if (e.key !== 'Tab') return;
      const items = [...(ref.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), a[href]') ?? [])].filter(el => el.getClientRects().length > 0);
      const first = items[0], last = items.at(-1);
      if (!first || !last) { e.preventDefault(); return; }
      const inside = items.includes(document.activeElement as HTMLElement);
      if (e.shiftKey && (!inside || document.activeElement === first)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (!inside || document.activeElement === last)) { e.preventDefault(); first.focus(); }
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
    const rowEffort = selected ? effort : effortsFor(m).length ? effectiveEffort(bot.effort, m) : null;
    const name = fallbackShort(m.id, m.short);
    const effortText = rowEffort ? effortLabel(rowEffort, m) : '';
    const hint = !sheet && !options.hiddenRow && index < 9 ? shortcutHint(index + 1) : null;
    return <li key={m.id} className={`mm-row${selected ? ' is-selected' : ''}${drag === m.id ? ' is-dragging' : ''}`} {...(options.order ? { 'data-mm-order': m.id } : {})}>
      {!options.order && <span className="mm-row__spacer" aria-hidden />}
      {options.order && <span className="mm-row__grip" role="button" tabIndex={-1} aria-label={`Reorder ${name}`} title="Drag to reorder"
        onPointerDown={startDrag(m.id)} onPointerMove={dragMove} onPointerUp={() => setDrag(null)} onPointerCancel={() => setDrag(null)}><GripVertical size={16} aria-hidden /></span>}
      <button type="button" className="mm-row__main" onClick={() => choose(m)} onKeyDown={options.order ? rowKeys(m.id, index) : undefined} aria-current={selected || undefined}
        aria-label={`${name}${effortText ? ` ${effortText}` : ''}${selected ? ', selected' : ''}`} aria-keyshortcuts={hint ? `Alt+${index + 1}` : undefined}>
        <span className="mm-row__mark"><ProviderMark provider={providerBrand(m.author) ?? m.id} fallbackProvider={provider} /></span>
        <span className="mm-row__text">
          <span className="mm-row__title"><span className="mm-row__name"><LabelWords>{name}</LabelWords></span>{effortText && <span className="mm-row__effort">{effortText}</span>}</span>
          {m.billing !== 'plan' && !m.vision && <small className="mm-row__resolved">Text only</small>}
        </span>
        {hint && <kbd className="mm-row__key" aria-hidden>{hint}</kbd>}
        {selected && <Check size={16} className="mm-row__check" aria-hidden />}
      </button>
      {editing && !options.hiddenRow && options.order && <button type="button" className="mm-row__act" onClick={() => hide(m.id)} aria-label={`Hide ${name}`} title="Hide"><EyeOff size={16} aria-hidden /></button>}
      {editing && options.hiddenRow && <button type="button" className="mm-row__act" onClick={() => unhide(m.id)} aria-label={`Show ${name}`} title="Show"><Eye size={16} aria-hidden /></button>}
    </li>;
  };
  const activePlan = billing === 'plan' && (provider === 'codex-cli' ? 'codex' : provider === 'claude-cli' ? 'claude' : null);
  const status_ = loading ? <div className="mm-state" role="status"><span className="mm-spinner" aria-hidden />Loading models</div>
    : failed ? <div className="mm-state mm-state--error" role="alert"><span className="mm-state__text"><strong>{MODELS_ERROR}</strong>{catalog.errorDetail && <small>{catalog.errorDetail}</small>}</span>
      <button type="button" className="btn btn--secondary mm-retry" onClick={() => void useModels.getState().retry()}><RotateCw size={16} aria-hidden />Retry</button></div> : null;
  const query = q.trim();
  const planHead = (planProvider: 'codex' | 'claude', _active: boolean) => <div className="mm-plan-head">
    <ProviderMark provider={planProvider} /><span className="mm-plan-head__name">{PLAN_NAMES[planProvider]}</span><span className="model-billing">Plan</span>
  </div>;

  return <>
    {sheet && <div className="mm-scrim" aria-hidden onClick={() => onClose()} />}
    <div ref={ref} className={`mm-wrap${sheet ? ' is-sheet' : ''}`}>
      <div className={`model-menu${sheet ? ' is-sheet' : ''}`} role="dialog" aria-modal="true" tabIndex={-1} aria-label={view === 'connections' ? plansLabel : view === 'usage' ? 'Connection details' : view === 'effort' ? 'Effort' : 'Model and effort'}>
        {sheet && <div className="mm-grabber" aria-hidden />}
        {(sheet || view !== 'main') && <div className="mm-sheet-head">
          {view !== 'main' ? <button type="button" className="mm-back" onClick={back}><ChevronLeft size={18} aria-hidden /><span>{view === 'effort' ? 'Effort' : 'Back to models'}</span></button> : <h2>Model and effort</h2>}
          <button type="button" className="mm-close" aria-label="Close model picker" onClick={() => onClose()}><X size={18} aria-hidden /></button>
        </div>}
        {view === 'usage' ? <ModelUsageDetails onClose={onClose} /> : view === 'connections' ? <div className="usage-mode__panel"><PlanConnections onClose={onClose} /></div>
        : view === 'effort' && current ? <ul className="mm-list mm-effort-list" role="radiogroup" aria-label={`Effort for ${fallbackShort(current.id, current.short)}`}>
          {efforts.map(level => <li key={level}><button type="button" role="radio" aria-checked={level === effort}
            className={`mm-row__main mm-effort-option${level === effort ? ' is-selected' : ''}${isTopEffort(level, current) ? ' is-ultracode' : ''}`}
            onClick={() => { void patchBot(bot, { model: current.id, effort: level }); back(); }}>
            <span className="mm-effort-option__label">{effortLabel(level, current)}</span>
            {level === effort && <Check size={16} className="mm-row__check" aria-hidden />}
          </button></li>)}
        </ul> : <>
          <label className="mm-search"><Search size={16} aria-hidden /><input ref={search} type="search" placeholder="Search models" value={q} onChange={e => setQ(e.target.value)} aria-label="Search models" />
            {!sheet && <button type="button" className="mm-close" aria-label="Close model picker" onClick={() => onClose()}><X size={16} aria-hidden /></button>}
          </label>
          {/* The list scrolls on its own and ends above the pinned Effort, Fast and footer block. */}
          <div className="mm-body">{query ? <section className="mm-group" aria-label="Search results">
            {status_}
            <ul className="mm-list">{visibleModels.map((m, i) => modelRow(m, i))}</ul>
            {!loading && !failed && !visibleModels.length && <div className="mm-empty">No models found</div>}
          </section> : <>
            <section className="mm-group" aria-label="Your plans">
              <div className="mm-group__head"><h3>Your plans</h3></div>
              {activePlan && planHead(activePlan, true)}
              {(billing === 'plan' || !billing) && status_}
              {activePlan && status === 'ready' && <ul className="mm-list" onPointerMove={dragMove} onPointerUp={() => setDrag(null)}>{shown.map((m, i) => modelRow(m, i, { order: true }))}</ul>}
              {activePlan && status === 'ready' && editing && hidden.length > 0 && <><div className="mm-subhead">Hidden</div><ul className="mm-list">{hidden.map((m, i) => modelRow(m, i, { hiddenRow: true }))}</ul></>}
              {plans.map(plan => <div key={plan.provider} className="mm-plan">
                {planHead(plan.provider, false)}
                {plan.models.length ? <ul className="mm-list">{plan.models.slice(0, 12).map((m, i) => modelRow(m, shown.length + i, { hiddenRow: true }))}</ul>
                  : <button type="button" className="mm-item" onClick={() => setView('connections')}><span>Use {PLAN_NAMES[plan.provider]}</span><ChevronRight size={16} aria-hidden /></button>}
              </div>)}
              <button ref={connectionsTrigger} type="button" className="mm-item" onClick={() => setView('connections')}><span>{plansLabel}</span><ChevronRight size={16} aria-hidden /></button>
            </section>
            <section className="mm-group" aria-label="API billing">
              <div className="mm-group__head"><h3>API billing</h3></div>
              {billing === 'api' && status_}
              {billing === 'api' && status === 'ready' && <ul className="mm-list" onPointerMove={dragMove} onPointerUp={() => setDrag(null)}>{shown.map((m, i) => modelRow(m, i, { order: true }))}</ul>}
              {billing === 'api' && status === 'ready' && editing && hidden.length > 0 && <><div className="mm-subhead">Hidden</div><ul className="mm-list">{hidden.map((m, i) => modelRow(m, i, { hiddenRow: true }))}</ul></>}
              <button type="button" className="mm-item" onClick={() => onClose(() => useConfigUI.getState().openAppSettings('keys'))}><span>Manage API keys</span><ChevronRight size={16} aria-hidden /></button>
            </section>
          </>}</div>
          <div className="mm-bottom">
          {!query && selection.fellBack && current && <p className="mm-notice" role="status">{fallbackShort(selection.savedModel ?? '')} is not offered by this plan. Using {fallbackShort(current.id, current.short)}.</p>}
          {!query && current && efforts.length > 0 && <button ref={effortTrigger} type="button" className="mm-item mm-item--effort" onClick={() => setView('effort')} aria-haspopup="true">
            <span>Effort</span><span className={`mm-item__value${isTopEffort(effort, current) ? ' is-ultracode' : ''}`}>{effort ? effortLabel(effort, current) : 'Default'}<ChevronRight size={16} aria-hidden /></span>
          </button>}
          {!query && supportsFast(current, canFast) && <div className="mm-item mm-item--fast"><span className="mm-item__label"><Zap size={16} aria-hidden />Fast</span><button type="button" role="switch" aria-checked={bot.fast} aria-label="Fast" className={`toggle${bot.fast ? ' is-on' : ''}`} onClick={() => toggleFast(bot)}><span className="toggle__knob" /></button></div>}
          <div className="mm-foot">
            <button ref={usageTrigger} type="button" className="mm-foot__edit" onClick={() => setView('usage')}>Usage</button>
            <button type="button" className="mm-foot__edit" onClick={() => setEditing(!editing)} aria-pressed={editing} disabled={status !== 'ready'}>{editing ? 'Done' : 'Edit'}</button>
          </div>
          </div>
        </>}
      </div>
    </div>
  </>;
}
