import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { CreditCard, Eye, EyeOff, KeyRound, Lock, NotebookPen, Search } from 'lucide-react';
import { Section, Card, Row, ButtonGroup } from '../layout';
import { ConfirmButton, Segmented } from './ui';
import { ReauthPrompt } from './ReauthPrompt';
import { useAccessReauth } from './useAccessReauth';
import { useAccessPanel } from './useAccessPanel';
import { needsReauth } from '../../lib/api';
import { useStore } from '../../store';
import { toast } from '../../lib/toast';
import { generatePassword, vaultApi, type VaultApproval, type VaultAuditEntry, type VaultItem, type VaultItemType, type VaultSecrets } from '../../lib/vaultApi';
import '../../styles/vault.css';

/**
 * Settings > Vault. Secrets are typed here and posted straight to /api/vault; agents only ever get references.
 * Reveal needs a sign-in from the last few minutes (the same re-authentication as API keys and account deletion).
 */
const TYPE_LABEL: Record<VaultItemType, string> = { login: 'Login', card: 'Card', note: 'Secure note' };
export const APPROVAL_LABEL: Record<VaultApproval, string> = { always: 'Always ask', session: 'Ask once per session', never: "Don't ask on the saved site" };
const ACTION_LABEL: Record<VaultAuditEntry['action'], string> = { create: 'Added', update: 'Edited', delete: 'Deleted', reveal: 'Revealed', fill: 'Filled', denied: 'Declined by you', fill_blocked: 'Fill blocked', fill_failed: 'Fill failed' };
/** Unknown future actions still render, with a neutral label. */
const actionLabel = (action: string) => ACTION_LABEL[action as VaultAuditEntry['action']] ?? 'Activity';
const REVEAL_MS = 30_000;

