import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { computersApi } from '../../lib/computersApi';
import '../../styles/computers.css';
import { AppWindow, Bot as BotIcon, Globe, Keyboard, Laptop, Link2, OctagonX, Terminal } from 'lucide-react';
import { Section, Card, Row, ButtonGroup } from '../layout';
import { SettingIcon } from '../config/SettingRow';
import { Segmented, Switch } from '../config/ui';
import { relativeShort } from '../../lib/time';
import { useStore } from '../../store';
import { usePageVisible } from '../../lib/usePageVisible';
import { AUDIT_LABEL, MacError, macApi, thisDeviceName, isPhoneLike, type AuditEntry, type MacBot, type MacCli, type MacStatus } from '../../lib/macApi';
import { MacScreen, type ScreenMode } from './MacScreen';
import '../../styles/mac-control.css';

const SPECIAL_KEYS: { label: string; keys: string }[] = [
  { label: 'Return', keys: 'Return' }, { label: 'Tab', keys: 'Tab' }, { label: 'Esc', keys: 'Escape' }, { label: 'Delete', keys: 'BackSpace' },
  { label: '←', keys: 'Left' }, { label: '→', keys: 'Right' }, { label: '↑', keys: 'Up' }, { label: '↓', keys: 'Down' },
  { label: 'Cmd+Space', keys: 'cmd+space' }, { label: 'Cmd+Tab', keys: 'cmd+Tab' }, { label: 'Cmd+C', keys: 'cmd+c' }, { label: 'Cmd+V', keys: 'cmd+v' },
];
const message = (e: unknown) => e instanceof Error ? e.message : 'Something went wrong.';

/** The phone's "Your Mac" section: status, live screen and take over, apps and pages, agent runs, the Mac's CLI plans, Stop. */
export function MacControlSection() {
  const accountId = useStore(s => s.user?.id);
  return accountId ? <MacControl key={accountId} /> : null;
}

function MacControl() {
  const [status, setStatus] = useState<MacStatus | null>(null);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const visible = usePageVisible();
  const load = useCallback(() => macApi.status().then(s => { setStatus(s); setError(''); if (s.linked) try { localStorage.setItem('swarm.macLinked', '1'); } catch { /* private mode */ } }).catch(e => setError(message(e))), []);
  useEffect(() => {
    if (!visible) return;
    void load();
    const timer = setInterval(() => void load(), 5000);
    return () => clearInterval(timer);
  }, [load, visible]);

  if (!status) return <Section title="Your Mac"><Card variant="list">{error ? <Row role="alert" title="Couldn't load your Mac" subtitle={error} trailing={<button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => void load()}>Retry</button>} /> : <Row title={<span role="status">Loading</span>} />}</Card></Section>;
  if (!status.linked) return <NotLinked status={status} onLinked={load} />;
  return <Linked status={status} reload={load} note={note} setNote={setNote} />;
}

function NotLinked({ status, onLinked }: { status: MacStatus; onLinked: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const [name, setName] = useState(thisDeviceName());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pair = async () => {
    setBusy(true); setError('');
    try { await macApi.pairThisDevice(name, isPhoneLike() ? 'phone' : 'web'); onLinked(); }
    catch (e) { setError(message(e)); }
    finally { setBusy(false); }
  };
  return <>
    <Section title="Your Mac">
      <Card variant="list">
        <Row leading={<SettingIcon icon={Laptop} />} title={status.mac.name ?? 'Your Mac'} subtitle={<span className="cfg-row__sub">{status.mac.online ? 'Online' : status.mac.paired ? 'Offline' : 'No Mac connected yet'}</span>} />
      </Card>
      <div className="cfg-field__hint">Link this device to see and control your Mac, open apps and pages, and run agents on it with the Mac's Claude Code or Codex plan.</div>
    </Section>
    <Section title="Link this device">
      <Card variant="list">
        <Row leading={<SettingIcon icon={Link2} />} title="Link with a code" subtitle={<span className="cfg-row__sub">On your Mac, open Swarm, Settings, Phone. Scan the code or type it here.</span>} trailing={<a className="cfg-btn cfg-btn--primary" href="/link">Link</a>} />
        {!confirming ? <Row leading={<SettingIcon icon={Laptop} />} title="Use this device without a code" subtitle={<span className="cfg-row__sub">You are signed in to the same account as your Mac.</span>} trailing={<button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setConfirming(true)}>Set up</button>} />
          : <div className="mac-confirm">
            <p><strong>Allow this device to control your Mac?</strong> It will see your Mac's screen and can click, type and open apps. You can unlink it any time, from here, the Mac or the web.</p>
            <label className="mac-field"><span>Device name</span><input className="text-input" value={name} maxLength={60} onChange={e => setName(e.target.value)} /></label>
            <ButtonGroup><button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => setConfirming(false)}>Cancel</button><button type="button" className="cfg-btn cfg-btn--primary" disabled={busy || !name.trim()} onClick={() => void pair()}>Allow</button></ButtonGroup>
          </div>}
      </Card>
      {error && <p className="cfg-error" role="alert">{error}</p>}
    </Section>
  </>;
}

