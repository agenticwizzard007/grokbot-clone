import { ButtonGroup } from '../layout';
import { SettingsMenu } from './SettingsControls';
import { Section, Card, Row } from '../layout';
import { createSettingsCache, settingsRead } from '../../lib/settingsReads';
import { SettingIcon, SettingRow } from './SettingRow';
import { CircleUserRound, MessageCircle, ExternalLink } from 'lucide-react';
import { ConnectedAccounts, type DisplayAccount } from '../ConnectedAccountDetails';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  configApi,
  type MessagingCode,
  type MessagingInvite,
  type MessagingLink,
  type MessagingOwner,
  type MessagingStatus,
  type InkboxWhatsAppInfo,
  type InkboxProfile,
  type SignupMode,
  type VoiceReplies,
  type WaitlistEntry,
} from '../../lib/configApi';
import { api, openPopup } from '../../lib/api';
import { relativeShort } from '../../lib/time';
import { PhoneAuth } from '../PhoneAuth';
import { WhatsAppIcon } from '../WhatsAppIcon';
import { useVersion } from '../../configStore';
import { useStore } from '../../store';
import { ConfirmButton, Segmented, Switch, shortDate } from './ui';
import '../../styles/messaging.css';
import { PlatformSignupSettings } from './PlatformSignupSettings';
import { verifyAccessAccount } from '../../lib/accessApi';
import { useAccessPanel } from './useAccessPanel';

/** Settings → Messaging: run your Bots by iMessage, SMS or WhatsApp through the server's Inkbox line. */

const fmtPhone = (p: string | null | undefined) => (p ? (p.startsWith('+') ? p : `+${p}`) : '');
const ago = (ts: number) => {
  const r = relativeShort(ts);
  return r === 'now' ? 'just now' : /^\d/.test(r) ? `${r} ago` : r.toLowerCase();
};
const statusText: Record<MessagingLink['status'], string> = { connected: 'Connected', pairing: 'Connecting', disconnected: 'Disconnected', logged_out: 'Disconnected', error: 'Error' };


function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  useEffect(() => { if (!done) return; const t = setTimeout(() => setDone(false), 1600); return () => clearTimeout(t); }, [done]);
  return (
    <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => { navigator.clipboard.writeText(text).then(() => setDone(true), () => {}); }}>
      {done ? 'Copied' : label}
    </button>
  );
}

function Note({ note }: { note: { tone: 'ok' | 'error'; text: string } | null }) {
  if (!note) return null;
  return <span className={note.tone === 'error' ? 'cfg-key__err' : 'cfg-key__ok'} role="status">{note.text}</span>;
}

type NoteState = { tone: 'ok' | 'error'; text: string } | null;

export function MessagingSettings() {
  const accountId = useStore(s => s.user?.id);
  return accountId ? <AccountMessagingSettings key={accountId} accountId={accountId} /> : null;
}