const host = (site: string | null) => { if (!site) return ''; try { return new URL(site).host; } catch { return site; } };
const when = (ts: number) => new Date(ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

function subtitle(item: VaultItem) {
  if (item.type === 'login') return [host(item.site), item.usernameHint].filter(Boolean).join(' · ');
  if (item.type === 'card') return item.last4 ? `•••• ${item.last4}` : 'Card';
  return 'Secure note';
}

function TypeIcon({ type }: { type: VaultItemType }) {
  const Icon = type === 'login' ? KeyRound : type === 'card' ? CreditCard : NotebookPen;
  return <span className="vault-icon" aria-hidden><Icon size={18} strokeWidth={1.75} /></span>;
}

const revealIntent = (value: unknown) => value === 'reveal' ? value : null;

export function VaultSettings() {
  const user = useStore(s => s.user);
  return user ? <VaultPanel key={user.id} accountId={user.id} accountEmail={user.email} /> : null;
}

function VaultPanel({ accountId, accountEmail }: { accountId: string; accountEmail: string }) {
  const current = useAccessPanel(accountId);
  const reauth = useAccessReauth('vault', accountId, revealIntent);
  const [canConfigure, setCanConfigure] = useState(false);
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [items, setItems] = useState<VaultItem[] | null>(null);
  const [audit, setAudit] = useState<VaultAuditEntry[] | null>(null);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  /** Re-reads only the Activity list, quietly: a failed read keeps the entries already shown. */
  const refreshAudit = useCallback(async () => {
    try { const log = await vaultApi.audit(); if (current()) setAudit(log.entries); } catch { /* the next full refresh retries */ }
  }, [current]);

  useEffect(() => {
    const controller = new AbortController();
    setError('');
    void (async () => {
      try {
        const status = await vaultApi.status(controller.signal);
        if (!current() || controller.signal.aborted) return;
        setConfigured(status.configured);
        setCanConfigure(status.canConfigure === true);
        if (!status.configured) return;
        const [list, log] = await Promise.all([vaultApi.list(controller.signal), vaultApi.audit(controller.signal)]);
        if (!current() || controller.signal.aborted) return;
        setItems(list.items); setAudit(log.entries);
      } catch (reason) { if (current() && !controller.signal.aborted) setError((reason as Error).message); }
    })();
    return () => controller.abort();
  }, [revision, current]);

  const visible = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return (items ?? []).filter(item => words.every(word => `${item.label} ${item.site ?? ''} ${item.usernameHint ?? ''} ${TYPE_LABEL[item.type]}`.toLowerCase().includes(word)));
  }, [items, query]);

  if (error) return <div className="vault-settings"><p className="cfg-error" role="alert">{error}</p><button type="button" className="cfg-btn cfg-btn--secondary" onClick={refresh}>Try again</button></div>;
  if (configured === null) return <p role="status">Loading</p>;
  if (!configured) return <div className="vault-settings">
    <Section title="Vault"><Card>
      <Row leading={<span className="vault-icon" aria-hidden><Lock size={18} strokeWidth={1.75} /></span>} title="Vault is not available yet" subtitle={canConfigure ? 'Set VAULT_MASTER_KEY on the server to enable saved logins, cards and notes.' : 'You can save logins, cards and notes here once Vault is available.'} />
    </Card></Section>
  </div>;

  return <div className="vault-settings settings-stack">
    {reauth.pending && <ReauthPrompt accountEmail={accountEmail} reason={reauth.pending.reason} resume={{ section: 'vault', accountId, action: 'login' }} retryLabel="Reveal" terminalActive={false} onCancel={reauth.cancel} />}
    {reauth.checking && <p role="status">Verifying your sign-in</p>}
    {reauth.returned && <p role="status" className="vault-note">You're signed in again. Choose Reveal to see the item.</p>}
    {reauth.error && <p className="cfg-error" role="alert">{reauth.error}</p>}

    <Section title="Saved items" action={!adding && <button type="button" className="cfg-btn cfg-btn--primary" onClick={() => { setAdding(true); setOpen(null); }}>Add item</button>}>
      <p className="vault-help">Agents fill these by reference on the saved site and never see the values. Cards always ask before each use.</p>
      {adding && <ItemForm onCancel={() => setAdding(false)} onSaved={() => { setAdding(false); refresh(); }} />}
      <label className="vault-search">
        <Search size={16} strokeWidth={1.75} aria-hidden />
        <span className="sr-only">Search the vault</span>
        <input className="text-input" type="search" placeholder="Search" value={query} onChange={event => setQuery(event.target.value)} autoComplete="off" spellCheck={false} />
      </label>
      <Card variant="list" className="vault-list">
        {items === null && <Row title={<span role="status">Loading</span>} />}
        {items && visible.length === 0 && <Row title={items.length ? 'No items match your search' : 'Nothing saved yet'} />}
        {visible.map(item => <VaultRow key={item.id} item={item} expanded={open === item.id} onToggle={() => setOpen(value => value === item.id ? null : item.id)} onChanged={refresh}
          onAudited={refreshAudit} onReauth={(reason) => reauth.request('reveal', reason)} />)}
      </Card>
    </Section>

    <Section title="Activity">
      <Card variant="list" className="vault-audit" aria-label="Vault activity">
        {audit === null && <Row title={<span role="status">Loading</span>} />}
        {audit && audit.length === 0 && <Row title="No vault activity yet" />}
        {audit?.slice(0, 50).map(entry => <Row key={entry.id} title={<span className="vault-audit__title"><span className={`cfg-chip vault-audit__action is-${entry.action}`}>{actionLabel(entry.action)}</span><span className="vault-audit__label" title={entry.label ?? undefined}>{entry.label ?? 'Item'}</span></span>}
          subtitle={[when(entry.createdAt), entry.botName ? `by ${entry.botName}` : entry.botId ? 'by an agent' : 'by you', entry.origin && entry.origin !== 'computer' ? `on ${host(entry.origin)}` : entry.origin === 'computer' ? 'on its computer' : ''].filter(Boolean).join(' · ')} />)}
      </Card>
    </Section>
  </div>;
}

