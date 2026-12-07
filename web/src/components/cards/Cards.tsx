import { UiPreviewCard } from './UiPreviewCard';
import { Card as LayoutCard, ButtonGroup } from '../layout';
import { PreviewBody, plainBodyText } from './PreviewBody';
import { ConnectedAccountDetails, type DisplayAccount } from '../ConnectedAccountDetails';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import type { CardBody, Row } from '@shared/types';
import { api, openPopup } from '../../lib/api';
import { useStore } from '../../store';
import { useConnectedToolkits } from '../../lib/connectedToolkits';
import { Icon } from '../Icon';
import { ToolkitLogo } from '../ToolkitLogo';
import { BuiltinToolIcon } from './BuiltinToolIcon';
import { useRefocusOnResolve } from '../../lib/composerFocus';
import { useDisplayText } from '../../lib/useDisplayText';
import { CardText, cardPlainText } from './CardText';
import { APPROVAL_OUTCOME } from '../../lib/stepApproval';
import type { OutputCardProps } from '../../handoffs/OutputCard';

// HTML parsing is loaded only for action cards, never on the initial chat path.
const ActionPreview = lazy(() => import('./ToolPreview').then(m => ({ default: m.ActionPreview })));
const RunOutputCard = lazy(() => import('../../handoffs/OutputCard').then(m => ({ default: m.OutputCard })));
const VaultFormCard = lazy(() => import('./VaultFormCard').then(m => ({ default: m.VaultFormCard })));
const TakeoverCard = lazy(() => import('./TakeoverCard').then(m => ({ default: m.TakeoverCard })));
const TakeoverPanel = lazy(() => import('./TakeoverCard').then(m => ({ default: m.TakeoverPanel })));
const McpCard = lazy(() => import('./TakeoverCard').then(m => ({ default: m.McpCard })));
/** Vault fill approvals are per use: no standing grant, and the subtitle names the vault. */
const isVaultApproval = (tool: string) => tool.startsWith('vault:');

type Card<K extends CardBody['card']> = Extract<CardBody, { card: K }>;

function useBusy() {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key); setError(null);
    try { await fn(); } catch (e) { setError((e as Error).message || 'Something went wrong'); } finally { setBusy(null); }
  };
  return { busy, error, run };
}

const prettyTool = (s: string) => s.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
const KNOWN: Record<string, string> = { github: 'GitHub', gitlab: 'GitLab', hubspot: 'HubSpot', linkedin: 'LinkedIn', youtube: 'YouTube', clickup: 'ClickUp', googledocs: 'Google Docs', googledrive: 'Google Drive', googlesheets: 'Google Sheets', googlecalendar: 'Google Calendar', googletasks: 'Google Tasks', googlemeet: 'Google Meet' };
/** "googlecalendar" → "Google Calendar", "slack" → "Slack". */
export const humanizeToolkit = (slug: string) => KNOWN[slug.toLowerCase()] ?? slug.replace(/^(google|microsoft)(?=\w)/i, '$1 ').replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

// ---------------- approval ----------------

