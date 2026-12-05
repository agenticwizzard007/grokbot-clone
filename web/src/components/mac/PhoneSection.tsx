import { useCallback, useEffect, useRef, useState } from 'react';
import { Smartphone, Laptop } from 'lucide-react';
import { Section, Card, Row, ButtonGroup } from '../layout';
import { SettingIcon } from '../config/SettingRow';
import { ConfirmButton } from '../config/ui';
import { relativeShort } from '../../lib/time';
import { useStore } from '../../store';
import { AUDIT_LABEL, macApi, type AuditEntry, type ControlDevice, type MacLink } from '../../lib/macApi';
import '../../styles/mac-control.css';

const message = (e: unknown) => e instanceof Error ? e.message : 'Something went wrong.';
const qrSrc = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
const remaining = (ms: number) => { const s = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

/** Settings > Phone on the Mac: a one-time code (QR, short code, link) to link a phone, and the linked phones. */
export function PhoneSection() {
  const accountId = useStore(s => s.user?.id);
  return accountId ? <Phone key={accountId} /> : null;
}

function Phone() {
  const [link, setLink] = useState<MacLink | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [devices, setDevices] = useState<ControlDevice[] | null>(null);
  const loadDevices = useCallback(() => macApi.devices().then(r => setDevices(r.devices)).catch(e => { setDevices([]); setError(message(e)); }), []);
  const newCode = useCallback(async () => {
    setBusy(true); setError(''); setCopied(false);
    try { setLink(await macApi.createLink()); setNow(Date.now()); }
    catch (e) { setLink(null); setError(message(e)); }
    finally { setBusy(false); }
  }, []);
  // One code per visit: a new code cancels the previous one on the server.
  const started = useRef(false);
  useEffect(() => { if (!started.current) { started.current = true; void newCode(); } void loadDevices(); }, [newCode, loadDevices]);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  // A phone that links shows up here without a reload.
  useEffect(() => { const t = setInterval(() => void loadDevices(), 4000); return () => clearInterval(t); }, [loadDevices]);
  const left = link ? link.expiresAt - now : 0;
  const expired = !!link && left <= 0;
  const copy = async () => { if (!link) return; try { await navigator.clipboard.writeText(link.link); setCopied(true); } catch { setError('Couldn\'t copy. Select the link and copy it yourself.'); } };
  const phones = devices?.filter(d => d.kind === 'phone') ?? null;
  const others = devices?.filter(d => d.kind !== 'phone') ?? [];

  return <div className="phone-link">
    <Section title="Link your phone">
      <Card>
        <div className="phone-link__card" data-testid="phone-link-card">
          <div className={`phone-link__qr${expired || !link ? ' is-dim' : ''}`}>
            {link ? <img src={qrSrc(link.qrSvg)} alt="QR code to link your phone to this Mac" width={184} height={184} /> : <span className="phone-link__qr-empty" role="status">{busy ? 'Making a code' : 'No code'}</span>}
          </div>
          <div className="phone-link__details">
            <p className="phone-link__steps">On your iPhone, open Swarm and choose <strong>Link another computer</strong>. Scan this code, or enter the code below.</p>
            <div className="phone-link__code" aria-label="Short code" data-testid="phone-link-code">{link ? link.code : '••••-••••'}</div>
            <div className="phone-link__expiry" role="timer" aria-live="off">{!link ? '' : expired ? 'This code expired.' : `Expires in ${remaining(left)}`}</div>
            <ButtonGroup>
              <button type="button" className="cfg-btn cfg-btn--secondary" disabled={!link || expired} onClick={() => void copy()}>{copied ? 'Copied' : 'Copy link'}</button>
              <button type="button" className="cfg-btn cfg-btn--primary" disabled={busy} onClick={() => void newCode()}>New code</button>
            </ButtonGroup>
          </div>
        </div>
      </Card>
      <div className="cfg-field__hint">Each code works once, for 5 minutes, and only for your account and this Mac. A phone that is not signed in is signed in to your account by the code.</div>
      {error && <p className="cfg-error" role="alert">{error}</p>}
    </Section>
    <Section title="Linked phones">
      <Card variant="list">
        {phones === null ? <Row title={<span role="status">Loading</span>} /> : !phones.length ? <Row title="No phones linked" /> : phones.map(d => <DeviceRow key={d.id} device={d} onRevoked={loadDevices} />)}
      </Card>
    </Section>
    {!!others.length && <Section title="Linked browsers"><Card variant="list">{others.map(d => <DeviceRow key={d.id} device={d} onRevoked={loadDevices} />)}</Card></Section>}
    <RecentActivity />
  </div>;
}

export function DeviceRow({ device, onRevoked }: { device: ControlDevice; onRevoked: () => void }) {
  const [error, setError] = useState('');
  return <Row leading={<SettingIcon icon={device.kind === 'phone' ? Smartphone : Laptop} />} title={<>{device.name}{device.current && <span className="cfg-chip">This device</span>}</>}
    subtitle={<><span className="cfg-row__sub">Linked {relativeShort(device.createdAt)} · last used {relativeShort(device.lastSeenAt)}</span>{error && <span className="cfg-error" role="alert">{error}</span>}</>}
    trailing={<ConfirmButton className="cfg-btn cfg-btn--secondary" confirmLabel={`Revoke ${device.name}`} onConfirm={async () => { try { await macApi.revoke(device.id); onRevoked(); } catch (e) { setError(message(e)); } }}>Revoke</ConfirmButton>} />;
}

export function RecentActivity({ limit = 10 }: { limit?: number }) {
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  useEffect(() => { macApi.audit(limit).then(r => setEntries(r.entries)).catch(() => setEntries([])); }, [limit]);
  if (!entries?.length) return null;
  return <Section title="Recent phone activity"><Card variant="list">{entries.map((e, i) => <Row key={i} title={AUDIT_LABEL[e.action] ?? e.action} subtitle={<span className="cfg-row__sub">{[e.device, e.result !== 'ok' ? e.result : null, relativeShort(e.at)].filter(Boolean).join(' · ')}</span>} />)}</Card></Section>;
}
