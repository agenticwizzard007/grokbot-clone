import { useEffect, useRef } from 'react';
import { useLiveScreen } from '../../lib/useLiveScreen';
import { viewerTerminalMessage } from '../../lib/viewerReconnect';
import { macApi } from '../../lib/macApi';

export type ScreenMode = 'watch' | 'control';
type Conn = 'connecting' | 'connected' | 'lost' | 'refused';

/**
 * The whole Mac desktop, live, over the same viewer relay Bots' screens use (reserved id __desktop).
 * noVNC letterboxes the picture to fit (scaleViewport) and maps touch: tap clicks, drag drags, two fingers scroll.
 * Watch is view only; control reconnects with mode=control and the server checks this device on every event.
 */
export function MacScreen({ mode, online, onState, unavailableText }: { mode: ScreenMode; online: boolean; unavailableText?: string; onState?: (state: Conn) => void }) {
  const screenRef = useRef<HTMLDivElement>(null);
  const { conn, terminal, manual, retry } = useLiveScreen(screenRef, {
    identity: '__desktop', mode, expected: online, statusKey: String(online),
    readStatus: async () => {
      const status = await macApi.status();
      const allowed = status.linked && !status.mac.stopped && status.mac.remoteControl !== false;
      return {
        ready: status.mac.online && allowed,
        ...(!allowed ? { terminal: 4403 as const } : {}),
      };
    },
  });
  useEffect(() => { onState?.(terminal ? 'refused' : conn === 'reconnecting' ? 'lost' : conn); }, [conn, terminal, onState]);

  return (
    <div className={`mac-screen${mode === 'control' ? ' is-control' : ''}`} data-conn={online ? conn : 'offline'}>
      <div ref={screenRef} className="mac-screen__canvas" aria-label={mode === 'control' ? 'Your Mac screen. Tap to click, drag to move, two fingers to scroll.' : 'Your Mac screen'} role="img" />
      {(!online || conn !== 'connected' || terminal) && (
        <div className={conn === 'connecting' && online && !terminal ? 'mac-screen__overlay' : 'live-screen__chip'} role="status">
          <span>{terminal ? viewerTerminalMessage(terminal) : !online ? unavailableText ?? 'Your Mac is offline' : conn === 'connecting' ? 'Connecting to your Mac...' : 'Reconnecting...'}</span>
          {manual && online && !terminal && <button type="button" onClick={retry}>Reconnect</button>}

        </div>
      )}
    </div>
  );
}
