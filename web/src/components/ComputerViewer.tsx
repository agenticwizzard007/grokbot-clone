import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Maximize2, Minimize2 } from 'lucide-react';
import { api } from '../lib/api';
import type RFBType from '@novnc/novnc';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { usePageVisible } from '../lib/usePageVisible';
import { botVars } from '../lib/colors';
import { useSelectedBot, useStore } from '../store';
import { computerStatusText } from './DetailsPanel';
import { useConfigUI } from '../configStore';
import './viewer-loading.css';

type Mode = 'watch' | 'control';
type Conn = 'connecting' | 'connected' | 'disconnected' | 'error';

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
export function ComputerViewer() {
  const bot = useSelectedBot();
  const computer = useStore((s) => s.computer);
  const set = useStore((s) => s.set);
  const screenRef = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<RFBType | null>(null);
  const [mode, setMode] = useState<Mode>(() => (useStore.getState().viewerControl ? 'control' : 'watch'));
  // Take control requests (a takeover card, or a /?screen= link) also apply when the viewer is already open in Watch.
  const controlRequested = useStore((s) => s.viewerControl);
  useEffect(() => { if (controlRequested) { setMode('control'); useStore.setState({ viewerControl: false }); } }, [controlRequested]);
  const [conn, setConn] = useState<Conn>('connecting');
  const [attempt, setAttempt] = useState(0);
  const visible = usePageVisible();
  // On a cloud VM each Bot has its own browser, closed while idle to save memory: watching never opens it.
  const browserOpen = computer?.provider !== 'cloudvm' || !!computer?.screens?.some((s) => s.botId === bot?.id);
  const awake = computer?.status === 'running';
  const running = awake && browserOpen;
  const minimized = useStore((s) => s.viewerMinimized);
  const close = () => set({ viewerOpen: false, viewerMinimized: false });
  // A takeover card still waiting for this Bot: "I'm done" hands control back and resumes the agent.
  const waitingTakeover = useStore((s) => !!bot && Object.values(s.transcripts[bot.id]?.bySeq ?? {}).some((row) => row.body.type === 'card' && row.body.card === 'takeover' && row.body.status === 'waiting'));
  const [handingBack, setHandingBack] = useState(false);
  const [handBackError, setHandBackError] = useState('');
  const handBack = async () => {
    setHandBackError('');
    if (bot && waitingTakeover) {
      setHandingBack(true);
      try { await api.takeoverDone(bot.id); }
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

  useEffect(() => {
    if (!visible || !bot || !running || !screenRef.current) return;
    let disposed = false;
    let rfb: RFBType | null = null;
    setConn('connecting');
    (async () => {
      const { default: RFB } = await import('@novnc/novnc');
      if (disposed || !screenRef.current) return;
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const url = `${proto}://${location.host}/api/bots/${bot.id}/screen?mode=${mode}`;
      rfb = new RFB(screenRef.current, url, { shared: true });
      rfb.viewOnly = mode === 'watch';
      rfb.scaleViewport = true;
      rfb.resizeSession = false;
      rfb.background = 'transparent';
      rfb.focusOnClick = mode === 'control';
      rfb.addEventListener('connect', () => { if (!disposed) { setConn('connected'); if (mode === 'control') rfb?.focus(); } });
      rfb.addEventListener('disconnect', (e) => { if (!disposed) setConn((e as CustomEvent<{ clean: boolean }>).detail?.clean ? 'disconnected' : 'error'); });
      rfb.addEventListener('securityfailure', () => { if (!disposed) setConn('error'); });
      rfbRef.current = rfb;
    })().catch(() => { if (!disposed) setConn('error'); });
    return () => {
      disposed = true;
      try { rfb?.disconnect(); } catch { /* already closed */ }
      rfbRef.current = null;
      if (screenRef.current) screenRef.current.innerHTML = '';
    };
  }, [visible, bot?.id, running, mode, attempt]);

  if (!bot) return null;
  const busy = computer?.status === 'starting' || computer?.status === 'resuming' || computer?.status === 'creating';
  const preparing = busy || (running && conn === 'connecting');
  // A Bot is waking it: say so instead of a generic loading state.
  const wakingFromSleep = busy && !running && computer?.provider !== 'local';
  const wakingTitle = `Waking ${bot.name}'s computer...`;
  const lost = running && (conn === 'error' || conn === 'disconnected');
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
          <button type="button" className="viewer__close viewer__minimize" onClick={() => set({ viewerMinimized: true })} aria-label="Minimize computer"><Minimize2 size={15} aria-hidden /><span className="viewer__label-long">Minimize</span></button>
          <button type="button" className="viewer__close" onClick={close} aria-label="Close computer"><span className="viewer__label-long">Close computer</span><span className="viewer__label-short" aria-hidden="true">Close</span></button>
        </div>
      </div>

      <div className="viewer__stage">
        {running ? (
          <>
            <div ref={screenRef} className={`viewer__screen${mode === 'control' ? ' is-control' : ''}`} />
            {conn !== 'connected' && (
              <div className="viewer__overlay">
                {conn === 'connecting' ? <WakeProgress local={computer?.provider === 'local'} detail={computer?.provider === 'cloudvm' ? 'Getting Chrome ready…' : 'Connecting to the screen…'} /> : (
                  <p className="viewer__connection-lost" role="status">Connection lost · Reconnect to see the current screen.</p>
                )}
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

      {lost && <div className="viewer__recovery"><div><strong>Disconnected</strong><p>Reconnect to see the current screen.</p></div><button type="button" className="btn btn--primary" onClick={() => setAttempt(value => value + 1)}>Reconnect</button></div>}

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