function AccountMessagingSettings({ accountId }: { accountId: string }) {
  const version = useVersion('messaging');
  const [status, setSnapshot] = useState<MessagingStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [code, setCode] = useState<MessagingCode | null>(null);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const generation = useRef(0);
  const setStatus = (value: MessagingStatus) => { generation.current++; setSnapshot(value); setError(null); };

  const load = useCallback(() => {
    const request = ++generation.current;
    const current = () => request === generation.current && useStore.getState().user?.id === accountId;
    void configApi.messaging().then(s => { if (current()) { setSnapshot(s); setError(null); } }).catch(e => { if (current()) setError((e as Error).message); });
  }, [accountId]);
  useEffect(() => { load(); return () => { generation.current++; }; }, [load, version]);

  // While a link code is on screen, check every few seconds in case the event is missed.
  useEffect(() => {
    if (!code) return;
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [code, load]);
  const connectedLinks = status?.links.filter(link => link.status === 'connected').map(link => `${link.channel}:${link.phone}`).join(',') ?? '';
  useEffect(() => { if (connectedLinks) setCode(null); }, [connectedLinks]);

  const retry = error && <div className="cfg-error" role="alert">{error} <button type="button" className="cfg-btn cfg-btn--secondary" onClick={load}>Retry messaging status</button></div>;
  if (error && !status) return retry;
  if (!status) return <div className="cfg-empty cfg-empty--flat">Loading</div>;

  return (
    <div className="access-messaging">
      {retry}
      <PhoneSection status={status} setStatus={setStatus} code={code} setCode={setCode} />
      <details className="settings-disclosure"><summary>Learn more</summary><div className="settings-stack">
      <AccountSection />
      {status.links.length > 0 && <>
        <Section title="Preferences"><Card variant="list"><SettingRow icon={MessageCircle} title="Message preferences" sub="Choose which Bots reply and what reaches your phone.">
          <button type="button" className="cfg-btn cfg-btn--secondary" aria-expanded={prefsOpen} onClick={() => setPrefsOpen(value => !value)}>{prefsOpen ? 'Hide preferences' : 'Manage preferences'}</button>
        </SettingRow></Card></Section>
        {prefsOpen && <PrefsSection status={status} setStatus={setStatus} />}
      </>}
      {status.line && <InviteFriendsSection allowance={status.invites.allowance} />}
      {status.line && <CommandsSection />}
      {status.owner && <OwnerSections owner={status.owner} status={status} setStatus={setStatus} version={version} />}
      {!status.owner && <div className="msg-admin msg-platform-signup"><PlatformSignupSettings version={version} /></div>}
      </div></details>
    </div>
  );
}

type SectionProps = { status: MessagingStatus; setStatus: (s: MessagingStatus) => void };

function LinkCodePanel({ code }: { code: MessagingCode }) {
  const text = `LINK ${code.code}`;
  return (
    <div className="msg-connect">
      <img className="msg-qr msg-connect__qr" src={code.qr} alt={code.direct ? 'QR code to text your link code' : 'QR code to open Messages'} width={148} height={148} />
      <div className="settings-stack">
        {!code.direct && <p>Open Messages and send <code>{code.connectCommand}</code>. Send the link code in the new thread.</p>}
        <p><code className="msg-inline-code">{text}</code> · Expires in 15 minutes</p>
        <ButtonGroup stack>
          <a className="cfg-btn cfg-btn--primary" href={code.smsLink}>{code.direct ? 'Text this code to connect' : 'Open Messages'}</a>
          {code.whatsapp?.messageLink && <a className="cfg-btn cfg-btn--whatsapp" href={code.whatsapp.messageLink}><WhatsAppIcon /> Text code on WhatsApp</a>}
          <CopyButton text={text} label="Copy link code" />
        </ButtonGroup>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Your phone

function PhoneSection({ status, setStatus, code, setCode }: SectionProps & { code: MessagingCode | null; setCode: (c: MessagingCode | null) => void }) {
  const [editing, setEditing] = useState(false);
  const [merging, setMerging] = useState(false);
  const [merged, setMerged] = useState(false);
  const googleLogin = useStore(s => s.googleLogin);
  const [disconnect, setDisconnect] = useState<MessagingLink | null>(null);
  const accountId = useStore(s => s.user?.id);
  const current = useAccessPanel(accountId);
  const [busy, setBusy] = useState<'code' | 'test' | null>(null);
  const [note, setNote] = useState<NoteState>(null);
  const canConnectWhatsApp = !!status.line?.whatsapp?.messageLink;
  const whatsappWindow = 'Text us first. Replies are available for 24 hours after your last message.';
  const channels = [['imessage', 'iMessage'], ['sms', 'SMS'], ['whatsapp', 'WhatsApp']] as const;

  const connect = async () => {
    if (!accountId || !current()) return;
    setBusy('code'); setNote(null);
    try {
      await verifyAccessAccount(accountId);
      if (!current()) return;
      const next = await configApi.messagingCode();
      if (current()) setCode(next);
    } catch (e) { if (current()) setNote({ tone: 'error', text: (e as Error).message }); }
    finally { if (current()) setBusy(null); }
  };
  const test = async () => {
    if (!accountId || !current()) return;
    setBusy('test'); setNote(null);
    try {
      await verifyAccessAccount(accountId);
      if (!current()) return;
      await configApi.messagingTest();
      if (current()) setNote({ tone: 'ok', text: 'Test message requested. Check your phone.' });
    } catch (e) { if (current()) setNote({ tone: 'error', text: (e as Error).message }); }
    finally { if (current()) setBusy(null); }
  };
  const unlink = async (l: MessagingLink) => {
    if (!accountId || !current()) return;
    setNote(null);
    try {
      await verifyAccessAccount(accountId);
      if (!current()) return;
      const updated = await configApi.messagingUnlink(l.channel);
      if (current()) setStatus(updated);
    } catch (e) { if (current()) setNote({ tone: 'error', text: (e as Error).message }); }
  };

  return <Section title={status.line ? 'Text your agent' : 'Phone connection'}><Card variant="list">
    {status.line ? <Row leading={<SettingIcon icon={MessageCircle} />} title={fmtPhone(status.line.number)}
      subtitle={status.line.direct ? 'iMessage and SMS' : 'iMessage connection line'}
      trailing={<button type="button" className="cfg-btn cfg-btn--primary" disabled={!!busy} onClick={() => void connect()}>{code ? 'Get a new link code' : 'Get a link code'}</button>} />
      : <Row leading={<SettingIcon icon={MessageCircle} />} title="Phone" subtitle={<><span className="cfg-chip">Not set up</span><div className="cfg-row__sub msg-not-configured">{status.owner ? 'Texting is not set up on this server yet. Configure the texting line below.' : 'Texting is not available yet. You can chat with your Bots here.'}</div></>} />}
    {status.account.phone && <Row title="Verified phone" subtitle={fmtPhone(status.account.phone)} />}
    {channels.map(([channel, label]) => {
      const link = status.links.find(l => l.channel === channel);
      if (!link && (!status.line || (!status.account.phone && channel !== 'whatsapp'))) return null;
      return <Row key={channel} leading={<SettingIcon icon={MessageCircle} />} title={label}
        subtitle={<div className="settings-stack">
          {(link || status.account.phone) && <span className="settings-provider">
            {!status.account.phone && link?.phone && fmtPhone(link.phone)}
            <span className="cfg-chip">{link ? statusText[link.status] : 'Not connected'}</span>
          </span>}
          {channel === 'whatsapp' && <span>{canConnectWhatsApp ? whatsappWindow : 'Unavailable on this server'}</span>}
        </div>}
        trailing={link && link.status !== 'logged_out' && <SettingsMenu disabled={!!busy} items={[
          { label: 'Send a test', onSelect: () => void test() },
          { label: 'Disconnect', danger: true, onSelect: () => setDisconnect(link) },
        ]} />} />;
    })}
    {status.line && <Row title="Phone verification" trailing={<button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setEditing(v => !v)}>Verify by code</button>} />}
    {disconnect && <div className="settings-stack msg-phone-form">
      <p>Disconnect {disconnect.channelName}?</p>
      <ButtonGroup stack>
        <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setDisconnect(null)}>Cancel</button>
        <button type="button" className="cfg-btn cfg-btn--danger" onClick={() => { void unlink(disconnect); setDisconnect(null); }}>Disconnect</button>
      </ButtonGroup>
    </div>}

    {editing && <div className="settings-stack msg-phone-form">
      <PhoneAuth mode="attach" onAttached={s => { setStatus(s); setCode(null); setEditing(false); }} />
      <ButtonGroup stack>
        <button type="button" className="cfg-btn cfg-btn--secondary" disabled={!!busy} onClick={() => void connect()}>Use a link code</button>
        <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setEditing(false)}>Cancel</button>
      </ButtonGroup>
    </div>}
    {code && <LinkCodePanel code={code} />}
    {status.mergeAvailable && <Row title="Have another Swarm account?" trailing={<button type="button" className="cfg-btn cfg-btn--secondary" aria-expanded={merging} onClick={() => setMerging(v => !v)}>Merge accounts</button>} />}
    {merging && <div className="settings-stack msg-phone-form">
      <p>Verify the other account to move its Bots and conversations here. This account keeps its primary Bot. Apps from the other account may need to be reconnected.</p>
      <PhoneAuth mode="attach" merge onAttached={s => { setStatus(s); setMerging(false); setMerged(true); }} />
      {googleLogin && <a className="cfg-btn cfg-btn--secondary" href="/api/auth/google/start?intent=merge">Verify the other account with Google</a>}
    </div>}
    {merged && <p role="status">Accounts merged.</p>}
    {!!status.mergeNotices?.length && <Row title="After your account merge" subtitle={<ul>{status.mergeNotices.map(item => <li key={item}>{item}</li>)}</ul>} />}
    {!!status.reconnectAfterMerge?.length && <Row title="Apps to reconnect after merge" subtitle={status.reconnectAfterMerge.join(', ')} trailing={<a className="cfg-btn cfg-btn--secondary" href="#settings/apps">Open Apps</a>} />}
    {status.links.some(link => link.error) && <p role="alert" className="cfg-error">{status.links.find(link => link.error)?.error}</p>}
    <Note note={note} />
  </Card></Section>;
}

