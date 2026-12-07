import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Maximize2, Minimize2 } from 'lucide-react';
import { api } from '../lib/api';
import { computersApi } from '../lib/computersApi';
import { macApi } from '../lib/macApi';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { useLiveScreen } from '../lib/useLiveScreen';
import { viewerTerminalMessage } from '../lib/viewerReconnect';
import { botVars } from '../lib/colors';
import { useSelectedBot, useStore } from '../store';
import { computerStatusText } from './DetailsPanel';
import { useConfigUI } from '../configStore';
import type { ComputerState } from '@shared/types';
import './viewer-loading.css';

type Mode = 'watch' | 'control';

/** After the app reconnects, how long a computer that was running may take to report again. */
export const RESTART_GRACE_MS = 30_000;
/**
 * A server restart is not a sleeping computer. While the app's live connection is down, and for a
 * short grace after it returns (the computer's companion reconnects and reports its open browsers
 * a few seconds after the server), a computer that was running stays shown as running: the last
 * frame with Reconnecting... and automatic retries, never the asleep or browser closed panel.
 * A newer state that says the computer is not running (asleep, stopped, starting, an error) ends
 * the hold at once. A local PC reports 'absent' until its companion reconnects, so that alone keeps it.
 */
function useRunningThroughRestart(running: boolean, connected: boolean, state: ComputerState | null) {
  const [holding, setHolding] = useState(false);
  const wasRunning = useRef(running);
  // The state on screen when the connection dropped is stale: only a newer one can end the hold.
  const stale = useRef<ComputerState | null | undefined>(undefined);
  const notRunning = !!state && state.status !== 'running' && !(state.provider === 'local' && state.status === 'absent');
  useEffect(() => { if (connected && !holding) wasRunning.current = running; }, [connected, running, holding]);
  useEffect(() => { if (!connected && wasRunning.current) { stale.current = state; setHolding(true); } }, [connected]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (holding && connected && (running || notRunning) && state !== stale.current) setHolding(false); }, [holding, connected, running, notRunning, state]);
  useEffect(() => {
    if (!holding || !connected) return;
    const timer = setTimeout(() => setHolding(false), RESTART_GRACE_MS);
    return () => clearTimeout(timer);
  }, [holding, connected]);
  return { shown: running || holding, holding: holding && !running };
}

function WakeProgress({ detail, local = false, title }: { detail: string; local?: boolean; title?: string }) {
  return (
    <div className="viewer__wake" role="status" aria-live="polite">
      <span className="viewer__wake-orbit" aria-hidden="true"><span className="viewer__wake-face"><i /><i /></span></span>
      <span className="viewer__wake-title">{title ?? (local ? 'Connecting to your computer' : 'Starting the computer')}</span>
      <span className="viewer__wake-detail">{detail}</span>
    </div>
  );
}