function Linked({ status, reload, note, setNote }: { status: MacStatus; reload: () => void; note: string; setNote: (v: string) => void }) {
  const [mode, setMode] = useState<ScreenMode>('watch');
  const [keyboard, setKeyboard] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [viewport, setViewport] = useState<{ height: number; top: number }>();
  useEffect(() => {
    if (!fullscreen || !window.visualViewport) return;
    const view = window.visualViewport;
    const resize = () => setViewport({ height: view.height, top: view.offsetTop });
    resize(); view.addEventListener('resize', resize); view.addEventListener('scroll', resize);
    return () => { view.removeEventListener('resize', resize); view.removeEventListener('scroll', resize); };
  }, [fullscreen]);
  const [handingBack, setHandingBack] = useState(false);
  const [stopping, setStopping] = useState(false);
  const { mac } = status;
  const stopped = !!mac.stopped;
  const usable = mac.online && !stopped && mac.remoteControl !== false;
  useEffect(() => { if (!usable) { setMode('watch'); setKeyboard(false); } }, [usable]);
  const act = async (fn: () => Promise<unknown>, done?: string) => {
    setNote('');
    try { await fn(); if (done) setNote(done); }
    catch (e) {
      if (e instanceof MacError && (e.macCode === 'mac_stopped' || e.macCode === 'mac_offline' || e.macCode === 'device_revoked' || e.macCode === 'remote_off')) reload();
      setNote(message(e));
    }
  };
  const stop = async () => {
    setStopping(true); setMode('watch');
    await act(() => macApi.stop(), 'Stopped. Nothing runs on your Mac until you connect again on the Mac.');
    setStopping(false); reload();
  };
  const done = async () => {
    setMode('watch'); setKeyboard(false); setHandingBack(true);
    await act(async () => { const result = await macApi.takeoverDone(); setNote(result.resumed.length ? `Resumed ${result.resumed.map(bot => bot.name).join(', ')}.` : 'Control is back with your agents.'); });
    setHandingBack(false);
  };
  const ratio = mac.width && mac.height ? `${mac.width} / ${mac.height}` : '16 / 10';
  const screen = (<div className={fullscreen ? 'viewer mac-fullscreen' : undefined} style={fullscreen && viewport ? { height: viewport.height, top: viewport.top } : undefined} role={fullscreen ? 'dialog' : undefined} aria-modal={fullscreen || undefined} aria-label={fullscreen ? 'Your Mac screen' : undefined}>
      <div className="mac-screen-frame" style={{ aspectRatio: ratio }}>
        <MacScreen mode={usable ? mode : 'watch'} online={usable} unavailableText={stopped ? 'Control was stopped on your Mac.' : mac.remoteControl === false ? 'Remote control is off on your Mac.' : undefined} />
      </div>
      <div className="mac-screen-bar"><button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setFullscreen(!fullscreen)}>{fullscreen ? 'Close fullscreen' : 'Fullscreen'}</button>
        {mode === 'watch'
          ? <button type="button" className="cfg-btn cfg-btn--primary" disabled={!usable} onClick={() => setMode('control')}>Take over</button>
          : <button type="button" className="cfg-btn cfg-btn--secondary" disabled={handingBack} onClick={() => void done()}>I'm done</button>}
        <button type="button" className="cfg-btn cfg-btn--secondary" disabled={!usable || mode !== 'control'} aria-pressed={keyboard} onClick={() => setKeyboard(v => !v)}><Keyboard size={16} aria-hidden /> Keyboard</button>
        {fullscreen && <button type="button" className="cfg-btn cfg-btn--danger" disabled={stopping} onClick={() => void stop()}>Stop Mac</button>}
      </div>
      {mode === 'control' && <div className="cfg-field__hint">Tap to click, drag to move, two fingers to scroll.</div>}
      {keyboard && mode === 'control' && <KeyboardPanel send={(input) => act(() => macApi.input(input))} />}
    </div>);
  return <div className="mac-control">
    <Section title="Your Mac">
      <Card variant="list">
        <Row leading={<SettingIcon icon={Laptop} />} title={<span className="settings-provider">{mac.name ?? 'Your Mac'} <span className={`cfg-chip mac-chip${mac.online ? ' is-online' : ''}`} data-testid="mac-online">{stopped ? 'Stopped' : mac.remoteControl === false ? 'Remote control off' : mac.online ? 'Online' : 'Offline'}</span></span>}
          subtitle={<span className="cfg-row__sub">{mac.controller ? `Controlled from ${mac.controller}` : mac.activity.length ? `${mac.activity.map(a => a.name).join(', ')} working` : `This device: ${status.device?.name ?? 'linked'}`}</span>} />
      </Card>
      <p className="cfg-field__hint">Turning off phone control blocks the live screen and remote actions. Chatting with Bots from your phone still uses the selected computer. Use Stop to halt everything.</p>
      {mac.remoteControl === false && <p role="status">Remote control is off on your Mac. Turn it on in the Swarm Mac app.</p>}
      {!mac.selected && <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => void act(async () => { const inventory = await computersApi.inventory(); await computersApi.select('mac', inventory.revision); reload(); })}>Run agents on this Mac</button>}
      {!mac.online && <OfflineBanner status={status} reload={reload} />}
      {stopped && mac.online && <div className="mac-banner mac-banner--stopped" role="status"><strong>{mac.stopped!.by === 'mac' ? 'Stopped on your Mac.' : 'Stopped from a phone.'}</strong> Nothing runs on your Mac until you choose Connect this Mac on the Mac.</div>}
    </Section>

    <Section title="Screen">{fullscreen ? createPortal(screen, document.body) : screen}</Section>

    <OpenSection disabled={!usable} act={act} />
    <RunsSection disabled={stopped || mac.remoteControl === false || !mac.selected || (!mac.online && status.offlinePolicy === 'wait')} act={act} />
    <CliSection status={status} reload={reload} act={act} />
    <ActivitySection />

    {note && <p className="cfg-error mac-note" role="status">{note}</p>}
    <div className="mac-stop-dock">
      <button type="button" className="mac-stop" disabled={stopping} onClick={() => void stop()} aria-label="Stop everything on your Mac"><OctagonX size={22} aria-hidden /> Stop</button>
    </div>
  </div>;
}