function VaultRow({ item, expanded, onToggle, onChanged, onAudited, onReauth }: { item: VaultItem; expanded: boolean; onToggle: () => void; onChanged: () => void; onAudited: () => void; onReauth: (reason: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [secrets, setSecrets] = useState<VaultSecrets | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const hide = useCallback(() => { setSecrets(null); clearTimeout(timer.current); }, []);
  // Revealed values leave memory when the row closes, after 30 seconds, or when the page is hidden.
  useEffect(() => { if (!expanded) { hide(); setEditing(false); } }, [expanded, hide]);
  useEffect(() => {
    const away = () => { if (document.hidden) hide(); };
    document.addEventListener('visibilitychange', away);
    return () => { document.removeEventListener('visibilitychange', away); clearTimeout(timer.current); };
  }, [hide]);

  const reveal = async () => {
    setBusy(true); setError('');
    try {
      const result = await vaultApi.reveal(item.id);
      const { id: _id, ...values } = result.secrets;
      setSecrets(values);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setSecrets(null), REVEAL_MS);
      // A reveal is audited, so refresh like Add, Edit and Delete do; the new entry shows without a reload.
      onChanged();
    } catch (reason) {
      if (needsReauth(reason)) onReauth('Confirm it’s you to reveal saved values.');
      else setError((reason as Error).message);
      // Refused or failed reveals may be audited too; refresh Activity without replacing this row's message.
      onAudited();
    } finally { setBusy(false); }
  };
  const changeApproval = async (approval: VaultApproval) => {
    setBusy(true); setError('');
    try { await vaultApi.update(item.id, { approval }); onChanged(); } catch (reason) { setError((reason as Error).message); } finally { setBusy(false); }
  };

  return <div className={`vault-row${expanded ? ' is-open' : ''}`}>
    <button type="button" className="vault-row__summary" aria-expanded={expanded} onClick={onToggle}>
      <TypeIcon type={item.type} />
      <span className="vault-row__text">
        <span className="vault-row__label" title={item.label}>{item.label}</span>
        <span className="vault-row__sub">{subtitle(item)}</span>
      </span>
      <span className="cfg-chip vault-row__type">{TYPE_LABEL[item.type]}</span>
    </button>
    {expanded && !editing && <div className="vault-row__detail">
      {secrets ? <Revealed type={item.type} secrets={secrets} onHide={hide} /> : null}
      {item.type === 'login' && <label className="vault-field">
        <span>Agent use</span>
        <select className="text-input" value={item.approval} disabled={busy} onChange={event => void changeApproval(event.target.value as VaultApproval)} aria-label={`Approval for ${item.label}`}>
          {(['always', 'session', 'never'] as const).map(value => <option key={value} value={value}>{APPROVAL_LABEL[value]}</option>)}
        </select>
      </label>}
      {item.type === 'card' && <p className="vault-help">Cards always ask before each use.</p>}
      <p className="vault-meta">Updated {when(item.updatedAt)}{item.lastUsedAt ? ` · Last used ${when(item.lastUsedAt)}` : ''}</p>
      <ButtonGroup className="vault-actions">
        {secrets ? <button type="button" className="cfg-btn cfg-btn--secondary" onClick={hide}>Hide</button>
          : <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => void reveal()}>{busy ? 'Working…' : 'Reveal'}</button>}
        <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => { hide(); setEditing(true); }}>Edit</button>
        <ConfirmButton className="cfg-btn vault-delete" confirmLabel="Delete item" disabled={busy} onConfirm={async () => { await vaultApi.remove(item.id); onChanged(); }}>Delete</ConfirmButton>
      </ButtonGroup>
      {error && <p className="cfg-error" role="alert">{error}</p>}
    </div>}
    {expanded && editing && <div className="vault-row__detail"><ItemForm item={item} onCancel={() => setEditing(false)} onSaved={() => { setEditing(false); onChanged(); }} /></div>}
  </div>;
}

const FIELD_LABEL: Record<keyof VaultSecrets, string> = { username: 'Username', password: 'Password', totp: 'Authenticator key', name: 'Name on card', number: 'Card number', expiry: 'Expiry', cvc: 'Security code', note: 'Note' };

