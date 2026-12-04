import { ChevronDown, MessageSquare, SlidersHorizontal, Users, X } from 'lucide-react';
import { create } from 'zustand';
import { memo, useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { AvatarColor, AvatarShape, Bot } from '@shared/types';
import { DEFAULT_AVATAR_SHAPE } from '@shared/avatar-shapes';
import { BirdPicker } from '../../avatar/BirdPicker';
import { api } from '../../lib/api';
import { COLOR_ORDER } from '../../lib/colors';
import { openConversation, useConfigUI } from '../../configStore';
import { queueImportedSetup, readSetupManifest, setupApi } from '../../lib/setupApi';
import { useStore } from '../../store';
import { Page, ButtonGroup } from '../layout';
import { BotModelField } from '../config/BotModelField';
import { BotsView } from '../BotsView';
import { Modal } from './Modal';
import { holdComposerFocus } from '../../lib/typingGuard';
import '../../styles/setup-paper.css';
import './create-bot.css';

const choiceLabel = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);
const maxFileSize = 2 * 1024 * 1024;
const NO_BOTS: Bot[] = [];
type ImportedSetup = { botId: string; name: string };
// A route change must not lose a completed import or offer a duplicate POST.
const emptyImport = { userId: undefined as string | undefined, pending: false, result: null as ImportedSetup | null, error: '', token: null as object | null };
const useImportProgress = create(() => emptyImport);
useStore.subscribe((state, previous) => {
  if (state.user?.id !== previous.user?.id) useImportProgress.setState(emptyImport);
});
const BOT_TYPES = [
  { value: 'personal', label: 'Personal assistant' },
  { value: 'teammate', label: 'Teammate' },
] as const;
const ROLES = ['Chief of Staff', 'Researcher', 'Writer', 'Designer', 'Finance', 'Custom'] as const;
const GOAL_EXAMPLES = [
  'Turn the meeting notes I share into a recap with decisions, owners, and due dates.',
  'Compare the vendors I shortlist in a table with pricing, trade-offs, and sources.',
  'Draft a weekly update from my project notes that highlights progress and blockers.',
];
// Matches the create API's description limit. The server uses it as the starting brief's purpose.
const GOAL_MAX_LENGTH = 300;
/** R2F-005: Wait for text fields to settle so late keystrokes are included. */
const INPUT_SETTLE_MS = 150;
// Same wording as the server's 413 responses, also used when a proxy answers 413 without a JSON body.
const TOO_LARGE_SETUP = 'This setup file is too large (max 2 MB).';
const TOO_LONG_MESSAGE = 'Message is too long (max 32,000 characters).';

export function CreateBotModal({ inline = false }: { inline?: boolean } = {}) {
  const userId = useStore(s => s.user?.id);
  return <CreateBotForm key={userId} userId={userId} inline={inline} />;
}