export function ApprovalCard({ body }: { body: Card<'approval'> }) {
  const { busy, error, run } = useBusy();
  const clean = useDisplayText();
  const decision = useStore(s => s.approvalDecisions[body.approvalId]);
  const status = decision?.status ?? body.status;
  const pending = status === 'pending';
  const decide = (d: 'allow' | 'always' | 'deny') => run(d, () => useStore.getState().decideApproval(body.approvalId, d));
  const name = isVaultApproval(body.tool) ? 'Password vault' : body.tool.startsWith('mac-risk:') ? 'Sensitive action on your Mac' : clean(body.toolkitName ?? (body.toolkit ? humanizeToolkit(body.toolkit) : prettyTool(clean(body.tool))));
  // Older persisted approvals stored their verified account label ahead of JSON.
  const accountLabel = body.accountLabel ?? body.detail?.match(/^Account: ([^\n]*)$/m)?.[1];
  const ref = useRef<HTMLDivElement>(null);
  useRefocusOnResolve(pending, ref);
  return (
    <div ref={ref} className="approval-anchor"><LayoutCard className={`card approval-card${pending ? '' : ' is-resolved'}`}>
      <div className="card__head">
        {body.toolkit || body.toolkitName ? <ToolkitLogo slug={body.toolkit} name={name} logo={body.logo} size={44} /> : <BuiltinToolIcon tool={body.tool} />}
        <div className="card__titles">
          <div className="card__title"><CardText text={body.title} /></div>
          <div className="card__sub">{name}</div>
        </div>
        {pending && <span className="approval-card__chip">Needs approval</span>}
      </div>
      {accountLabel && <div className="card__body">Account: {accountLabel}</div>}
      <Suspense fallback={<div className="card__body" role="status">Loading preview…</div>}><ActionPreview tool={body.tool} args={body.args} /></Suspense>
      {pending ? (
        <>
          <ButtonGroup stack className="card__actions">
            <button type="button" className="btn btn--secondary" disabled={!!busy} onClick={() => decide('deny')}>Don't allow</button>
            {body.tool !== 'update_profile:timezone' && !isVaultApproval(body.tool) && body.repeatOf === undefined && <button type="button" className="btn btn--secondary" disabled={!!busy} onClick={() => decide('always')}>Always allow</button>}
            <button type="button" className="btn btn--primary" disabled={!!busy} onClick={() => decide('allow')}>Allow</button>
          </ButtonGroup>
          {error && <div className="card__error" role="alert">{clean(error)}</div>}
        </>
      ) : (
        <div className={`card__outcome is-${status}`}>
          <Icon name={status === 'denied' || status === 'expired' ? 'close' : 'check'} size={12} opacity={0.7} />
          {APPROVAL_OUTCOME[status]}
        </div>
      )}
    </LayoutCard></div>
  );
}

// ---------------- question ----------------

export function QuestionCard({ row, body }: { row: Row; body: Card<'question'> }) {
  const { busy, error, run } = useBusy();
  const clean = useDisplayText();
  const pending = body.status === 'pending';
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const ref = useRef<HTMLDivElement>(null);
  useRefocusOnResolve(pending, ref);
  return (
    <div ref={ref} className={`card question-card${pending ? '' : ' is-resolved'}`}>
      <div className="question-card__head">
        <div className="question-card__q"><CardText text={body.question} /></div>
        <div className="question-card__hint">{pending ? 'Pick an option or reply in your own words' : body.status === 'dismissed' ? 'Skipped' : 'Answered'}</div>
      </div>
      <div className="question-card__options">
        {body.options.map((opt, i) => {
          const chosen = body.answer === opt;
          return (
            <button
              key={i}
              type="button"
              className={`question-option${chosen ? ' is-chosen' : ''}`}
              disabled={!pending || !!busy}
              onClick={() => run(String(i), () => api.answer(row.botId, row.seq, opt))}
            >
              <span className="question-option__key">{letters[i] ?? i + 1}</span>
              <span className="question-option__label">{cardPlainText(opt, clean)}</span>
              {chosen && <Icon name="check" size={12} opacity={0.6} style={{ marginLeft: 'auto', marginTop: 6 }} />}
            </button>
          );
        })}
      </div>
      {body.takeoverBotId && <Suspense fallback={null}><TakeoverPanel card={ref} botId={body.takeoverBotId} active={pending} actions={pending ? <button type="button" className="btn btn--primary" onClick={() => void import('./TakeoverCard').then(m => m.takeOver(body.takeoverBotId!))}>Take over</button> : undefined} /></Suspense>}
      {pending && (
        <div className="question-card__foot">
          <button type="button" className="link-btn" disabled={!!busy} onClick={() => run('dismiss', () => api.dismiss(row.botId, row.seq))}>Skip</button>
        </div>
      )}
      {error && <div className="card__error">{clean(error)}</div>}
    </div>
  );
}

// ---------------- connect ----------------