function OfflineBanner({ status, reload }: { status: MacStatus; reload: () => void }) {
  const [policy, setPolicy] = useState(status.offlinePolicy);
  const [error, setError] = useState('');
  useEffect(() => setPolicy(status.offlinePolicy), [status.offlinePolicy]);
  const change = async (next: 'wait' | 'cloud') => {
    setPolicy(next); setError('');
    try { await macApi.setOfflinePolicy(next); reload(); } catch (e) { setPolicy(status.offlinePolicy); setError(message(e)); }
  };
  return <div className="mac-banner" role="status" data-testid="mac-offline">
    <strong>Your Mac is offline.</strong> Open the Swarm Mac app and choose Connect this Mac. While it is offline, agent runs:
    <Segmented label="While your Mac is offline" value={policy} onChange={v => void change(v)} options={[{ value: 'wait', label: 'Wait for my Mac' }, { value: 'cloud', label: 'Use cloud computer' }]} />
    <span className="mac-banner__hint">{policy === 'wait' ? 'Runs that need the computer wait up to 30 seconds, then stop with a clear message.' : 'Runs use the cloud computer until your Mac is back.'}</span>
    {error && <span className="cfg-error" role="alert">{error}</span>}
  </div>;
}

function KeyboardPanel({ send }: { send: (input: { kind: 'text'; text: string } | { kind: 'key'; keys: string }) => Promise<void> }) {
  const [text, setText] = useState('');
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus(); }, []);
  const submit = async (e: React.FormEvent) => { e.preventDefault(); if (!text) return; const value = text; setText(''); await send({ kind: 'text', text: value }); };
  return <div className="mac-keyboard">
    <form className="mac-keyboard__text" onSubmit={e => void submit(e)}>
      <input ref={input} className="text-input" value={text} maxLength={2000} onChange={e => setText(e.target.value)} placeholder="Type on your Mac" aria-label="Text to type on your Mac" autoCapitalize="off" autoCorrect="off" spellCheck={false} enterKeyHint="send" />
      <button type="submit" className="cfg-btn cfg-btn--primary" disabled={!text}>Send</button>
    </form>
    <div className="mac-keyboard__keys" role="group" aria-label="Special keys">
      {SPECIAL_KEYS.map(k => <button key={k.keys} type="button" className="mac-key" onClick={() => void send({ kind: 'key', keys: k.keys })}>{k.label}</button>)}
    </div>
  </div>;
}