// ---------------------------------------------------------------------------
// Account
const gmailStatusCache = createSettingsCache<Awaited<ReturnType<typeof configApi.connectedApps>>>();
useStore.subscribe((state, previous) => { if (state.user?.id !== previous.user?.id) gmailStatusCache.scope(state.user?.id); });

function AccountSection() {
  const accountId = useStore(s => s.user?.id);
  const current = useAccessPanel(accountId);
  const googleLogin = useStore((s) => s.googleLogin);
  const googleLinked = useStore((s) => s.googleLinked);
  const connectionsVersion = useStore((s) => s.connectionsVersion);
  const setModal = useStore((s) => s.setModal);
  const [busy, setBusy] = useState<'google' | 'gmail' | null>(null);
  const [gmailAccounts, setGmailAccounts] = useState<DisplayAccount[]>([]);
  const [appsConfigured, setAppsConfigured] = useState(false);
  const [gmailConnected, setGmailConnected] = useState<boolean | null>(null);
  const [note, setNote] = useState<NoteState>(null);
  const [gmailError, setGmailError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    gmailStatusCache.scope(accountId);
    const apply = (r: Awaited<ReturnType<typeof configApi.connectedApps>>) => {
      setGmailAccounts(r.connectedApps?.find(a => a.slug === 'gmail')?.accounts ?? []);
      setGmailConnected(r.connected.includes('gmail'));
      setAppsConfigured(r.notConfigured !== true);
    };
    const saved = gmailStatusCache.peek('gmail');
    if (saved) apply(saved);
    else { setGmailConnected(null); setGmailAccounts([]); setAppsConfigured(false); }
    setGmailError(false);
    void gmailStatusCache.refresh('gmail', () => settingsRead(signal => configApi.connectedApps(signal)))
      .then(r => { if (alive && current()) apply(r); })
      .catch(() => { if (alive && current()) setGmailError(true); });
    return () => { alive = false; };
  }, [accountId, current, connectionsVersion, attempt]);

  const connectGoogle = async (e: React.MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    if (busy || !accountId || !current()) return;
    setBusy('google'); setNote(null);
    try {
      await verifyAccessAccount(accountId);
      if (!current()) return;
      window.location.assign('/api/auth/google/start?intent=link');
    } catch (err) { if (current()) setNote({ tone: 'error', text: (err as Error).message }); }
    finally { if (current()) setBusy(null); }
  };
  const connectGmail = async () => {
    if (!accountId || !current()) return;
    if (gmailConnected) { setModal('apps'); return; }
    const popup = openPopup('about:blank');
    setBusy('gmail'); setNote(null);
    try {
      await verifyAccessAccount(accountId);
      if (!current()) { popup?.close(); return; }
      const { redirectUrl } = await api.connect('gmail');
      if (!current()) { popup?.close(); return; }
      if (popup) popup.location.href = redirectUrl; else window.open(redirectUrl, '_blank');
      setNote({ tone: 'ok', text: 'Finish the Google window. Gmail will show as connected here when it completes.' });
    } catch (err) {
      popup?.close();
      if (current()) setNote({ tone: 'error', text: (err as Error).message || 'Couldn\'t start Gmail connection.' });
    } finally {
      if (current()) setBusy(null);
    }
  };
  return (
    <Section title="Sign-in and apps" className="access-messaging__account"><Card variant="list"><SettingRow icon={CircleUserRound} title="Google sign-in on desktop" sub={googleLinked
        ? 'Google sign-in is connected. Use the linked Google account to access these same Bots on web or desktop.'
        : googleLogin
          ? 'Connect Google while signed in to this account to keep the same account and Bots on desktop.'
          : 'Google sign-in is unavailable on this server. You can still sign in with your phone.'}>
        {googleLinked ? <span className="cfg-chip" role="status">Google connected</span> : googleLogin && <a className="cfg-btn cfg-btn--primary" href="/api/auth/google/start?intent=link" aria-disabled={!!busy} onClick={connectGoogle}>
          {busy === 'google' ? 'Opening' : 'Connect Google'}
        </a>}
      </SettingRow><SettingRow icon={MessageCircle} title="Gmail for your Bots" sub={<><ConnectedAccounts accounts={gmailAccounts} />{gmailConnected ? 'Connected for Bots to read and send mail with your approval.' : 'Connect Gmail separately from your phone identity.'}</>}>
          {gmailError ? <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setAttempt(value => value + 1)}>Retry Gmail status</button> : <button type="button" className="cfg-btn cfg-btn--secondary" disabled={!!busy || !appsConfigured || gmailConnected === null} onClick={() => void connectGmail()}>
            {busy === 'gmail' ? 'Opening' : gmailConnected === null ? 'Checking' : gmailConnected ? 'Manage Gmail' : 'Connect Gmail'}
          </button>}
      </SettingRow></Card>{gmailError && <div className="cfg-error" role="alert">Unavailable. Gmail connection status could not be loaded.</div>}{!appsConfigured && gmailConnected !== null && !gmailError && <p className="cfg-field__hint">Connected apps are not available yet. You can keep chatting with your Bots.</p>}<Note note={note} /></Section>
  );
}

// ---------------------------------------------------------------------------
// How it works

