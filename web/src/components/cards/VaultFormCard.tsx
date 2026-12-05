import { useState } from 'react';
import { CardText } from './CardText';
import { Lock } from 'lucide-react';
import type { CardBody, Row } from '@shared/types';
import { Card as LayoutCard } from '../layout';
import { ItemForm } from '../config/VaultSettings';
import { vaultApi } from '../../lib/vaultApi';
import { useDisplayText } from '../../lib/useDisplayText';
import '../../styles/vault.css';

type VaultCard = Extract<CardBody, { card: 'vault' }>;
const host = (site: string) => { try { return new URL(site).host; } catch { return site; } };

/**
 * The secure form an agent requests with vault_request_login. Values are posted from this form straight to
 * /api/vault/items; the chat, the agent and the model only ever learn the new item's references.
 */
export function VaultFormCard({ row, body }: { row: Row; body: VaultCard }) {
  const clean = useDisplayText();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = body.status === 'pending';
  const ref = { botId: row.botId, seq: row.seq, requestId: body.requestId };
  const dismiss = async () => {
    setBusy(true); setError('');
    try { await vaultApi.dismiss(ref); } catch (reason) { setError((reason as Error).message); } finally { setBusy(false); }
  };
  return <LayoutCard className={`card vault-card${pending ? '' : ' is-resolved'}`}>
    <div className="card__head">
      <span className="vault-icon" aria-hidden><Lock size={18} strokeWidth={1.75} /></span>
      <div className="card__titles">
        <div className="card__title">Save a login for {host(body.site)}</div>
        <div className="card__sub">Goes straight to your vault. The agent only gets a reference, never the password.</div>
      </div>
    </div>
    {body.reason && <div className="card__body"><CardText text={body.reason} /></div>}
    {pending ? <>
      <ItemForm fixedType="login" initialSite={body.site} initialLabel={body.label} onCancel={() => void dismiss()} onSaved={() => undefined}
        submit={async input => (await vaultApi.create({ ...input, request: ref })).item} />
      {busy && <p role="status" className="vault-help">Closing…</p>}
      {error && <div className="card__error" role="alert">{error}</div>}
    </> : <div className={`card__outcome is-${body.status === 'saved' ? 'allowed' : 'denied'}`}>
      {body.status === 'saved' ? `Saved “${clean(body.label)}” to your vault` : 'Not saved'}
    </div>}
  </LayoutCard>;
}