function OpenSection({ disabled, act }: { disabled: boolean; act: (fn: () => Promise<unknown>, done?: string) => Promise<void> }) {
  const [apps, setApps] = useState<{ running: string[]; installed: string[] } | null>(null);
  const [loading, setLoading] = useState(false);
  const [url, setUrl] = useState('');
  const [filter, setFilter] = useState('');
  const loadApps = async () => { setLoading(true); await act(async () => setApps(await macApi.apps())); setLoading(false); };
  const names = apps ? [...new Set([...apps.running, ...apps.installed])].filter(n => n.toLowerCase().includes(filter.toLowerCase())).slice(0, 60) : [];
  return <Section title="Open on your Mac">
    <Card variant="list">
      <Row leading={<SettingIcon icon={AppWindow} />} title="Apps" subtitle={<span className="cfg-row__sub">{apps ? `${apps.running.length} running, ${apps.installed.length} installed` : 'Open any app on your Mac.'}</span>}
        trailing={<button type="button" className="cfg-btn cfg-btn--secondary" disabled={disabled || loading} onClick={() => void loadApps()}>{apps ? 'Refresh' : 'Show apps'}</button>} />
      {apps && <div className="mac-apps">
        <input className="text-input" value={filter} onChange={e => setFilter(e.target.value)} placeholder="Find an app" aria-label="Find an app" />
        <ul className="mac-apps__list">{names.map(name => <li key={name}><button type="button" className="mac-app" disabled={disabled} onClick={() => void act(() => macApi.openApp(name), `Opened ${name}.`)}>{name}{apps.running.includes(name) && <span className="mac-app__dot" aria-label="running" />}</button></li>)}</ul>
      </div>}
      <form className="mac-url" onSubmit={e => { e.preventDefault(); if (url.trim()) void act(() => macApi.openUrl(url.trim()), 'Opened the page on your Mac.'); }}>
        <SettingIcon icon={Globe} />
        <input className="text-input" type="url" inputMode="url" value={url} onChange={e => setUrl(e.target.value)} placeholder="https://" aria-label="Page to open on your Mac" autoCapitalize="off" autoCorrect="off" />
        <button type="submit" className="cfg-btn cfg-btn--secondary" disabled={disabled || !url.trim()}>Open URL</button>
      </form>
    </Card>
  </Section>;
}