/** Fullscreen computer stage: noVNC over our relay. Watch mode is view-only; Take control reconnects with mode=control. */
export function ComputerViewer({ target }: { target?: { botId: string; computer: ComputerState; control: boolean; cloud: boolean; mac?: boolean; onClose(): void } } = {}) {
  const selected = useSelectedBot();
  const targetBot = useStore(s => target ? s.bots.find(b => b.id === target.botId) : undefined);
  const bot = target ? targetBot : selected;
  const storedComputer = useStore((s) => s.computer);
  const targetKey = target ? `${target.botId}:${target.mac ? 'mac' : 'cloud'}` : '';
  const [targetStatus, setTargetStatus] = useState<{ key: string; computer: ComputerState } | null>(null);
  const computer = target ? targetStatus?.key === targetKey ? targetStatus.computer : target.computer : storedComputer;
  const set = useStore((s) => s.set);
  const screenRef = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<Mode>(() => ((target?.control ?? useStore.getState().viewerControl) ? 'control' : 'watch'));
  // Take control requests also apply when the selected viewer is already open.
  const controlRequested = useStore((s) => s.viewerControl);
  useEffect(() => { if (!target && controlRequested) { setMode('control'); useStore.setState({ viewerControl: false }); } }, [controlRequested]);
  // On a cloud VM each Bot has its own browser, closed while idle to save memory: watching never opens it.
  const browserOpen = computer?.provider !== 'cloudvm' || !!computer?.screens?.some((s) => s.botId === bot?.id);
  const awake = computer?.status === 'running';
  const confirmed = awake && browserOpen;
  const appConnected = useStore((s) => s.sseConnected);
  const { shown: running, holding } = useRunningThroughRestart(confirmed, appConnected, computer);
  const storedMinimized = useStore((s) => s.viewerMinimized);
  const minimized = !target && storedMinimized;
  const close = () => target ? target.onClose() : set({ viewerOpen: false, viewerMinimized: false });
  // A takeover card still waiting for this Bot: "I'm done" hands control back and resumes the agent.
  const waitingTakeover = useStore((s) => !!bot && Object.values(s.transcripts[bot.id]?.bySeq ?? {}).some((row) => row.body.type === 'card' && row.body.card === 'takeover' && row.body.status === 'waiting'));
  const [handingBack, setHandingBack] = useState(false);
  const [handBackError, setHandBackError] = useState('');
  const handBack = async () => {
    setHandBackError('');
    if (bot && (waitingTakeover || target)) {
      setHandingBack(true);
      try { await api.takeoverDone(bot.id, undefined, target?.cloud ? 'cloud' : target?.mac ? 'mac' : undefined); }
      catch (e) { setHandBackError((e as Error).message || 'Could not hand control back. Try again.'); setHandingBack(false); return; }
      setHandingBack(false);
    }
    setMode('watch');
  };
  // The mini window can be dragged anywhere on screen; it starts in a corner clear of the composer (CSS).
  const [position, setPosition] = useState<{ x: number; y: number } | null>(null);
  const mini = useRef<HTMLDivElement>(null);
  const drag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!minimized || (event.target as HTMLElement).closest('button')) return;
    const box = mini.current?.getBoundingClientRect();
    if (!box) return;
    const dx = event.clientX - box.left, dy = event.clientY - box.top;
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    const move = (e: PointerEvent) => setPosition({ x: Math.min(Math.max(0, e.clientX - dx), innerWidth - box.width), y: Math.min(Math.max(0, e.clientY - dy), innerHeight - box.height) });
    const up = () => { target.removeEventListener('pointermove', move); target.removeEventListener('pointerup', up); target.removeEventListener('pointercancel', up); };
    target.addEventListener('pointermove', move); target.addEventListener('pointerup', up); target.addEventListener('pointercancel', up);
  };
  // Watching never wakes the computer: only a Bot using it does (cost guard; see server idle.ts).

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      // In control mode Escape belongs to the remote desktop.
      if (e.key === 'Escape' && mode === 'watch' && !useStore.getState().viewerMinimized) { e.preventDefault(); close(); }
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  const statusKey = JSON.stringify([computer?.provider, computer?.status, browserOpen]);
  const { conn, terminal, manual, kept, retry } = useLiveScreen(screenRef, {
    identity: target?.mac ? '__desktop' : bot?.id ?? '', cloud: target?.cloud, mode, expected: !!bot && running, statusKey,
    readStatus: async signal => {
      if (target?.cloud) {
        const { cloud } = await computersApi.inventory();
        signal.throwIfAborted();
        if (cloud) setTargetStatus({ key: targetKey, computer: { ...cloud, screens: cloud.screens.filter(s => s.status === 'running').map(s => ({ botId: s.botId, screenId: 'browser' })) } });
        return { ready: cloud?.status === 'running' && cloud.screens.some(s => s.botId === bot?.id && s.status === 'running') };
      }
      if (target?.mac) {
        const { mac, linked } = await macApi.status();
        signal.throwIfAborted();
        const allowed = linked && !mac.stopped && mac.remoteControl !== false;
        setTargetStatus({ key: targetKey, computer: { provider: 'local', desktop: true, status: mac.online ? 'running' : 'stopped', orgoId: null, error: null, screens: [] } });
        return { ready: mac.online && allowed, ...(!allowed ? { terminal: 4403 as const } : {}) };
      }
      const before = useStore.getState().computer;
      const { computer: fetched } = await api.computer();
      signal.throwIfAborted();
      const current = useStore.getState().computer === before ? fetched : useStore.getState().computer ?? fetched;
      const open = current.provider !== 'cloudvm' || !!current.screens?.some(s => s.botId === bot?.id);
      return {
        ready: current.status === 'running' && open,
        // Do not overwrite a newer SSE event with an older status response, nor a live screen
        // with a read that started before it connected (the hook drops those).
        commit: () => { if (useStore.getState().computer === before) useStore.setState({ computer: current }); },
      };
    },
  });



  if (!bot) return null;
  const busy = computer?.status === 'starting' || computer?.status === 'resuming' || computer?.status === 'creating';
  // A kept frame (Watch to Take control) stays on screen with a small chip, not the full loading state.
  const preparing = !holding && (busy || (running && conn === 'connecting' && !kept));
  // A Bot is waking it: say so instead of a generic loading state.
  const wakingFromSleep = busy && !running && computer?.provider !== 'local';
  const wakingTitle = `Waking ${bot.name}'s computer...`;
  const lost = running && (conn === 'reconnecting' || holding);
  const openComputerSettings = () => { close(); useConfigUI.getState().openAppSettings('computer'); };

  return (
    <div ref={mini} className={`viewer${preparing ? ' is-loading' : ''}${lost ? ' is-disconnected' : ''}${minimized ? ' is-mini' : ''}${mode === 'control' ? ' is-control' : ''}`} role="dialog" aria-modal={minimized ? 'false' : 'true'} aria-label={`${bot.name}'s computer`}
      style={{ ...botVars(bot.avatarColor), ...(minimized && position ? { left: position.x, top: position.y, right: 'auto', bottom: 'auto' } : {}) }}>
      {!minimized && <div className="viewer__scrim" onClick={mode === 'watch' ? close : undefined} />}
      {minimized && (
        <div className="viewer__mini-bar" onPointerDown={drag}>
          <span className="viewer__mini-title"><BotAvatarFor bot={bot} size={18} /><span>{mode === 'control' ? `In control of ${bot.name}` : `${bot.name}'s computer`}</span></span>
          <span className="viewer__mini-actions">
            <button type="button" className="viewer__mini-btn" onClick={() => set({ viewerMinimized: false })} aria-label="Restore computer" title="Restore"><Maximize2 size={15} aria-hidden /></button>
            {mode === 'control'
              ? <button type="button" className="viewer__mini-done" disabled={handingBack} onClick={() => void handBack()}>I'm done</button>
              : <button type="button" className="viewer__mini-btn viewer__mini-close" onClick={close} aria-label="Close computer" title="Close">×</button>}
          </span>
        </div>
      )}
      {minimized && handBackError && <p className="viewer__mini-error" role="alert">{handBackError}</p>}
      <div className="viewer__top">
        <div className="viewer__title">
          <BotAvatarFor bot={bot} size={24} />
          <span>{bot.name}'s computer</span>
          {!lost && <span className="viewer__status">{wakingFromSleep ? wakingTitle : preparing && computer?.provider !== 'local' ? 'Starting the computer' : computerStatusText(computer)}</span>}
        </div>
        <div className="viewer__actions">
          {/* R2F-011: settings are one click away for every provider and state. */}
          <button type="button" className="viewer__close viewer__settings" onClick={openComputerSettings} aria-label="Computer settings"><span className="viewer__label-long">Computer settings</span><span className="viewer__label-short" aria-hidden="true">Settings</span></button>
          {!target && <button type="button" className="viewer__close viewer__minimize" onClick={() => set({ viewerMinimized: true })} aria-label="Minimize computer"><Minimize2 size={15} aria-hidden /><span className="viewer__label-long">Minimize</span></button>}
          <button type="button" className="viewer__close" onClick={close} aria-label="Close computer"><span className="viewer__label-long">Close computer</span><span className="viewer__label-short" aria-hidden="true">Close</span></button>
        </div>
      </div>

      <div className="viewer__stage">
        <div ref={screenRef} className={`viewer__screen${mode === 'control' ? ' is-control' : ''}`} />
        {running ? (
          <>
            {conn === 'connecting' && !terminal && !kept && (
              <div className="viewer__overlay">
                <WakeProgress local={computer?.provider === 'local'} detail={computer?.provider === 'cloudvm' ? 'Getting Chrome ready…' : 'Connecting to the screen…'} />
              </div>
            )}
            {(conn === 'reconnecting' || terminal || (conn === 'connecting' && kept) || (holding && conn !== 'connected')) && (
              <div className="live-screen__chip" role="status">
                <span>{terminal ? viewerTerminalMessage(terminal, bot.name) : conn === 'connecting' && !holding ? 'Connecting...' : 'Reconnecting...'}</span>
                {manual && !terminal && <button type="button" onClick={retry}>Reconnect</button>}
              </div>
            )}
          </>
        ) : (
          <div className="viewer__overlay viewer__overlay--asleep">
            {!busy && <span className="viewer__sleep-face" aria-hidden="true"><i /><i /></span>}
            {computer?.provider === 'local' ? (
              <>
                <span>Your computer isn’t connected.</span>
                <button type="button" className="btn btn--light" onClick={openComputerSettings}>Connect your PC</button>
              </>
            ) : (
              <>
                {busy ? <WakeProgress title={wakingTitle} detail={computer?.status === 'creating' ? 'Step 1 of 2 · Setting up the computer' : 'Step 1 of 2 · Starting the computer'} />
                  : awake ? <span>{bot.name}'s browser is closed to save memory. It opens again when {bot.name} uses it, with its logins kept.</span>
                  : <span>The computer is asleep. It wakes when {bot.name} uses it.</span>}
              </>
            )}
            {computer?.error && <span className="viewer__err">{computer.error}</span>}
          </div>
        )}
      </div>

      {/* In control mode the hand-back stays reachable even while the live view reconnects. */}
      {running && (conn === 'connected' || mode === 'control') && (
        <div className={`viewer__bar${mode === 'control' ? ' is-control' : ''}`}>
          {mode === 'watch' ? (
            <>
              <span className="viewer__bar-text"><b>Watching</b> · Take control to use the mouse and keyboard</span>
              <button type="button" className="btn btn--light" onClick={() => setMode('control')}>Take control</button>
            </>
          ) : (
            <>
              <span className="viewer__bar-text"><span className="viewer__live-dot" /> <b>You're in control</b></span>
              {handBackError && <span className="viewer__bar-error" role="alert">{handBackError}</span>}
              <button type="button" className="btn btn--light" disabled={handingBack} onClick={() => void handBack()}>I'm done</button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
