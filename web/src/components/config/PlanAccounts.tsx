import { useEffect, useState } from 'react';
import { Section, Card, Row, ButtonGroup } from '../layout';
import { SettingsMenu } from './SettingsControls';
import { ProviderMark } from '../ProviderMark';
import { CliLoginTerminal } from './CliLoginTerminal';
import { Modal } from '../modals/Modal';
import { refreshModels } from './ModelPicker';
import { cliApi, type CliProvider, type PlanAccountItem, type PlanAccountsView } from '../../lib/cliApi';
import '../../styles/plan-accounts.css';

/**
 * Settings, Models: plan accounts per provider (S22, flag multi_plan_accounts; PAR-44). With the flag off the server
 * answers { enabled: false } and nothing renders, so one sign-in per provider stays exactly as before.
 */
type Editing = { kind: 'add'; provider: CliProvider } | { kind: 'rename'; account: PlanAccountItem };
type Confirm = { account: PlanAccountItem; text: string };

export function PlanAccounts() {
  const [view, setView] = useState<PlanAccountsView | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [label, setLabel] = useState('');
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [login, setLogin] = useState<PlanAccountItem | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    cliApi.accounts(controller.signal).then(setView).catch(() => {});
    return () => controller.abort();
  }, []);
  if (!view?.enabled) return null;

  const run = async (work: () => Promise<PlanAccountsView | unknown>) => {
    if (busy) return;
    setBusy(true); setError(null);
    try {
      const next = await work();
      if (next && typeof next === 'object' && 'enabled' in next) setView(next as PlanAccountsView);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  const save = () => run(async () => {
    if (!editing) return null;
    const next = editing.kind === 'add' ? await cliApi.addAccount(editing.provider, label) : await cliApi.renameAccount(editing.account.id, label);
    setEditing(null); setLabel('');
    if (editing.kind === 'add' && 'account' in next) {
      const added = next.enabled ? next.providers.flatMap(p => p.accounts).find(a => a.id === next.account) : undefined;
      if (added && added.location === 'server') setLogin(added);
    }
    return next;
  });
  const remove = (account: PlanAccountItem) => run(async () => {
    const result = await cliApi.removeAccount(account.id, false);
    if ('needsConfirm' in result) { setConfirm({ account, text: result.confirm }); return null; }
    return result;
  });

  return <Section title="Plan accounts">
    {view.providers.map(group => <Card key={group.provider} variant="list" className="plan-accounts" data-testid={`plan-accounts-${group.provider}`}>
      {group.accounts.map(account => <Row key={account.id} data-account={account.id} leading={<ProviderMark provider={account.provider} />}
        title={<span className="plan-accounts__title"><span className="plan-accounts__label">{account.label}</span>
          {account.isDefault && <span className="cfg-chip">Default</span>}
          <span className={`cfg-chip ${account.status === 'connected' ? 'is-connected' : ''}`} role="status">{account.statusText}</span></span>}
        subtitle={account.signInCommand && account.status !== 'connected' ? <code className="plan-accounts__command">{account.signInCommand}</code> : undefined}
        trailing={<SettingsMenu label="Manage" ariaLabel={`Manage ${group.name} account ${account.label}`} disabled={busy} items={[
          ...(account.status !== 'connected' && !account.legacy ? [{ label: account.location === 'server' ? 'Sign in' : 'Check sign-in', onSelect: () => { if (account.location === 'server') setLogin(account); else void run(() => cliApi.checkAccount(account.id)); } }] : []),
          { label: 'Rename', onSelect: () => { setEditing({ kind: 'rename', account }); setLabel(account.label); } },
          ...(account.isDefault ? [] : [{ label: 'Make default', onSelect: () => void run(() => cliApi.defaultAccount(account.id)) }]),
          ...(account.status === 'connected' ? [{ label: 'Sign out', onSelect: () => void run(() => cliApi.signOutAccount(account.id)) }] : []),
          { label: 'Remove', onSelect: () => void remove(account) },
        ]} />} />)}
      <Row title={<span className="plan-accounts__add-title">{group.name}</span>} subtitle={group.accounts.length >= view.max ? `You can connect up to ${view.max} ${group.name} accounts.` : undefined}
        trailing={<button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy || group.accounts.length >= view.max}
          onClick={() => { setEditing({ kind: 'add', provider: group.provider }); setLabel(''); }} aria-label={`Add ${group.name} account`}>Add account</button>} />
    </Card>)}
    {editing && <Card className="plan-accounts__edit"><form onSubmit={e => { e.preventDefault(); void save(); }}>
      <label className="cfg-field__label" htmlFor="plan-account-label">{editing.kind === 'add' ? 'Account name' : 'New name'}</label>
      <input id="plan-account-label" className="text-input" value={label} maxLength={40} autoFocus onChange={e => setLabel(e.target.value)} placeholder="Work" />
      <ButtonGroup>
        <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setEditing(null)}>Cancel</button>
        <button type="submit" className="cfg-btn cfg-btn--primary" disabled={busy || !label.trim()}>{editing.kind === 'add' ? 'Add account' : 'Rename'}</button>
      </ButtonGroup>
    </form></Card>}
    {confirm && <Card className="plan-accounts__confirm"><p role="alert">{confirm.text}</p><ButtonGroup>
      <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setConfirm(null)}>Cancel</button>
      <button type="button" className="cfg-btn cfg-btn--danger" disabled={busy} onClick={() => { const account = confirm.account; setConfirm(null); void run(() => cliApi.removeAccount(account.id, true)); }}>Remove account</button>
    </ButtonGroup></Card>}
    {error && <p className="cfg-error" role="alert">{error}</p>}
    {login && <Modal label={`Sign in to ${login.label}`} className="settings-connect-sheet" onClose={() => setLogin(null)}>
      <div className="settings-connect-sheet__body">
        <CliLoginTerminal provider={login.provider} accountId={login.id} onClose={() => setLogin(null)} onDone={() => setLogin(null)} onStateChange={() => {}}
          onConnected={() => { refreshModels(); void cliApi.accounts().then(setView).catch(() => {}); }} />
      </div>
    </Modal>}
  </Section>;
}
