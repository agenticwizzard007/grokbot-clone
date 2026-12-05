import { useEffect, useRef, useState } from 'react';
import type RFBType from '@novnc/novnc';
import { usePageVisible } from '../../lib/usePageVisible';

export type ScreenMode = 'watch' | 'control';
type Conn = 'connecting' | 'connected' | 'lost' | 'refused';

/**
 * The whole Mac desktop, live, over the same viewer relay Bots' screens use (reserved id __desktop).
 * noVNC letterboxes the picture to fit (scaleViewport) and maps touch: tap clicks, drag drags, two fingers scroll.
 * Watch is view only; control reconnects with mode=control and the server checks this device on every event.
 */
export function MacScreen({ mode, online, onState }: { mode: ScreenMode; online: boolean; onState?: (state: Conn) => void }) {
  const screenRef = useRef<HTMLDivElement>(null);
  const [conn, setConn] = useState<Conn>('connecting');
  const [attempt, setAttempt] = useState(0);
  const visible = usePageVisible();
  useEffect(() => { onState?.(conn); }, [conn, onState]);

  useEffect(() => {
    if (!visible || !online || !screenRef.current) return;
    let disposed = false;
    let rfb: RFBType | null = null;
    setConn('connecting');
    (async () => {
      const { default: RFB } = await import('@novnc/novnc');
      if (disposed || !screenRef.current) return;
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      rfb = new RFB(screenRef.current, `${proto}://${location.host}/api/bots/__desktop/screen?mode=${mode}`, { shared: true });
      rfb.viewOnly = mode === 'watch';
      rfb.scaleViewport = true;
      rfb.resizeSession = false;
      rfb.background = 'transparent';
      rfb.focusOnClick = mode === 'control';
      rfb.addEventListener('connect', () => { if (!disposed) setConn('connected'); });
      rfb.addEventListener('disconnect', (e) => { if (!disposed) setConn((e as CustomEvent<{ clean: boolean }>).detail?.clean ? 'lost' : 'refused'); });
      rfb.addEventListener('securityfailure', () => { if (!disposed) setConn('refused'); });
    })().catch(() => { if (!disposed) setConn('refused'); });
    return () => {
      disposed = true;
      try { rfb?.disconnect(); } catch { /* closed */ }
      if (screenRef.current) screenRef.current.innerHTML = '';
    };
  }, [visible, online, mode, attempt]);

  return (
    <div className={`mac-screen${mode === 'control' ? ' is-control' : ''}`} data-conn={online ? conn : 'offline'}>
      <div ref={screenRef} className="mac-screen__canvas" aria-label={mode === 'control' ? 'Your Mac screen. Tap to click, drag to move, two fingers to scroll.' : 'Your Mac screen'} role="img" />
      {(!online || conn !== 'connected') && (
        <div className="mac-screen__overlay" role="status">
          {!online ? <span>Your Mac is offline</span>
            : conn === 'connecting' ? <span>Connecting to your Mac...</span>
            : <><span>{conn === 'refused' ? 'The live screen was closed.' : 'Connection lost.'}</span><button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setAttempt(n => n + 1)}>Reconnect</button></>}
        </div>
      )}
    </div>
  );
}