function Revealed({ type, secrets, onHide }: { type: VaultItemType; secrets: VaultSecrets; onHide: () => void }) {
  const fields = (type === 'login' ? ['username', 'password', 'totp'] : type === 'card' ? ['name', 'number', 'expiry', 'cvc'] : ['note']) as (keyof VaultSecrets)[];
  const copy = async (value: string, label: string) => {
    try { await navigator.clipboard.writeText(value); toast(`${label} copied`); }
    catch { toast('Copy is not available in this browser.', { tone: 'error' }); }
  };
  return <dl className="vault-revealed" aria-label="Revealed values">
    {fields.filter(field => secrets[field]).map(field => <div key={field} className="vault-revealed__item">
      <dt>{FIELD_LABEL[field]}</dt>
      <dd><span className={field === 'note' ? 'vault-revealed__note' : 'vault-revealed__value'}>{secrets[field]}</span>
        <button type="button" className="cfg-btn cfg-btn--secondary vault-copy" onClick={() => void copy(secrets[field]!, FIELD_LABEL[field])}>Copy</button></dd>
    </div>)}
    <button type="button" className="sr-only" onClick={onHide}>Hide revealed values</button>
  </dl>;
}

/** Add or edit. In edit mode secret fields start empty and only typed fields are sent. */
export function ItemForm({ item, onCancel, onSaved, fixedType, initialSite, initialLabel, submit }: {
  item?: VaultItem; onCancel: () => void; onSaved: (item: VaultItem) => void; fixedType?: VaultItemType; initialSite?: string; initialLabel?: string;
  submit?: (input: { type: VaultItemType; label: string; site: string | null; approval: VaultApproval; secrets: VaultSecrets }) => Promise<VaultItem>;
}) {
  const editing = !!item;
  const [type, setType] = useState<VaultItemType>(item?.type ?? fixedType ?? 'login');
  const [label, setLabel] = useState(item?.label ?? initialLabel ?? '');
  const [site, setSite] = useState(item?.site ?? initialSite ?? '');
  const [approval, setApproval] = useState<VaultApproval>(item?.approval ?? 'always');
  const [values, setValues] = useState<VaultSecrets>({});
  const [show, setShow] = useState(false);
  const [length, setLength] = useState(20);
  const [symbols, setSymbols] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const id = useRef(`vault-form-${Math.random().toString(36).slice(2, 8)}`).current;
  // Drop typed secrets from state when the form closes.
  useEffect(() => () => setValues({}), []);
  const set = (field: keyof VaultSecrets) => (event: { target: { value: string } }) => setValues(value => ({ ...value, [field]: event.target.value }));

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError('');
    const secrets = Object.fromEntries(Object.entries(values).filter(([, value]) => typeof value === 'string' && value !== '')) as VaultSecrets;
    try {
      let saved: VaultItem;
      if (item) saved = (await vaultApi.update(item.id, { label, site: type === 'note' ? null : site || null, ...(type === 'login' ? { approval } : {}), ...(Object.keys(secrets).length ? { secrets } : {}) })).item;
      else if (submit) saved = await submit({ type, label, site: type === 'login' ? site : site || null, approval, secrets });
      else saved = (await vaultApi.create({ type, label, site: type === 'login' ? site : site || null, ...(type === 'login' ? { approval } : {}), secrets })).item;
      setValues({});
      onSaved(saved);
    } catch (reason) { setError((reason as Error).message); } finally { setBusy(false); }
  };

  const input = (field: keyof VaultSecrets, props: { type?: string; autoComplete?: string; inputMode?: 'numeric' | 'text'; placeholder?: string; required?: boolean; maxLength?: number } = {}) =>
    <label className="vault-field" htmlFor={`${id}-${field}`}>
      <span>{FIELD_LABEL[field]}</span>
      <input id={`${id}-${field}`} className="text-input" type={props.type ?? 'text'} autoComplete={props.autoComplete ?? 'off'} inputMode={props.inputMode} spellCheck={false} autoCapitalize="off"
        placeholder={editing ? 'Unchanged' : props.placeholder} required={!editing && props.required} maxLength={props.maxLength} value={values[field] ?? ''} onChange={set(field)} />
    </label>;

  return <form className="vault-form" onSubmit={event => void save(event)} aria-label={editing ? `Edit ${item!.label}` : 'Add vault item'}>
    {!editing && !fixedType && <Segmented label="Item type" value={type} onChange={next => { setType(next); setValues({}); }} options={[{ value: 'login', label: 'Login' }, { value: 'card', label: 'Card' }, { value: 'note', label: 'Note' }]} />}
    <label className="vault-field" htmlFor={`${id}-label`}>
      <span>Label</span>
      <input id={`${id}-label`} className="text-input" value={label} onChange={event => setLabel(event.target.value)} maxLength={120} required autoComplete="off" placeholder={type === 'card' ? 'Personal Visa' : type === 'note' ? 'Wi-Fi details' : 'Example account'} />
    </label>
    {type !== 'note' && <label className="vault-field" htmlFor={`${id}-site`}>
      <span>{type === 'login' ? 'Website' : 'Website (optional)'}</span>
      <input id={`${id}-site`} className="text-input" value={site} onChange={event => setSite(event.target.value)} maxLength={300} required={type === 'login'} inputMode="url" autoComplete="off" autoCapitalize="off" spellCheck={false} placeholder="example.com" />
    </label>}
    {type === 'login' && <>
      {input('username', { autoComplete: 'off' })}
      <div className="vault-field">
        <label htmlFor={`${id}-password`}>Password</label>
        <div className="vault-password">
          <input id={`${id}-password`} className="text-input" type={show ? 'text' : 'password'} autoComplete="new-password" spellCheck={false} autoCapitalize="off" maxLength={1024}
            required={!editing} placeholder={editing ? 'Unchanged' : undefined} value={values.password ?? ''} onChange={set('password')} />
          <button type="button" className="cfg-btn cfg-btn--secondary vault-icon-btn" aria-label={show ? 'Hide password' : 'Show password'} aria-pressed={show} onClick={() => setShow(value => !value)}>{show ? <EyeOff size={18} aria-hidden /> : <Eye size={18} aria-hidden />}</button>
        </div>
        <div className="vault-generator">
          <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => { setValues(value => ({ ...value, password: generatePassword(length, symbols) })); setShow(true); }}>Generate strong password</button>
          <label className="vault-generator__length"><span>Length</span><input className="text-input" type="number" min={12} max={64} value={length} onChange={event => setLength(Math.max(12, Math.min(64, Number(event.target.value) || 20)))} /></label>
          <label className="vault-generator__symbols"><input type="checkbox" checked={symbols} onChange={event => setSymbols(event.target.checked)} /><span>Symbols</span></label>
        </div>
      </div>
      {input('totp', { autoComplete: 'off', placeholder: 'Optional base32 key or otpauth:// link', maxLength: 512 })}
      <label className="vault-field" htmlFor={`${id}-approval`}>
        <span>Agent use</span>
        <select id={`${id}-approval`} className="text-input" value={approval} onChange={event => setApproval(event.target.value as VaultApproval)}>
          {(['always', 'session', 'never'] as const).map(value => <option key={value} value={value}>{APPROVAL_LABEL[value]}</option>)}
        </select>
      </label>
    </>}
    {type === 'card' && <>
      {input('name', { autoComplete: 'off', maxLength: 120 })}
      {input('number', { inputMode: 'numeric', autoComplete: 'off', maxLength: 23, required: true })}
      <div className="vault-form__pair">
        {input('expiry', { autoComplete: 'off', placeholder: 'MM/YY', maxLength: 7 })}
        {input('cvc', { type: 'password', inputMode: 'numeric', autoComplete: 'off', maxLength: 4 })}
      </div>
      <p className="vault-help">Agents must ask you every time they use a card.</p>
    </>}
    {type === 'note' && <label className="vault-field" htmlFor={`${id}-note`}>
      <span>Note</span>
      <textarea id={`${id}-note`} className="text-input cfg-textarea" rows={5} maxLength={10_000} required={!editing} placeholder={editing ? 'Unchanged' : undefined} value={values.note ?? ''} onChange={set('note')} spellCheck={false} />
    </label>}
    {error && <p className="cfg-error" role="alert">{error}</p>}
    <ButtonGroup className="vault-actions">
      <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => { setValues({}); onCancel(); }} disabled={busy}>Cancel</button>
      <button type="submit" className="cfg-btn cfg-btn--primary" disabled={busy}>{busy ? 'Saving…' : editing ? 'Save changes' : 'Save to vault'}</button>
    </ButtonGroup>
  </form>;
}