export function ConnectCard({ row, body }: { row: Row; body: Card<'connect'> }) {
  const { busy, error, run } = useBusy();
  const clean = useDisplayText();
  const [waiting, setWaiting] = useState(false);
  const connectionsVersion = useStore((s) => s.connectionsVersion);
  // A card still pending for an app that is connected now (in a later turn, from Settings, or a no sign-in app the
  // Bot enabled) reads Connected with no button, live and after a reload. Display only: the row is unchanged.
  const connectedNow = useConnectedToolkits(body.status === 'pending');
  const connectedElsewhere = body.status === 'pending' && !!connectedNow?.has(body.toolkit);
  const status = connectedElsewhere ? 'connected' : body.status;
  const pending = status === 'pending';
  const userId = useStore(s => s.user?.id);
  const [account, setAccount] = useState<DisplayAccount | null>(null);
  useEffect(() => {
    setAccount(null);
    if (!userId || !['connected', 'expired'].includes(body.status) || !body.connectedAccountId) return;
    const controller = new AbortController();
    void fetch('/api/apps/connections', { credentials: 'include', signal: controller.signal })
      .then(async r => { if (!r.ok) return; const data = await r.json();
        if (!controller.signal.aborted) setAccount(data.connections?.find((a: DisplayAccount) => a.id === body.connectedAccountId) ?? null);
      }).catch(() => {});
    return () => controller.abort();
  }, [userId, body.status, body.connectedAccountId, connectionsVersion]);

  // Leave the "waiting" state once the server reports a connection change or the card resolves.
  useEffect(() => { setWaiting(false); }, [connectionsVersion, body.status]);

  const connect = () => run('connect', async () => {
    // A toolkit that needs no login never opens a sign-in window.
    const popup = body.noAuth ? null : openPopup('about:blank');
    try {
      const { redirectUrl, connected } = await api.connect(body.toolkit, row.botId, row.seq);
      // The row update flips the card to connected.
      if (connected) { popup?.close(); return; }
      if (!redirectUrl) throw new Error(`Could not start connecting ${body.toolkitName}. Try again.`);
      if (popup) popup.location.href = redirectUrl; else window.open(redirectUrl, '_blank');
      setWaiting(true);
    } catch (e) { popup?.close(); throw e; }
  });

  return (
    <div className={`card connect-card${pending ? '' : ' is-resolved'}`}>
      <div className="card__head">
        <ToolkitLogo slug={body.toolkit} name={clean(body.toolkitName)} logo={body.logo} size={44} />
        <div className="card__titles">
          <div className="card__title">{status === 'connected' ? '' : 'Connect '}{clean(body.toolkitName)}</div>
          {/* A no-login app has no account to describe. */}
          {status === 'connected' && body.noAuth && <div className="card__sub">No login needed</div>}
          {(body.status === 'connected' && !body.noAuth || body.status === 'expired' && body.connectedAccountId) && <ConnectedAccountDetails account={account ?? { id: body.connectedAccountId ?? 'unavailable', status: body.status === 'expired' ? 'EXPIRED' : 'ACTIVE', ...body.accountDetails }} />}
          <div className="card__sub"><CardText text={body.reason} /></div>
        </div>
      </div>
      {pending ? (
        <>
          <div className="card__actions">
            <button type="button" className="btn btn--secondary" disabled={!!busy} onClick={() => run('skip', () => api.dismiss(row.botId, row.seq))}>Skip</button>
            <button type="button" className="btn btn--primary" disabled={!!busy} onClick={connect}>{error ? 'Retry' : waiting ? 'Waiting for sign-in…' : 'Connect'}</button>
          </div>
          {error && <div className="card__error" role="alert">{clean(error)}</div>}
        </>
      ) : (
        <div className={`card__outcome is-${status}`}>
          <Icon name={status === 'connected' ? 'check' : 'close'} size={12} opacity={0.7} />
          {status === 'connected' ? `${clean(body.toolkitName)} connected` : status === 'expired' ? 'This connection request has expired. Connect again from Settings.' : 'Skipped'}
        </div>
      )}
    </div>
  );
}

// ---------------- draft (screen 02) ----------------

const CHANNEL_LABEL: Record<string, string> = { email: 'Email', slack: 'Slack', message: 'Chat' };