function CreateBotForm({ inline, userId }: { inline: boolean; userId: string | undefined }) {
  const setModal = useStore(s => s.setModal);
  const mobile = useStore(s => s.mobile);
  const progress = useImportProgress(state => state.userId === userId ? state : null);
  const [flow, setFlow] = useState<'create' | 'import'>(() => progress ? 'import' : 'create');
  // Only the import flow needs the roster (duplicate names); typing a new name must not re-render on Bot updates.
  const bots = useStore(s => flow === 'import' ? s.bots : NO_BOTS);
  const [name, setName] = useState('');
  const [goal, setGoal] = useState('');
  const [role, setRole] = useState<typeof ROLES[number] | null>(null);
  const [customRole, setCustomRole] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const goalId = useId();
  const colorId = useId();
  const [model, setModel] = useState<string | null>(null);
  const [shape, setShape] = useState<AvatarShape>(DEFAULT_AVATAR_SHAPE);
  const [color, setColor] = useState<AvatarColor>('blue');
  const [mode, setMode] = useState<Bot['mode']>('personal');
  const typeButtons = useRef<(HTMLButtonElement | null)[]>([]);
  const [selection, setSelection] = useState<{ file: string; manifest: unknown } | null>(null);
  const [importName, setImportName] = useState('');
  const [reading, setReading] = useState(false);
  const [writing, setBusy] = useState(false);
  const busy = writing || !!progress?.pending;
  const [error, setError] = useState('');
  const completedImport = progress?.result;
  const active = useRef(false);
  // MF-059: submit reads the live text and waits while an IME composition is open.
  const nameInput = useRef<HTMLInputElement>(null);
  const goalInput = useRef<HTMLTextAreaElement>(null);
  const customRoleInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const lastInputAt = useRef(0);
  // Resolves once typing has stopped for INPUT_SETTLE_MS, counting from the click at the earliest.
  const inputSettled = () => new Promise<void>(resolve => {
    const clickedAt = performance.now();
    const check = () => {
      const age = performance.now() - Math.max(lastInputAt.current, clickedAt);
      if (age >= INPUT_SETTLE_MS) resolve(); else setTimeout(check, Math.ceil(INPUT_SETTLE_MS - age));
    };
    check();
  });
  const [composing, setComposing] = useState(false);
  const composition = useRef(false);
  const submission = useRef<'idle' | 'pending' | 'imported'>('idle');
  useEffect(() => { if (progress) submission.current = progress.pending ? 'pending' : progress.result ? 'imported' : 'idle'; }, [progress]);
  const fileVersion = useRef(0);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; fileVersion.current += 1; };
  }, []);
  const close = useCallback(() => {
    if (submission.current === 'pending' || composition.current) return;
    useImportProgress.setState(emptyImport);
    setModal(null);
  }, [setModal]);
  useEffect(() => {
    if (!inline) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || composition.current || useConfigUI.getState().appSettings || document.querySelector('.modal-root')) return;
      event.preventDefault(); close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [close, inline]);
  const duplicate = flow === 'import' && !!selection && bots.some(bot =>
    bot.kind !== 'room' && bot.name.trim().toLowerCase() === importName.trim().toLowerCase());
  const switchFlow = (next: typeof flow) => {
    if (submission.current === 'pending') return;
    fileVersion.current += 1;
    setReading(false);
    setAdvancedOpen(false);
    setFlow(next);
    setError('');
    if (!progress?.pending) useImportProgress.setState(emptyImport);
  };

  const chooseFile = async (file?: File) => {
    const request = ++fileVersion.current;
    setSelection(null); setImportName(''); setError(''); useImportProgress.setState({ error: '' }); setReading(false);
    if (!file) return;
    if (file.size > maxFileSize) { setError(TOO_LARGE_SETUP); return; }
    setReading(true);
    try {
      const parsed = readSetupManifest(await file.text());
      if (request !== fileVersion.current) return;
      setSelection({ file: file.name, manifest: parsed.manifest }); setImportName(parsed.name);
    } catch (failure) {
      if (request === fileVersion.current) setError((failure as Error).message);
    } finally {
      if (request === fileVersion.current) setReading(false);
    }
  };

  const isCurrent = () => active.current && useStore.getState().user?.id === userId && useStore.getState().modal === 'create';
  const openImportedSetup = (botId: string) => {
    if (!isCurrent() || useConfigUI.getState().appSettings) return;
    useImportProgress.setState(emptyImport);
    openConversation(botId);
    useStore.getState().set({ detailsOpen: true });
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const readName = () => (nameInput.current?.value ?? name).trim();
    if (composition.current || !userId || !isCurrent() || useConfigUI.getState().appSettings || submission.current !== 'idle' || (flow === 'import' ? !selection || !importName.trim() || duplicate : !readName())) return;
    submission.current = 'pending';
    // Keep focus in the current field until keystrokes still being delivered after the click have landed.
    if (flow === 'create') await inputSettled();
    const typedName = readName();
    if (!isCurrent() || useConfigUI.getState().appSettings || composition.current || (flow === 'create' && !typedName)) {
      submission.current = 'idle';
      return;
    }
    setBusy(true); setError('');
    const importToken = flow === 'import' ? {} : null;
    if (importToken) useImportProgress.setState({ userId, pending: true, result: null, error: '', token: importToken });
    try {
      const input = {
        expectedUserId: userId,
        name: typedName,
        description: (goalInput.current?.value ?? goal).trim(),
        label: role === 'Custom' ? (customRoleInput.current?.value ?? customRole).trim() : role ?? '',
        avatarShape: shape,
        avatarColor: color,
        mode,
        model,
      };
      const { bot } = flow === 'import' && selection
        ? await setupApi.importManifest(selection.manifest, importName.trim(), userId)
        : await api.createBot(input);
      if (useStore.getState().user?.id !== userId || importToken && useImportProgress.getState().token !== importToken) return;
      if (!bot) throw new Error('No imported Bot was returned. Check your Bot list before retrying.');
      if (flow !== 'import' && !isCurrent()) return;
      const state = useStore.getState();
      state.set({ bots: state.bots.some(item => item.id === bot.id) ? state.bots : [...state.bots, bot] });
      if (flow === 'import') {
        submission.current = 'imported';
        queueImportedSetup(userId, bot.id);
        useImportProgress.setState({ userId, pending: false, result: { botId: bot.id, name: bot.name }, error: '' });
        openImportedSetup(bot.id);
      } else {
        holdComposerFocus();
        openConversation(bot.id);
        state.set({ detailsOpen: false });
      }
    } catch (failure) {
      const { status, message } = failure as Error & { status?: number };
      const shown = status === 413 && !/too (large|long)/i.test(message) ? (flow === 'import' ? TOO_LARGE_SETUP : TOO_LONG_MESSAGE) : message;
      if (importToken && useStore.getState().user?.id === userId && useImportProgress.getState().token === importToken) useImportProgress.setState({ userId, pending: false, result: null, error: shown });
      if (isCurrent()) setError(shown);
    } finally {
      if (submission.current === 'pending') submission.current = 'idle';
      if (isCurrent()) setBusy(false);
    }
  };

  const title = flow === 'create' ? 'Create a Bot' : 'Import a saved setup';
  const content = (
    <Page type="form" title={title} className={`create-bot__page${flow === 'create' ? ' create-bot__page--shell-titled' : ''}`}>
      {completedImport ? <div className="setup-create__form">
        <div className="setup-create__description" role="status"><strong>Setup imported</strong><p>{completedImport.name} is in your Bots.</p></div>
        <div className="setup-paper__actions"><button type="button" className="cfg-btn cfg-btn--primary" onClick={() => openImportedSetup(completedImport.botId)}>Open imported setup</button></div>
      </div> : <form onSubmit={submit} className="setup-create__form">
        <div className="create-bot__body">
          <fieldset disabled={busy}
            onCompositionStart={() => { composition.current = true; setComposing(true); }}
            onCompositionEnd={() => {
              lastInputAt.current = performance.now();
              composition.current = false;
              setComposing(false);
            }}>
            {flow === 'create' ? <>
              <div className="create-bot__goal">
                <div className="create-bot__label">
                  <label htmlFor={goalId}>Goal</label>
                  <span>Optional</span>
                </div>
                <p className="create-bot__goal-hint" id={`${goalId}-hint`}>Include what you’ll share and what you want back.</p>
                <textarea id={goalId} ref={goalInput} className="text-input create-bot__goal-input"
                  aria-describedby={`${goalId}-hint`} rows={3} value={goal} maxLength={GOAL_MAX_LENGTH}
                  placeholder={`E.g. ${GOAL_EXAMPLES[0]}`}
                  onChange={event => { lastInputAt.current = performance.now(); setGoal(event.target.value); }}
                  onCompositionEnd={event => setGoal(event.currentTarget.value)} />
                <details className="create-bot__examples">
                  <summary>See examples <ChevronDown size={14} aria-hidden="true" /></summary>
                  <ul>{GOAL_EXAMPLES.map(example => <li key={example}>{example}</li>)}</ul>
                </details>
              </div>
              <label className="create-bot__field">Bot name
                <input className="text-input" placeholder="Give your Bot a name" aria-required="true" ref={nameInput}
                  value={name} maxLength={60} autoFocus={!mobile}
                  onChange={event => { lastInputAt.current = performance.now(); setName(event.target.value); }}
                  onCompositionEnd={event => setName(event.currentTarget.value)} aria-describedby={!name.trim() ? `${goalId}-name-hint` : undefined} />
              </label>
              {/* The disabled Create Bot button needs a visible reason next to the field that unlocks it.
                  It keeps its line once a name is typed, so the form below does not jump up. */}
              <p className="create-bot__name-hint" id={`${goalId}-name-hint`} aria-hidden={name.trim() ? true : undefined} style={name.trim() ? { visibility: 'hidden' } : undefined}>Add a name to continue.</p>
              <fieldset className="pb-role-picker create-bot__roles">
                <legend><span className="create-bot__label">Role <span>Optional</span></span></legend>
                <div>
                  {ROLES.map(value => <button type="button" key={value} aria-pressed={role === value}
                    onClick={() => setRole(current => current === value ? null : value)}>{value}</button>)}
                </div>
                {role === 'Custom' && <label className="create-bot__field">Custom role
                  <input className="text-input" placeholder="e.g. Project coordinator" ref={customRoleInput}
                    value={customRole} maxLength={40}
                    onChange={event => { lastInputAt.current = performance.now(); setCustomRole(event.target.value); }}
                    onCompositionEnd={event => setCustomRole(event.currentTarget.value)} />
                </label>}
              </fieldset>
              <details className="pb-disclosure create-bot__advanced" onToggle={event => setAdvancedOpen(event.currentTarget.open)}>
                <summary>
                  <SlidersHorizontal size={16} aria-hidden="true" />
                  <span className="create-bot__advanced-label"><strong>Advanced settings</strong><small>Model, appearance, and Bot type</small></span>
                  <ChevronDown className="create-bot__chevron" size={16} aria-hidden="true" />
                </summary>
                <div className="create-bot__advanced-fields" onKeyDown={event => {
                  if (event.key === 'Enter' && !composition.current && event.target instanceof HTMLInputElement && event.target.closest('.model-picker__pop')) event.preventDefault();
                }}>
                  <div className="create-bot__appearance">
                    <p>Appearance</p>
                    <BirdPicker shape={shape} color={color} onShape={setShape} />
                  </div>
                  <div className="create-bot__field">
                    <label htmlFor={colorId}>Color</label>
                    <select id={colorId} value={color} onChange={event => setColor(event.target.value as AvatarColor)}>
                      {COLOR_ORDER.map(value => <option key={value} value={value}>{choiceLabel(value)}</option>)}
                    </select>
                  </div>
                  {advancedOpen && <div className="create-bot__field">
                    <span>Model</span><BotModelField value={model} onChange={setModel} />
                  </div>}
                  <fieldset className="create-bot__type">
                    <legend>Bot type</legend>
                    <div className="setup-paper__tabs" role="radiogroup" aria-label="Bot type">
                      {BOT_TYPES.map((option, index) => <button key={option.value} ref={element => { typeButtons.current[index] = element; }}
                        type="button" role="radio" aria-checked={mode === option.value} tabIndex={mode === option.value ? 0 : -1}
                        onClick={() => setMode(option.value)} onKeyDown={event => {
                          const direction = ['ArrowRight', 'ArrowDown'].includes(event.key) ? 1 : ['ArrowLeft', 'ArrowUp'].includes(event.key) ? -1 : 0;
                          if (!direction) return;
                          event.preventDefault();
                          const next = (index + direction + BOT_TYPES.length) % BOT_TYPES.length;
                          typeButtons.current[next]?.focus();
                          setMode(BOT_TYPES[next].value);
                        }}>{option.label}</button>)}
                    </div>
                  </fieldset>
                  <button type="button" className="cfg-btn cfg-btn--secondary create-bot__import" onClick={() => switchFlow('import')}>Import saved setup</button>
                </div>
              </details>
              <div className="create-bot__next">
                <MessageSquare size={18} aria-hidden="true" />
                <div>
                  <strong>What happens next</strong>
                  <p>In chat, define the workflow and what your Bot can do on its own. Then review the setup and activate.</p>
                </div>
              </div>
            </> : <>
              <div className="setup-create__file"><span>Setup file</span>
                <input ref={fileInput} type="file" hidden aria-label="Setup file" accept=".json,application/json" onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; void chooseFile(file); }} />
                <div className="setup-create__chosen">{selection && <p className="setup-paper__subtitle">Selected: {selection.file}</p>}<button type="button" className="cfg-btn cfg-btn--secondary" autoFocus onClick={() => fileInput.current?.click()}>{selection ? 'Choose another file' : 'Choose setup file'}</button></div>
              </div>
              {reading && <p role="status">Reading setup file...</p>}
              {selection && <label>Bot name<input className="text-input" value={importName} maxLength={60} onChange={event => { setImportName(event.target.value); setError(''); useImportProgress.setState({ error: '' }); }} /></label>}
              {/* The imported Bot can reach the roster before the import response arrives. */}
              {duplicate && !busy && <p className="cfg-error" role="alert">A Bot with this name already exists. Choose a different name.</p>}
              <div className="setup-create__description"><strong>Setup only</strong><p>Review the imported setup before activation.</p></div>
            </>}
          </fieldset>
        </div>
        {(error || progress?.error) && <p className="cfg-error" role="alert">{error || progress?.error}</p>}
        <div className="pb-create-footer">
          {flow === 'create' && <button type="button" className="cfg-btn pb-create-room" onClick={() => { if (submission.current !== 'pending') setModal('group'); }} disabled={busy}><Users size={16} aria-hidden="true" />Start a room instead</button>}
          <ButtonGroup>
            <button type="button" className="cfg-btn cfg-btn--secondary" onClick={close} disabled={busy}>Cancel</button>
            <button type="submit" className="cfg-btn cfg-btn--primary" onMouseDown={event => { if (flow === 'create') event.preventDefault(); }} disabled={busy || reading || composing || (flow === 'import' ? !selection || !importName.trim() || duplicate : !name.trim())}>{busy ? flow === 'create' ? 'Creating...' : 'Importing...' : flow === 'create' ? 'Create Bot' : 'Import setup'}</button>
          </ButtonGroup>
          {flow === 'import' && <button type="button" className="cfg-btn" onClick={() => switchFlow('create')} disabled={busy}>Create a Bot instead</button>}
        </div>
      </form>}
    </Page>
  );
  return inline ? <main className="setup-paper setup-create pb-create" aria-label={title}><CreateBackdrop /><div className="pb-create-panel" role="dialog" aria-label={title}>
      <span className="pb-create-grabber" aria-hidden="true" />
      <button type="button" className="icon-btn pb-create-close" aria-label="Close" title="Close" onClick={close}><X size={18} aria-hidden="true" /></button>
      {content}
    </div></main>
    : <Modal onClose={close} className="setup-paper setup-paper--dialog setup-create create-modal" label={title}>{content}</Modal>;
}

const makeInert = (element: HTMLDivElement | null) => { if (element) element.inert = true; };
/** The Bots page behind the inline sheet. Memoized with a stable ref, so typing in the
 * form neither re-renders the whole Bots page nor re-sets its inert attribute. */
const CreateBackdrop = memo(function CreateBackdrop() {
  return <div className="pb-create-backdrop" aria-hidden="true" ref={makeInert}><BotsView /></div>;
});
