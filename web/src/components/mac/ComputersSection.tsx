import { useCallback, useEffect, useRef, useState } from 'react';
import { Monitor, Laptop } from 'lucide-react';
import { Section, Card, Row, ButtonGroup } from '../layout';
import { useStore } from '../../store';
import { openConversation, useConfigUI } from '../../configStore';
import { computersApi, type ComputerInventory } from '../../lib/computersApi';
import { macApi, type MacStatus } from '../../lib/macApi';
import { usePageVisible } from '../../lib/usePageVisible';
import { ApprovalCard } from '../cards/Cards';
import { ComputerViewer } from '../ComputerViewer';
import { MacControlSection } from './MacControlSection';
import '../../styles/computers.css';

export function ComputersSection() {
  const account = useStore(s => s.user?.id);
  return account ? <Computers key={account} account={account} /> : null;
}
function Computers({ account }: { account: string }) {
  const [inventory, setInventory] = useState<ComputerInventory | null>(null);
  const [mac, setMac] = useState<MacStatus | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [showMac, setShowMac] = useState(false);
  const [viewer, setViewer] = useState<{ botId: string; control: boolean } | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const visible = usePageVisible();
  const load = useCallback(async () => {
    try {
      const [next, status] = await Promise.all([computersApi.inventory(), macApi.status()]);
      if (!mounted.current || useStore.getState().user?.id !== account) return;
      setInventory(next); setMac(status);
    } catch (e) { if (mounted.current && useStore.getState().user?.id === account) setError((e as Error).message); }
  }, [account]);
  useEffect(() => { if (!visible) return; void load(); const timer = setInterval(() => void load(), 5000); return () => clearInterval(timer); }, [load, visible]);
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true); setError('');
    try { await fn(); await load(); } catch (e) { if (mounted.current) setError((e as Error).message); } finally { if (mounted.current) setBusy(false); }
  };
  const select = (computer: 'mac' | 'cloud') => inventory ? computersApi.select(computer, inventory.revision) : Promise.reject(new Error('Reload the computers first.'));
  const chat = (botId: string) => act(async () => { await select('cloud'); if (useStore.getState().user?.id === account) openConversation(botId); });
  if (!inventory || !mac) return <Section title="Computers"><Card><p role="status">{error || 'Loading computers...'}</p><button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => void load()}>Retry</button></Card></Section>;
  const cloud = inventory.cloud;
  const cloudStatus = cloud?.status === 'running' ? 'Running' : ['starting', 'creating', 'resuming'].includes(cloud?.status ?? '') ? 'Starting' : cloud?.status === 'error' ? 'Error' : cloud?.status === 'stopped' ? 'Stopped' : cloud?.status === 'suspending' ? 'Going to sleep' : cloud?.status === 'absent' ? 'Not started' : 'Asleep';
  const macStatus = mac.mac.stopped ? 'Stopped' : mac.mac.remoteControl === false ? 'Remote control off' : mac.mac.online ? 'Online' : 'Offline';
  const choose = (computer: 'mac' | 'cloud', disabled = false) => <label className="computers-choice"><input type="radio" name="agent-computer" aria-label={`Agents run here: ${computer === 'mac' ? 'Your Mac' : 'Cloud computer'}`} checked={inventory.selected === computer} disabled={busy || disabled} onChange={() => void act(() => select(computer))} /> Agents run here</label>;
  const approvals = (computer: 'mac' | 'cloud') => inventory.approvals.filter(item => item.computer === computer).map(({ row, botName }) => row.body.type === 'card' && row.body.card === 'approval' ? <div key={`${row.botId}:${row.seq}`} className="computers-approval"><p>{botName} needs approval</p><ApprovalCard body={row.body} /></div> : null);
  return <div className="computers-page">
    <p>Choose where agents work. View and control either computer from any device.</p>
    {error && <p className="cfg-error" role="alert">{error}</p>}
    <Section title="Your Mac"><Card>
      <Row leading={<Laptop size={22} aria-hidden />} title={mac.mac.name ?? 'Your Mac'} subtitle={macStatus} trailing={choose('mac', !inventory.mac.available || inventory.mac.stopped)} />
      {mac.mac.controller && <p>Controlled from {mac.mac.controller}</p>}
      {(!inventory.mac.available || inventory.mac.stopped) && <p>Connect this Mac in the Swarm Mac app first</p>}
      {mac.mac.remoteControl === false && <p role="status">Remote control is off on your Mac. Turn it on in the Swarm Mac app.</p>}
      <button type="button" className="cfg-btn cfg-btn--secondary" aria-expanded={showMac} onClick={() => setShowMac(!showMac)}>{showMac ? 'Hide Mac controls' : 'Open Mac controls'}</button>
    </Card>{approvals('mac')}</Section>
    <Section title="Cloud computer"><Card>
      <Row leading={<Monitor size={22} aria-hidden />} title="Cloud computer" subtitle={cloud ? cloudStatus : 'Not available for this account'} trailing={cloud && choose('cloud')} />
      {cloud && ['Asleep', 'Stopped', 'Error', 'Not started'].includes(cloudStatus) && <button type="button" className="cfg-btn cfg-btn--primary" disabled={busy} onClick={() => void act(() => computersApi.wake())}>Wake</button>}
      {cloud && <p>One screen per Bot. Watching never wakes the computer. It sleeps after the normal idle timeout.</p>}
      {cloud?.screens.map(screen => <div className="computers-bot-screen" key={screen.botId}>
        <strong>{screen.name}</strong><span>{cloudStatus !== 'Running' ? cloudStatus : screen.status === 'running' ? 'Running' : 'Screen closed'}</span>
        <ButtonGroup><button type="button" className="cfg-btn cfg-btn--secondary" disabled={cloudStatus !== 'Running' || screen.status !== 'running'} onClick={() => setViewer({ botId: screen.botId, control: false })} aria-label={`Watch ${screen.name}`}>Watch</button>
          <button type="button" className="cfg-btn cfg-btn--secondary" disabled={cloudStatus !== 'Running' || screen.status !== 'running'} onClick={() => setViewer({ botId: screen.botId, control: true })} aria-label={`Take over ${screen.name}`}>Take over</button>
          <button type="button" className="cfg-btn cfg-btn--primary" disabled={busy} onClick={() => void chat(screen.botId)} aria-label={`Chat with ${screen.name} on cloud computer`}>Start in chat</button></ButtonGroup>
      </div>)}
    </Card>{approvals('cloud')}</Section>
    {showMac && <MacControlSection />}
    <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => useConfigUI.getState().openAppSettings('computer')}>Computer settings</button>
    {viewer && cloud && <ComputerViewer key={`${viewer.botId}:${viewer.control}`} target={{ botId: viewer.botId, computer: { ...cloud, screens: cloud.screens.filter(s => s.status === 'running').map(s => ({ botId: s.botId, screenId: 'browser' })) }, control: viewer.control, cloud: true, onClose: () => setViewer(null) }} />}
  </div>;
}