function PrefsSection({ status, setStatus }: SectionProps) {
  const accountId = useStore(s => s.user?.id);
  const current = useAccessPanel(accountId);
  const running = useRef(false);
  const bots = useStore((s) => s.bots).filter((b) => b.kind !== 'room');
  const primary = bots.find((b) => b.isPrimary);
  const [note, setNote] = useState<NoteState>(null);
  const patch = async (p: { forward?: 'all' | 'engaged'; activeBotId?: string | null; voiceReplies?: VoiceReplies; ttsVoice?: string | null }) => {
    if (!accountId || running.current || !current()) return;
    running.current = true;
    setNote(null);
    try {
      await verifyAccessAccount(accountId);
      if (!current()) return;
      const updated = await configApi.messagingPrefs(p);
      if (current()) { setStatus(updated); setNote({ tone: 'ok', text: 'Saved.' }); }
    } catch (e) { if (current()) setNote({ tone: 'error', text: (e as Error).message }); }
    finally { running.current = false; }
  };
  const active = status.prefs.activeBot?.id ?? '';
  return (
    <Section  title={<>How it works</>}><Card variant="list" className="cfg-key"><Row className="cfg-key__form" leading={<SettingIcon icon={MessageCircle} />} title={<>Messages go to</>} subtitle={<><div className="cfg-row__sub">Where plain texts go. Start a text with @Name to reach another Bot.</div></>} trailing={<><select className="text-input msg-select" value={active} onChange={(e) => void patch({ activeBotId: e.target.value || null })} aria-label="Messages go to">
            <option value="">{primary ? `${primary.name} (primary)` : 'Primary Bot'}</option>
            {bots.filter((b) => !b.isPrimary).map((b) => <option key={b.id} value={b.id}>{b.name}{b.label ? ` · ${b.label}` : ''}</option>)}
            {status.prefs.activeBot && !bots.some((b) => b.id === status.prefs.activeBot!.id) && <option value={status.prefs.activeBot.id}>{status.prefs.activeBot.name}</option>}
          </select></>} /><Row className="cfg-key__form" leading={<SettingIcon icon={MessageCircle} />} title={<>Send me</>} subtitle={<><div className="cfg-row__sub">Bot replies, approvals and questions that reach your phone.</div></>} trailing={<><Segmented label="Send me" value={status.prefs.forward} onChange={(v) => void patch({ forward: v })}
            options={[{ value: 'all', label: 'Every Bot\'s updates' }, { value: 'engaged', label: 'Only Bots I message by text' }]} /></>} /><VoiceRepliesRow status={status} patch={patch} />{note && <div className="cfg-key__foot"><Note note={note} /></div>}</Card></Section>
  );
}

/** Reply by voice: when Bots also answer with a voice note, in which voice. Text replies always arrive too. */
function VoiceRepliesRow({ status, patch }: { status: MessagingStatus; patch: (p: { voiceReplies?: VoiceReplies; ttsVoice?: string | null }) => Promise<void> }) {
  const bots = useStore((s) => s.bots);
  const primaryVoice = bots.find((b) => b.isPrimary)?.voice ?? 'luna';
  const [playing, setPlaying] = useState(false);
  const [voiceNotice, setVoiceNotice] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const available = !!status.speech?.speech;
  const voices = status.speech?.voices ?? [];
  const play = async () => {
    setErr(null); setVoiceNotice(null); setPlaying(true);
    try {
      const sample = await configApi.voiceSample(status.prefs.ttsVoice ?? primaryVoice);
      if (!sample) { setVoiceNotice('Voice replies are unavailable. Text replies still work.'); setPlaying(false); return; }
      const url = URL.createObjectURL(sample);
      const audio = new Audio(url);
      audio.onended = () => { URL.revokeObjectURL(url); setPlaying(false); };
      await audio.play();
    } catch (e) { setErr((e as Error).message); setPlaying(false); }
  };
  return (
    <Row className="cfg-key__form msg-voice" leading={<SettingIcon icon={MessageCircle} />} title={<>Reply by voice</>} subtitle={<><div className="cfg-row__sub">
          {available ? `Bots also answer with a voice note on iMessage (speech by ${status.speech.speech === 'xai' ? 'platform voice' : status.speech.speech === 'openrouter' ? 'OpenRouter' : 'custom provider'}). Text it /voice to change this from your phone.` : status.owner ? 'Enable a voice provider to use voice replies.' : 'Voice replies are not available yet. Your Bots can still reply with text.'}
          {voiceNotice && <span role="status"> {voiceNotice}</span>}
          {err && <span className="msg-voice__err"> {err}</span>}
        </div></>} trailing={<><div className="msg-voice__controls">
        <Segmented label="Reply by voice" value={status.prefs.voiceReplies} onChange={(v) => void patch({ voiceReplies: v })}
          options={[{ value: 'off', label: 'Off' }, { value: 'voice-in', label: 'When I send a voice note' }, { value: 'always', label: 'Always' }]} />
        {voices.length > 0 && (
          <div className="msg-voice__pick">
            <select className="text-input msg-select" value={status.prefs.ttsVoice ?? ''} onChange={(e) => void patch({ ttsVoice: e.target.value || null })} aria-label="Voice" disabled={!available}>
              <option value="">Each Bot's own voice</option>
              {voices.map((v) => <option key={v} value={v}>{v.charAt(0).toUpperCase() + v.slice(1)}</option>)}
            </select>
            <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => void play()} disabled={!available || playing}>{playing ? 'Playing' : '▶ Preview'}</button>
          </div>
        )}
      </div></>} />
  );
}

// ---------------------------------------------------------------------------
// Invite friends