function RunsSection({ disabled, act }: { disabled: boolean; act: (fn: () => Promise<unknown>, done?: string) => Promise<void> }) {
  const [bots, setBots] = useState<MacBot[] | null>(null);
  const [botId, setBotId] = useState('');
  const [text, setText] = useState('');
  const load = useCallback(() => macApi.runs().then(r => { setBots(r.bots); setBotId(id => id || r.bots[0]?.id || ''); }).catch(() => setBots([])), []);
  useEffect(() => { void load(); const t = setInterval(() => void load(), 5000); return () => clearInterval(t); }, [load]);
  return <Section title="Agents">
    <Card variant="list">
      {bots === null ? <Row title={<span role="status">Loading</span>} /> : !bots.length ? <Row title="No agents yet" /> : bots.map(b => <Row key={b.id} leading={<SettingIcon icon={BotIcon} />} title={b.name}
        subtitle={<span className="cfg-row__sub">{b.running ? (b.onMac ? 'Working on your Mac' : 'Working') : 'Idle'}</span>}
        trailing={b.running ? <button type="button" className="cfg-btn cfg-btn--danger" onClick={() => void act(async () => { await macApi.stopRun(b.id); await load(); })}>Stop</button> : null} />)}
      {!!bots?.length && <form className="mac-run" onSubmit={e => { e.preventDefault(); const value = text.trim(); if (!value || !botId) return; setText(''); void act(async () => { await macApi.startRun(botId, value); await load(); }, 'Started.'); }}>
        <select className="text-input" value={botId} onChange={e => setBotId(e.target.value)} aria-label="Agent">{bots.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}</select>
        <input className="text-input" value={text} onChange={e => setText(e.target.value)} placeholder="What should it do on your Mac?" aria-label="Task for the agent" />
        <button type="submit" className="cfg-btn cfg-btn--primary" disabled={disabled || !text.trim()}>Start</button>
      </form>}
    </Card>
    <div className="cfg-field__hint">Agents use your Mac as their computer. Full chats are in the app as usual.</div>
  </Section>;
}

function CliSection({ status, reload, act }: { status: MacStatus; reload: () => void; act: (fn: () => Promise<unknown>, done?: string) => Promise<void> }) {
  const [cli, setCli] = useState<MacCli | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => macApi.cli().then(setCli).catch(() => setCli(null)), []);
  useEffect(() => { if (status.mac.online) void load(); }, [load, status.mac.online]);
  const toggle = async (enabled: boolean) => { setBusy(true); await act(() => macApi.setCli(enabled), enabled ? 'Agents now run with your Mac\'s plans.' : 'Agents no longer use your Mac\'s plans.'); setBusy(false); reload(); void load(); };
  const providers = (['claude', 'codex'] as const).map(id => ({ id, p: cli?.mac?.[id] }));
  return <Section title="Claude Code and Codex on your Mac">
    <Card variant="list">
      {providers.map(({ id, p }) => <Row key={id} leading={<SettingIcon icon={Terminal} />} title={p?.label ?? (id === 'claude' ? 'Claude Code' : 'Codex')}
        subtitle={<span className="cfg-row__sub" data-testid={`cli-${id}`}>{!cli?.mac ? (cli?.error ?? 'Checking your Mac') : !p?.installed ? 'Not installed' : !p.signedIn ? `Installed${p.version ? ` (${p.version})` : ''}, not signed in` : `${p.plan ?? 'Signed in'}${p.version ? ` · ${p.version}` : ''}`}</span>}
        trailing={p?.installed && !p.signedIn ? <button type="button" className="cfg-btn cfg-btn--secondary" disabled={!status.mac.online} onClick={() => void act(() => macApi.cliLogin(id), 'Sign-in opened in Terminal on your Mac.')}>Sign in</button> : null} />)}
      <Row title="Run agents with your Mac's plans" subtitle={<span className="cfg-row__sub">{status.cli.onMac ? (status.cli.connected ? `Connected through ${status.cli.device ?? 'your Mac'}` : 'Waiting for your Mac') : 'Uses the Claude or ChatGPT plan you signed in to on the Mac.'}</span>}
        trailing={<Switch label="Run agents with your Mac's plans" on={status.cli.onMac} disabled={busy || (!status.cli.onMac && !status.mac.online)} onChange={v => void toggle(v)} />} />
    </Card>
    <div className="cfg-field__hint">Sign-in happens in the CLI's own login on your Mac. Swarm never sees or stores your plan's password or tokens.</div>
  </Section>;
}

function ActivitySection() {
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  useEffect(() => { macApi.audit(8).then(r => setEntries(r.entries)).catch(() => setEntries([])); }, []);
  if (!entries?.length) return null;
  return <Section title="Recent activity"><Card variant="list">{entries.map((e, i) => <Row key={i} title={AUDIT_LABEL[e.action] ?? e.action} subtitle={<span className="cfg-row__sub">{[e.device, e.result !== 'ok' ? e.result : null, relativeShort(e.at)].filter(Boolean).join(' · ')}</span>} />)}</Card></Section>;
}