export function DraftCard({ row, body }: { row: Row; body: Card<'draft'> }) {
  const { busy, error, run } = useBusy();
  const clean = useDisplayText();
  // R2F-006: present_draft shows a draft the user sends themselves. Nothing is ever sent from this card:
  // Copy draft stays on this device, Discard dismisses the card row (never an approval).
  const approvalId: string | undefined = body.approvalId || undefined;
  const pending = body.status === 'pending';
  const [copied, setCopied] = useState(false);
  const copy = async () => { try { await navigator.clipboard.writeText(body.subject ? `Subject: ${body.subject}\n\n${body.text}` : body.text); setCopied(true); setTimeout(() => setCopied(false), 1200); } catch { /* ignore */ } };
  const discard = () => run('discard', () => approvalId ? api.approve(approvalId, 'deny') : api.dismiss(row.botId, row.seq));
  const ref = useRef<HTMLDivElement>(null);
  useRefocusOnResolve(pending, ref);
  return (
    <div ref={ref} className={`card draft-card${pending ? '' : ' is-resolved'}`}>
      <div className="draft-card__head">
        <span className="draft-card__tile"><Icon name="chat_filled" size={18} color="#FFFFFF" /></span>
        <div className="draft-card__titles">
          <div className="draft-card__channel">{CHANNEL_LABEL[body.channel] ?? 'Message'}</div>
          <div className="draft-card__from">{body.status === 'sent' ? 'Sent' : 'Draft only. Nothing was sent.'}</div>
        </div>
      </div>
      <div className="draft-card__content">
        <div className="draft-card__to">
          <span className="draft-card__to-label">To</span>
          <span className="draft-card__to-avatar">{(body.to.trim()[0] ?? '?').toUpperCase()}</span>
          <span className="draft-card__to-name">{body.to}</span>
        </div>
        {body.subject && <div className="draft-card__subject">{body.subject}</div>}
        <PreviewBody text={plainBodyText(body.text)} className="draft-card__text" slack={body.channel === 'slack'} />
      </div>
      {pending ? (
        <div className="draft-card__actions">
          <button type="button" className="btn btn--secondary btn--grow" disabled={!!busy} onClick={discard}>{busy === 'discard' ? 'Discarding…' : 'Discard'}</button>
          <button type="button" className="btn btn--primary btn--grow" onClick={copy}>{copied ? 'Copied' : 'Copy draft'}</button>
        </div>
      ) : (
        <div className={`card__outcome is-${body.status}`} style={{ padding: '0 16px 16px' }}>
          <Icon name={body.status === 'sent' ? 'check' : 'close'} size={12} opacity={0.7} />
          {body.status === 'sent' ? 'Sent' : 'Discarded. Nothing was sent.'}
        </div>
      )}
      {error && <div className="card__error" style={{ padding: '0 16px 12px' }}>{clean(error)}</div>}
    </div>
  );
}

export function CardRow({ row, output, onSend, suggestions, shownText }: { row: Row } & Partial<Pick<OutputCardProps, 'output' | 'onSend' | 'suggestions' | 'shownText'>>) {
  // A finished run uses its persisted output, alongside the existing chat and
  // customization preview cards. Sending still requires the shared Send sheet.
  if (output && onSend) return <Suspense fallback={null}><div className="settings-output-card">
    <style>{`
      .settings-output-card { --text-xs: 13px; font-size: 14px; }
      .settings-output-card .layout-row__subtitle, .settings-output-card .ho-chip { display: inline-flex; padding: 4px 8px; border-radius: var(--radius-full); background: var(--color-bg-tertiary); font: 500 13px/18px var(--font-stack); }
      .settings-output-card .ho-button { font-size: 14px; }
    `}</style>
    <RunOutputCard output={output} onSend={onSend} suggestions={suggestions} shownText={shownText} />
  </div></Suspense>;
  const b = row.body;
  if (b.type !== 'card') return null;
  switch (b.card) {
    case 'ui_preview': return <UiPreviewCard body={b} />;
    case 'approval': return <ApprovalCard body={b} />;
    case 'question': return <QuestionCard row={row} body={b} />;
    case 'connect': return <ConnectCard row={row} body={b} />;
    case 'draft': return <DraftCard row={row} body={b} />;
    case 'vault': return <Suspense fallback={<div className="card" role="status">Loading secure form…</div>}><VaultFormCard row={row} body={b} /></Suspense>;
    case 'takeover': return <Suspense fallback={<div className="card" role="status">Loading screen…</div>}><TakeoverCard row={row} body={b} /></Suspense>;
    case 'mcp': return <Suspense fallback={<div className="card" role="status">Loading…</div>}><McpCard row={row} body={b} /></Suspense>;
    default: return null;
  }
}