function InviteFriendsSection({ allowance }: { allowance: number }) {
  const [invite, setInvite] = useState<{ url: string; remaining: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const get = async () => {
    setBusy(true); setErr(null);
    try { setInvite(await configApi.messagingMyInvite()); } catch (e) { setErr((e as Error).message); }
    finally { setBusy(false); }
  };
  return (
    <Section  title={<>Invite friends</>}><Card variant="list" className="cfg-key"><Row  leading={<SettingIcon icon={ExternalLink} />} title={<>Share Swarm</>} subtitle={<><div className="cfg-row__sub">{allowance > 0 ? `Friends get their own Bots by text. You can invite ${allowance} ${allowance === 1 ? 'person' : 'people'}.` : 'Invites are turned off on this server.'}</div></>} trailing={<>{allowance > 0 && !invite && <button type="button" className="cfg-btn cfg-btn--primary" disabled={busy} onClick={() => void get()}>{busy ? 'Getting' : 'Get my invite link'}</button>}</>} />{invite && (
          <div className="cfg-pair">
            <div className="cfg-pair__cmd"><code className="cfg-pair__code">{invite.url}</code><CopyButton text={invite.url} /></div>
            <div className="cfg-field__hint">{invite.remaining} {invite.remaining === 1 ? 'invite' : 'invites'} left.</div>
          </div>
        )}{err && <div className="cfg-error cfg-error--inset">{err}</div>}</Card></Section>
  );
}

// ---------------------------------------------------------------------------
// In your texts

const COMMANDS: [ReactNode, string][] = [
  ['Just type', 'Goes to your active Bot'],
  [<><code>@Name</code> </>, 'Talk to a specific Bot'],
  ['Reply to a message', 'Goes to the Bot that sent it'],
  [<><code>yes K7P2</code> / <code>no K7P2</code>, or 👍 / 👎 on it</>, 'Answer an approval'],
  [<><code>1</code> / <code>2</code> / <code>3</code></>, 'Answer a Bot\'s question'],
  ['Voice note or photo', 'Bots hear and see them'],
  [<><code>/bots</code> <code>/status</code> <code>/tasks</code></>, 'Your Bots, what they\'re doing, their tasks'],
  [<><code>/use Name</code></>, 'Make a Bot your active Bot'],
  [<><code>/stop</code> <code>/new</code></>, 'Stop the Bot, or start a fresh conversation'],
  [<><code>/apps</code> <code>/connect gmail</code></>, 'See and connect apps'],
  [<><code>/activate Name</code></>, 'Finish setting up a new Bot'],
  [<code>/invite</code>, 'Get an invite link for a friend'],
  [<code>/web</code>, 'Get a link that signs you in here'],
  [<code>/me</code>, 'Your account'],
  [<code>/computer</code>, "Your Bots' computer"],
  [<code>/delete</code>, 'Delete your account'],
];

function CommandsSection() {
  return (
    <Section  title={<>In your texts</>}><Card variant="list" ><dl className="msg-commands">
          {COMMANDS.map(([what, does], i) => (
            <div key={i} className="msg-commands__row"><dt>{what}</dt><dd>{does}</dd></div>
          ))}
        </dl></Card></Section>
  );
}

// ---------------------------------------------------------------------------
// Owner only

function OwnerSections({ owner, status, setStatus, version }: SectionProps & { owner: MessagingOwner; version: number }) {
  return (
    <div className="msg-admin">
      <div className="msg-owner-divider"><span>Server owner</span></div>
      <InkboxSection owner={owner} status={status} setStatus={setStatus} />
      {owner.inkbox.configured && <WhatsAppSection owner={owner} />}
      {owner.inkbox.configured && <ContactCardSection />}
      <SignupSection owner={owner} setStatus={setStatus} />
      <InvitesSection version={version} />
      <WaitlistSection version={version} />
    </div>
  );
}

function InkboxSection({ owner, status, setStatus }: SectionProps & { owner: MessagingOwner }) {
  const ink = owner.inkbox;
  const [key, setKey] = useState('');
  const [handle, setHandle] = useState(ink.handle);
  const [withPhone, setWithPhone] = useState(false);
  const [busy, setBusy] = useState<'key' | 'setup' | null>(null);
  const [note, setNote] = useState<NoteState>(null);
  const [setupError, setSetupError] = useState<string | null>(null);
  useEffect(() => { setHandle(ink.handle); }, [ink.handle]);

  const saveKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!key.trim()) { setNote({ tone: 'error', text: 'Paste your Inkbox admin key first.' }); return; }
    setBusy('key'); setNote(null);
    try { setStatus(await configApi.inkboxSaveKey(key.trim())); setKey(''); setNote({ tone: 'ok', text: 'Verified and saved.' }); }
    catch (err) { setNote({ tone: 'error', text: (err as Error).message }); }
    finally { setBusy(null); }
  };
  const setup = async (rotateSigningKey = false) => {
    setBusy('setup'); setSetupError(null); setNote(null);
    try {
      const { setup: r, ...s } = await configApi.inkboxSetup({ handle: handle.trim() || undefined, withPhone, ...(rotateSigningKey ? { rotateSigningKey: true } : {}) });
      setStatus(s as MessagingStatus);
      if (r.step !== 'done') setSetupError(r.error ?? `Setup stopped at the ${r.step} step.`);
      else setNote({ tone: 'ok', text: 'Your line is ready.' });
    } catch (err) { setSetupError((err as Error).message); }
    finally { setBusy(null); }
  };
  const forget = async () => {
    setNote(null);
    try { setStatus(await configApi.inkboxForget()); } catch (err) { setNote({ tone: 'error', text: (err as Error).message }); }
  };
  const localWebhook = /^http:\/\/(localhost|127\.0\.0\.1)/.test(ink.webhookUrl);
  const inbox = ink.inbox.filter((r) => r.n > 0);

  return (
    <Section title="Inkbox line"><Card variant="list"><Row leading={<SettingIcon icon={MessageCircle} />} title={<>Texting line · {ink.configured ? 'Set up' : ink.adminKeySet ? 'Key saved, line not set up' : 'Not set up'}</>} subtitle={<div className="cfg-row__sub">One line for everyone on this server. People text it to reach their own Bots.</div>} trailing={(ink.configured || ink.adminKeySet) && <ConfirmButton className="cfg-btn cfg-btn--secondary" confirmLabel="Forget line" onConfirm={forget}>Forget line</ConfirmButton>} />{ink.configured && (
          <div className="msg-facts">
            <Fact k="Handle">{ink.handle}</Fact>
            {status.line && <Fact k="Number">{status.line.number}</Fact>}
            {status.line && <Fact k="Connect command"><code className="msg-inline-code">{status.line.connectCommand}</code></Fact>}
            <Fact k="SMS">{ink.sms ? 'On' : 'Off (iMessage only)'}</Fact>
            <Fact k="WhatsApp">{ink.whatsapp ? `${ink.whatsapp.enabled ? 'On' : 'Off'}${ink.whatsapp.status ? ` · ${ink.whatsapp.status}` : ''}` : 'Unavailable'}</Fact>
            <Fact k="Inbox">{inbox.length ? inbox.map((r) => `${r.n} ${r.status}`).join(' · ') : 'Empty'}</Fact>
          </div>
        )}<form className="msg-key-form" onSubmit={saveKey}>
          <input className="text-input cfg-key__input" type="password" autoComplete="off" spellCheck={false} placeholder={ink.adminKeySet ? 'Paste a new admin key to replace it' : 'Inkbox admin key'} value={key} onChange={(e) => setKey(e.target.value)} aria-label="Inkbox admin key" />
          <button type="submit" className="cfg-btn cfg-btn--primary" disabled={!!busy}>{busy === 'key' ? 'Verifying' : 'Verify and save'}</button>
        </form>{ink.adminKeySet && !ink.configured && (
          <div className="msg-setup">
            <div className="cfg-field"><SettingIcon icon={MessageCircle} />
              <label className="cfg-field__label" htmlFor="inkbox-handle">Handle</label>
              <input id="inkbox-handle" className="text-input msg-input" value={handle} onChange={(e) => setHandle(e.target.value)} spellCheck={false} />
              <div className="cfg-field__hint">The name of this server's Inkbox identity.</div>
            </div>
            <Row leading={<SettingIcon icon={MessageCircle} />} title="Also get a phone number for SMS" subtitle={<div className="cfg-row__sub">Without one, the line works over iMessage only.</div>} trailing={<Switch on={withPhone} onChange={setWithPhone} label="Also get a phone number for SMS" />} />
            <div><button type="button" className="cfg-btn cfg-btn--primary" disabled={!!busy} onClick={() => void setup()}>{busy === 'setup' ? 'Setting up' : 'Set up line'}</button></div>
            {setupError && (
              <div className="cfg-error">
                {setupError}
                {/signing key/i.test(setupError) && (
                  <div className="msg-error-action"><button type="button" className="cfg-btn cfg-btn--secondary" disabled={!!busy} onClick={() => void setup(true)}>Replace signing key</button></div>
                )}
              </div>
            )}
          </div>
        )}{(ink.adminKeySet || localWebhook) && (
          <div className="cfg-pair">
            <div className="cfg-pair__step">Webhook URL{ink.configured ? '' : ' (registered with Inkbox when you set up the line)'}</div>
            <div className="cfg-pair__cmd"><code className="cfg-pair__code">{ink.webhookUrl}</code><CopyButton text={ink.webhookUrl} /></div>
            {localWebhook && <div className="msg-warn">This address is only reachable from this machine, so Inkbox can't deliver texts to it. Set SERVER_URL to this server's public HTTPS address (for example a tunnel) and set the line up again.</div>}
          </div>
        )}<div className="cfg-key__foot">{note ? <Note note={note} /> : <a href="https://inkbox.ai" target="_blank" rel="noreferrer">Get a key at inkbox.ai</a>}</div></Card></Section>
  );
}

