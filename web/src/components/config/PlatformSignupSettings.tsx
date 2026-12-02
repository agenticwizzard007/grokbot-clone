import { CircleUserRound, ExternalLink } from 'lucide-react';
import { SettingIcon } from './SettingRow';
import { useEffect, useRef, useState } from 'react';
import { configApi, type MessagingInvite, type PlatformSignupPolicy, type PlatformWaitlistEntry } from '../../lib/configApi';
import { verifyAccessAccount } from '../../lib/accessApi';
import { useStore } from '../../store';
import { ConfirmButton, shortDate } from './ui';
import { ButtonGroup, Card, Row, Section } from '../layout';

/** Platform administration is discovered independently of tenant server ownership. */
export function PlatformSignupSettings({ version }: { version: number }) {
  const accountId = useStore(s => s.user?.id);
  const [policy, setPolicy] = useState<PlatformSignupPolicy | null>(null);
  const [invites, setInvites] = useState<MessagingInvite[]>([]);
  const [waiting, setWaiting] = useState<PlatformWaitlistEntry[]>([]);
  const [inviteCursor, setInviteCursor] = useState<string | null>(null);
  const [waitCursor, setWaitCursor] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [loading, setLoading] = useState(true);
  const running = useRef(false);
  const [inviteUses, setInviteUses] = useState('1');
  const [inviteDays, setInviteDays] = useState('7');
  async function loadInvites(more = false) {
    const page = await configApi.platformInvites(more ? inviteCursor ?? '' : '');
    setInvites(previous => more ? [...previous, ...page.invites] : page.invites); setInviteCursor(page.next);
  }
  async function loadWaitlist(more = false) {
    const page = await configApi.platformWaitlist(more ? waitCursor ?? '' : '');
    setWaiting(previous => more ? [...previous, ...page.waitlist] : page.waitlist); setWaitCursor(page.next);
  }
  useEffect(() => {
    let live = true;
    setLoading(true); setLoadError('');
    void configApi.platformSignup().then(async result => {
      if (!live) return;
      if (!result.admin || !result.settings) { setPolicy(null); return; }
      setPolicy(result.settings);
      const [i, w] = await Promise.all([configApi.platformInvites(), configApi.platformWaitlist()]);
      if (!live) return;
      setInvites(i.invites); setInviteCursor(i.next); setWaiting(w.waitlist); setWaitCursor(w.next);
    }).catch(e => { if (live) setLoadError((e as Error).message); }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [version, attempt]);
  const act = async (work: () => Promise<void>) => {
    if (!accountId || running.current) return;
    running.current = true;
    setBusy(true); setError('');
    try { await verifyAccessAccount(accountId); if (useStore.getState().user?.id === accountId) await work(); } catch (e) { setError((e as Error).message); }
    finally { running.current = false; setBusy(false); }
  };
  if (loadError) return <div className="cfg-error" role="alert">Could not load signup administration: {loadError} <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setAttempt(value => value + 1)}>Retry</button></div>;
  if (!policy) return loading ? <p className="cfg-field__hint" role="status">Checking signup access…</p> : null;
  return <>
    <Section title="Signup administration">
      <Card variant="list">
        <form className="msg-signup-policy" onSubmit={e => { e.preventDefault(); void act(async () => { setPolicy((await configApi.savePlatformSignup(policy)).settings); }); }}>
          <Row title={<label htmlFor="platform-signup-mode">Who can join by phone</label>}
            subtitle={policy.mode === 'invite' ? 'People need an invitation or approval from the waitlist.' : undefined}
            trailing={<select id="platform-signup-mode" className="text-input" value={policy.mode} onChange={e => setPolicy({ ...policy, mode: e.target.value as PlatformSignupPolicy['mode'] })} disabled={busy}>
              <option value="invite">Invites or approval</option><option value="open">Open</option><option value="closed">Closed</option>
            </select>
          } />
          <Row title={<label htmlFor="platform-signup-limit">New phone accounts per day</label>} subtitle="0 removes the daily signup limit."
            trailing={<input id="platform-signup-limit" className="text-input" type="number" min="0" max="100000" required value={policy.signupsPerDay} onChange={e => setPolicy({ ...policy, signupsPerDay: e.target.valueAsNumber })} disabled={busy} />} />
          <Row title={<label htmlFor="platform-member-invites">Invitations per member</label>}
            trailing={<input id="platform-member-invites" className="text-input" type="number" min="0" max="1000" required value={policy.memberInvites} onChange={e => setPolicy({ ...policy, memberInvites: e.target.valueAsNumber })} disabled={busy} />} />
          <div className="msg-signup-policy__actions"><button className="cfg-btn cfg-btn--primary" disabled={busy}>Save signup settings</button></div>
        </form>
      </Card>
      {error && <p className="cfg-key__err" role="alert">{error}</p>}
    </Section>
    <Section title="Invitations" footer={inviteCursor && <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => void act(() => loadInvites(true))}>Load more invites</button>}>
      <Card variant="list">
        <form className="msg-invite-form" onSubmit={e => { e.preventDefault(); void act(async () => {
          await configApi.createInvite({ maxUses: Number(inviteUses), expiresInDays: Number(inviteDays) }); await loadInvites();
        }); }}>
          <label className="cfg-field"><SettingIcon icon={CircleUserRound} /><span className="cfg-field__label">Uses</span><input className="text-input" type="number" min="1" max="100000" required value={inviteUses} onChange={e => setInviteUses(e.target.value)} disabled={busy} /></label>
          <label className="cfg-field"><SettingIcon icon={CircleUserRound} /><span className="cfg-field__label">Expires in days</span><input className="text-input" type="number" min="1" max="365" required value={inviteDays} onChange={e => setInviteDays(e.target.value)} disabled={busy} /></label>
          <button className="cfg-btn cfg-btn--primary" disabled={busy}>Create invite</button>
        </form>
      </Card>
      {!!invites.length && <Card variant="list">{invites.map(invite => <Row key={invite.code} leading={<SettingIcon icon={ExternalLink} />}
        title={<a href={invite.url}>{invite.code}</a>}
        subtitle={`${invite.uses} of ${invite.maxUses} used · ${invite.revoked ? 'Revoked' : invite.expiresAt ? `Expires ${shortDate(invite.expiresAt)}` : 'No expiry'}`}
        trailing={!invite.revoked && <ConfirmButton className="cfg-btn cfg-btn--secondary" disabled={busy} confirmLabel="Revoke invite" onConfirm={() => act(async () => { await configApi.revokeInvite(invite.code); await loadInvites(); })}>Revoke</ConfirmButton>}
      />)}</Card>}
    </Section>
    <Section title="Waitlist" footer={waitCursor && <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => void act(() => loadWaitlist(true))}>Load more people</button>}>
      <p className="cfg-field__hint">Approval lets this number join when they next verify their phone or message Swarm. Closing signups pauses all new phone accounts.</p>
      <Card variant="list">
        {!waiting.length && <Row title={loading ? 'Loading waitlist…' : 'Nobody is waiting.'} />}
        {waiting.map(row => <Row key={row.phone} leading={<SettingIcon icon={CircleUserRound} />}
          title={row.phone.startsWith('+') ? row.phone : `+${row.phone}`}
          subtitle={`${row.channel} · ${row.status} · ${shortDate(row.createdAt)}`}
          trailing={<ButtonGroup stack>
            {row.status !== 'approved' && <button type="button" className="cfg-btn cfg-btn--primary" disabled={busy} onClick={() => void act(async () => { await configApi.decidePlatformWaitlist(row.phone, row.revision, 'approve'); await loadWaitlist(); })}>Approve</button>}
            {row.status !== 'declined' && <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => void act(async () => { await configApi.decidePlatformWaitlist(row.phone, row.revision, 'decline'); await loadWaitlist(); })}>Decline</button>}
          </ButtonGroup>}
        />)}
      </Card>
    </Section>
  </>;
}