function WhatsAppSection({ owner }: { owner: MessagingOwner }) {
  const [info, setInfo] = useState<InkboxWhatsAppInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<NoteState>(null);
  const load = useCallback(async () => {
    setBusy(true); setNote(null);
    try { setInfo(await configApi.inkboxWhatsApp()); }
    catch (err) { setNote({ tone: 'error', text: (err as Error).message }); }
    finally { setBusy(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const wa = info?.status ?? owner.inkbox.whatsapp;
  const onb = info?.onboarding ?? null;
  const ready = onb?.ready && !!onb.messageLink;

  return (
    <Section  title={<>WhatsApp</>}><Card variant="list" ><Row  leading={<SettingIcon icon={MessageCircle} />} title={<>WhatsApp · {wa?.enabled ? 'Ready to test' : wa ? 'Not ready yet' : 'Not enabled'}</>} subtitle={<><div className="cfg-row__sub">Dedicated WhatsApp runs through the same Inkbox identity and webhook as iMessage.</div></>} trailing={<><button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => void load()}>{busy ? 'Checking...' : 'Refresh'}</button></>} /><div className="msg-facts">
          <Fact k="Status">{wa?.status || (wa ? 'unknown' : 'Unavailable')}</Fact>
          <Fact k="Number">{wa?.number ? fmtPhone(wa.number) : 'Not assigned'}</Fact>
          <Fact k="Webhook">Subscribed after Set up line</Fact>
        </div>{ready ? (
          <div className="cfg-pair">
            <div className="cfg-pair__step">Scan this QR code or open the link, then send the prefilled WhatsApp message.</div>
            <div className="msg-whatsapp-test">
              {onb.messageQrPngDataUrl && <img className="msg-qr" src={onb.messageQrPngDataUrl} alt="WhatsApp QR code for Swarm" width={148} height={148} />}
              <div className="msg-whatsapp-test__links">
                <a className="cfg-btn cfg-btn--whatsapp" href={onb.messageLink!} target="_blank" rel="noreferrer"><WhatsAppIcon /> Open WhatsApp</a>
                <CopyButton text={onb.messageLink!} label="Copy link" />
                {onb.messageText && <div className="cfg-field__hint">Prefilled message: <code className="msg-inline-code">{onb.messageText}</code></div>}
              </div>
            </div>
          </div>
        ) : (
          <p className="msg-warn">Enable Dedicated WhatsApp for this Inkbox identity, then rerun Set up line so the webhook has the WhatsApp event subscriptions.</p>
        )}{note && <div className="cfg-key__foot"><Note note={note} /></div>}</Card></Section>
  );
}

/** The line's contact card: what people see when they connect (name, a line under Notes, and the photo). */
function ContactCardSection() {
  const [profile, setProfile] = useState<InkboxProfile | null>(null);
  const [name, setName] = useState('');
  const [about, setAbout] = useState('');
  const [busy, setBusy] = useState<'save' | 'photo' | null>(null);
  const [note, setNote] = useState<NoteState>(null);
  const [v, setV] = useState(0);
  const apply = (p: InkboxProfile) => { setProfile(p); setName(p.displayName ?? ''); setAbout(p.description ?? ''); setV((x) => x + 1); };
  useEffect(() => { configApi.inkboxProfile().then(apply).catch((e) => setNote({ tone: 'error', text: (e as Error).message })); }, []);
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy('save'); setNote(null);
    try { apply(await configApi.inkboxSaveProfile({ displayName: name, description: about })); setNote({ tone: 'ok', text: 'Saved. New connections get the updated card.' }); }
    catch (err) { setNote({ tone: 'error', text: (err as Error).message }); }
    finally { setBusy(null); }
  };
  const upload = async (file: File | undefined) => {
    if (!file) return;
    setBusy('photo'); setNote(null);
    try { apply(await configApi.inkboxUploadAvatar(file)); setNote({ tone: 'ok', text: 'Photo updated.' }); }
    catch (err) { setNote({ tone: 'error', text: (err as Error).message }); }
    finally { setBusy(null); }
  };
  const removePhoto = async () => {
    try { apply(await configApi.inkboxDeleteAvatar()); } catch (err) { setNote({ tone: 'error', text: (err as Error).message }); }
  };
  return (
    <Section title="Contact card"><Card className="msg-contact-card"><div className="msg-card">
          <div className="msg-card__photo">
            {profile?.hasAvatar ? <img src={`/api/messaging/inkbox/avatar?v=${v}`} alt="Line photo" width={88} height={88} /> : <div className="msg-card__ph" aria-hidden>{(name || 'G').charAt(0).toUpperCase()}</div>}
            <label className="cfg-btn cfg-btn--secondary msg-card__upload">
              {busy === 'photo' ? 'Uploading' : profile?.hasAvatar ? 'Change photo' : 'Add photo'}
              <input type="file" accept="image/*" hidden disabled={!!busy} onChange={(e) => { void upload(e.target.files?.[0]); e.target.value = ''; }} />
            </label>
            {profile?.hasAvatar && <button type="button" className="phone-auth__link" onClick={() => void removePhoto()}>Remove</button>}
          </div>
          <form className="msg-card__fields" onSubmit={save}>
            <div className="cfg-field">
              <label className="cfg-field__label" htmlFor="line-name">Name</label>
              <input id="line-name" className="text-input" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} placeholder="Swarm" />
            </div>
            <div className="cfg-field">
              <label className="cfg-field__label" htmlFor="line-about">Notes on the card</label>
              <input id="line-about" className="text-input" maxLength={300} value={about} onChange={(e) => setAbout(e.target.value)} placeholder="Your team of AI Bots. Text to get things done." />
            </div>
            <div><button type="submit" className="cfg-btn cfg-btn--primary" disabled={!!busy || !profile}>{busy === 'save' ? 'Saving' : 'Save'}</button></div>
            <div className="cfg-field__hint">People get this card when they connect, and can save it as a contact. Inkbox crops photos to a square. Changes apply to new connections; people who saved the old card keep it.</div>
          </form>
        </div>{note && <div className="cfg-key__foot"><Note note={note} /></div>}</Card></Section>
  );
}

function Fact({ k, children }: { k: string; children: ReactNode }) {
  return <div className="msg-facts__row"><span className="msg-facts__k">{k}</span><span className="msg-facts__v">{children}</span></div>;
}

function SignupSection({ owner, setStatus }: { owner: MessagingOwner; setStatus: (s: MessagingStatus) => void }) {
  const su = owner.signup;
  const [vals, setVals] = useState({ signupsPerDay: String(su.signupsPerDay), dailyTurns: String(su.dailyTurns), memberInvites: String(su.memberInvites) });
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<NoteState>(null);
  useEffect(() => { setVals({ signupsPerDay: String(su.signupsPerDay), dailyTurns: String(su.dailyTurns), memberInvites: String(su.memberInvites) }); }, [su.signupsPerDay, su.dailyTurns, su.memberInvites]);
  const put = async (p: Parameters<typeof configApi.messagingSignup>[0]) => {
    setBusy(true); setNote(null);
    try { setStatus(await configApi.messagingSignup(p)); setNote({ tone: 'ok', text: 'Saved.' }); }
    catch (e) { setNote({ tone: 'error', text: (e as Error).message }); }
    finally { setBusy(false); }
  };
  const save = (e: React.FormEvent) => {
    e.preventDefault();
    const n = (s: string) => Number(s);
    const bad = Object.values(vals).some((v) => v.trim() === '' || !Number.isInteger(n(v)) || n(v) < 0);
    if (bad) { setNote({ tone: 'error', text: 'Use whole numbers, 0 or more.' }); return; }
    void put({ signupsPerDay: n(vals.signupsPerDay), dailyTurns: n(vals.dailyTurns), memberInvites: n(vals.memberInvites) });
  };
  const num = (key: keyof typeof vals, label: string, hint: string) => (
    <label className="cfg-field msg-num"><SettingIcon icon={MessageCircle} />
      <span className="cfg-field__label">{label}</span>
      <input className="text-input" type="number" min={0} step={1} inputMode="numeric" value={vals[key]} onChange={(e) => setVals((v) => ({ ...v, [key]: e.target.value }))} />
      <span className="cfg-field__hint">{hint}</span>
    </label>
  );
  return (
    <Section title="Sign-up by text"><Card variant="list"><Row leading={<SettingIcon icon={MessageCircle} />} title="Who can sign up" subtitle={<div className="cfg-row__sub">{su.mode === 'invite' ? 'New numbers need an invite link, or join the waitlist for you to approve.' : su.mode === 'open' ? 'Anyone who texts the line gets an account, up to the daily limit.' : 'Nobody new can sign up by text.'}</div>} trailing={<><Segmented<SignupMode> label="Who can sign up" value={su.mode} onChange={(mode) => void put({ mode })}
            options={[{ value: 'invite', label: 'Invites + waitlist' }, { value: 'open', label: 'Open' }, { value: 'closed', label: 'Closed' }]} /></>} /><form className="msg-nums" onSubmit={save}>
          {num('signupsPerDay', 'Sign-ups per day', 'New text accounts a day, all together.')}
          {num('dailyTurns', 'Messages per day', 'Per text account. 0 = no limit.')}
          {num('memberInvites', 'Invites per member', 'Links each person can share.')}
          <div className="msg-nums__save"><button type="submit" className="cfg-btn cfg-btn--primary" disabled={busy}>{busy ? 'Saving' : 'Save'}</button></div>
        </form>{note && <div className="cfg-key__foot"><Note note={note} /></div>}</Card></Section>
  );
}

function InvitesSection({ version }: { version: number }) {
  const [invites, setInvites] = useState<MessagingInvite[] | null>(null);
  const [qrs, setQrs] = useState<Record<string, string>>({});
  const [showQr, setShowQr] = useState<string | null>(null);
  const [form, setForm] = useState({ maxUses: '1', days: '7', note: '' });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => { configApi.invites().then((r) => setInvites(r.invites)).catch((e) => setErr((e as Error).message)); }, []);
  useEffect(() => { load(); }, [load, version]);

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    const maxUses = Number(form.maxUses);
    const days = form.days.trim() === '' ? null : Number(form.days);
    if (!Number.isInteger(maxUses) || maxUses < 1) { setErr('Uses must be a whole number, 1 or more.'); return; }
    if (days !== null && (!Number.isFinite(days) || days <= 0)) { setErr('Leave “expires” empty for never, or enter a number of days.'); return; }
    setBusy(true); setErr(null);
    try {
      const { invite } = await configApi.createInvite({ maxUses, expiresInDays: days, note: form.note.trim() || undefined });
      setQrs((q) => ({ ...q, [invite.code]: invite.qr }));
      setShowQr(invite.code);
      setForm((f) => ({ ...f, note: '' }));
      load();
    } catch (e2) { setErr((e2 as Error).message); }
    finally { setBusy(false); }
  };
  const revoke = async (code: string) => {
    try { await configApi.revokeInvite(code); load(); } catch (e) { setErr((e as Error).message); }
  };
  const list = (invites ?? []).filter((i) => !i.revoked);

  return (
    <Section title="Invite links"><Card variant="list"><form className="msg-invite-form" onSubmit={create}>
          <label className="cfg-field"><SettingIcon icon={MessageCircle} /><span className="cfg-field__label">Uses</span><input className="text-input" type="number" min={1} value={form.maxUses} onChange={(e) => setForm({ ...form, maxUses: e.target.value })} /></label>
          <label className="cfg-field"><SettingIcon icon={MessageCircle} /><span className="cfg-field__label">Expires in days</span><input className="text-input" type="number" min={1} placeholder="Never" value={form.days} onChange={(e) => setForm({ ...form, days: e.target.value })} /></label>
          <label className="cfg-field"><SettingIcon icon={MessageCircle} /><span className="cfg-field__label">Note</span><input className="text-input" placeholder="Who it's for (optional)" value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} /></label>
          <button type="submit" className="cfg-btn cfg-btn--primary" disabled={busy}>{busy ? 'Creating' : 'Create link'}</button>
        </form>{err && <div className="cfg-error cfg-error--inset">{err}</div>}{!invites ? <div className="cfg-empty cfg-empty--flat">Loading</div> : list.length === 0 ? (
          <div className="cfg-empty cfg-empty--flat">No invite links yet.</div>
        ) : list.map((i) => {
          const expired = i.expiresAt !== null && i.expiresAt < Date.now();
          const used = i.uses >= i.maxUses;
          return (
            <div key={i.code} className="msg-invite">
              <Row  leading={<SettingIcon icon={MessageCircle} />} title={<>{i.url}</>} subtitle={<><div className="cfg-row__sub">
                    {i.uses}/{i.maxUses} used
                    {i.expiresAt ? (expired ? ' · expired' : ` · expires ${shortDate(i.expiresAt)}`) : ' · never expires'}
                    {i.createdByName ? ` · by ${i.createdByName}` : ''}
                    {i.note ? ` · ${i.note}` : ''}
                    {used && !expired ? ' · used up' : ''}
                  </div></>} trailing={<><CopyButton text={i.url} />{qrs[i.code] && <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setShowQr(showQr === i.code ? null : i.code)}>{showQr === i.code ? 'Hide QR' : 'QR'}</button>}<ConfirmButton className="cfg-btn cfg-btn--ghost-danger" confirmLabel="Revoke link" onConfirm={() => revoke(i.code)}>Revoke</ConfirmButton></>} />
              {showQr === i.code && qrs[i.code] && <div className="msg-invite__qr"><img className="msg-qr" src={qrs[i.code]} alt={`QR code for ${i.url}`} width={148} height={148} /></div>}
            </div>
          );
        })}</Card></Section>
  );
}

function WaitlistSection({ version }: { version: number }) {
  const [rows, setRows] = useState<WaitlistEntry[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(() => { configApi.waitlist().then((r) => setRows(r.waitlist)).catch((e) => setErr((e as Error).message)); }, []);
  useEffect(() => { load(); }, [load, version]);
  const decide = async (phone: string, yes: boolean) => {
    setBusy(phone); setErr(null);
    try { yes ? await configApi.approveWaitlist(phone) : await configApi.declineWaitlist(phone); load(); }
    catch (e) { setErr((e as Error).message); }
    finally { setBusy(null); }
  };
  const visible = (rows ?? []).filter((r) => r.status !== 'deleted');
  return (
    <Section  title={<>Waitlist</>}><Card variant="list" >{err && <div className="cfg-error cfg-error--inset">{err}</div>}{!rows ? <div className="cfg-empty cfg-empty--flat">Loading</div> : visible.length === 0 ? (
          <div className="cfg-empty cfg-empty--flat">Nobody is waiting. People who text the line without an invite show up here.</div>
        ) : (
          visible.map(r => <Row key={r.phone} className="msg-waitlist-row"
            title={<span className="settings-inline">{r.name || 'Unknown'}<span className={`cfg-chip${r.status === 'pending' ? ' cfg-chip--warn' : ' cfg-chip--muted'}`}>{r.status[0].toUpperCase() + r.status.slice(1)}</span></span>}
            subtitle={<span className="msg-waitlist-details">
              <span>{fmtPhone(r.phone)} · {r.channel === 'imessage' ? 'iMessage' : r.channel === 'sms' ? 'SMS' : r.channel}</span>
              <span>{r.firstMessage || 'No first message'}</span>
              <span>{ago(r.createdAt)}</span>
            </span>}
            trailing={r.status === 'pending' && <ButtonGroup stack>
              <button type="button" className="cfg-btn cfg-btn--primary" disabled={busy === r.phone} onClick={() => void decide(r.phone, true)}>Approve</button>
              <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy === r.phone} onClick={() => void decide(r.phone, false)}>Decline</button>
            </ButtonGroup>}
          />)
        )}</Card></Section>
  );
}
