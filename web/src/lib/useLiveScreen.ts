import { useEffect, useRef, useState, type RefObject } from 'react';
import type RFBType from '@novnc/novnc';
import { viewerRetryDelay, viewerTerminal, VIEWER_RETRY_BUTTON_MS, VIEWER_STABLE_MS, VIEWER_STATUS_POLL_MS, type ViewerTerminal } from './viewerReconnect';
import { settingsRead } from './settingsReads';
import './live-screen.css';

/** commit applies side effects of the read (a store update); it runs only if the read is still current. */
export interface ScreenStatus { ready: boolean; terminal?: ViewerTerminal; commit?: () => void }
interface Options {
  identity: string;
  cloud?: boolean;
  mode: 'watch' | 'control';
  expected: boolean;
  statusKey: string;
  readStatus: (signal: AbortSignal) => Promise<ScreenStatus>;
}
/** kept: the last frame of an earlier connection is on screen, frozen, while this one is not live. */
type ScreenState = { conn: 'connecting' | 'connected' | 'reconnecting'; terminal: ViewerTerminal | null; manual: boolean; kept: boolean };
const initial: ScreenState = { conn: 'connecting', terminal: null, manual: false, kept: false };

/** One connection owner, including timers, status polling and the retained frame. */
export function useLiveScreen(target: RefObject<HTMLDivElement>, options: Options) {
  const latest = useRef(options);
  latest.current = options;
  const key = `${options.identity}:${options.mode}:${options.cloud ? 'cloud' : 'selected'}`;
  const [view, setView] = useState({ key, value: initial });
  const actions = useRef({ update: () => {}, retry: () => {} });
  // Switching Watch and Take control reconnects; carry the frame across so the screen never blanks.
  const carried = useRef<{ identity: string; canvas: HTMLCanvasElement } | null>(null);

  useEffect(() => {
    const host = target.current;
    if (!host) return;
    const reads = new AbortController();
    const setState = (next: ScreenState | ((state: ScreenState) => ScreenState)) => setView(previous => ({
      key, value: typeof next === 'function' ? next(previous.key === key ? previous.value : initial) : next,
    }));
    let disposed = false, active = false, connected = false, checking = false;
    let generation = 0, failures = 0;
    // Bumped when a connection succeeds or a terminal close arrives. A status read that started
    // before either describes a world that no longer exists and must not act.
    let epoch = 0;
    // Backoff survives offline, blur and focus. Only visibility, native resume and Retry skip it.
    let nextAttemptAt = 0;
    let blocked: ViewerTerminal | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let manualTimer: ReturnType<typeof setTimeout> | undefined;
    let stableTimer: ReturnType<typeof setTimeout> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let rfb: RFBType | null = null, socket: WebSocket | null = null;
    let canvas: HTMLCanvasElement | null = null, sessionConnected = false;
    const frame = document.createElement('div');
    frame.className = 'live-screen__frame';
    const live = document.createElement('div');
    live.className = 'live-screen__live';
    live.style.visibility = 'hidden';
    host.append(frame, live);
    const carriedCanvas = carried.current?.identity === options.identity ? carried.current.canvas : null;
    carried.current = null;
    if (carriedCanvas) frame.replaceChildren(carriedCanvas);
    setState({ ...initial, kept: !!carriedCanvas });
    const available = () => document.visibilityState === 'visible' && navigator.onLine && latest.current.expected;
    const clearRetry = () => { clearTimeout(retryTimer); retryTimer = undefined; };
    const dropFrame = () => {
      if (!frame.firstChild) return;
      frame.replaceChildren();
      setState(s => ({ ...s, kept: false }));
    };
    const stop = () => {
      generation++;
      clearTimeout(deadline); clearTimeout(stableTimer); stableTimer = undefined;
      // noVNC detaches its canvas on disconnect. Keep our reference, including its pixels.
      const previousCanvas = sessionConnected ? canvas : null;
      active = false; connected = false; sessionConnected = false;
      try { rfb?.disconnect(); } catch { /* already closed */ }
      try { socket?.close(); } catch { /* already closed */ }
      rfb = null; socket = null; canvas = null;
      live.replaceChildren();
      live.style.visibility = 'hidden';
      if (previousCanvas) {
        previousCanvas.removeAttribute('style');
        frame.replaceChildren(previousCanvas);
        setState(s => ({ ...s, kept: true }));
      }
    };
    const markRetrying = () => {
      setState(s => ({ ...s, conn: 'reconnecting', terminal: blocked }));
      if (!manualTimer && !blocked) manualTimer = setTimeout(() => {
        if (!disposed && !connected && !blocked) setState(s => ({ ...s, manual: true }));
      }, VIEWER_RETRY_BUTTON_MS);
    };
    const block = (terminal: ViewerTerminal) => {
      blocked = terminal; epoch++;
      clearRetry();
      clearTimeout(manualTimer); manualTimer = undefined;
    };
    /** Connect now if the backoff allows it, otherwise when it ends. */
    const attempt = () => {
      if (disposed || active || blocked || retryTimer || !available()) return;
      const wait = nextAttemptAt - Date.now();
      if (wait <= 0) { void connect(); return; }
      retryTimer = setTimeout(() => { retryTimer = undefined; void connect(); }, wait);
    };
    const fail = (code = 0) => {
      if (disposed || !active) return;
      const terminal = viewerTerminal(code);
      if (terminal) {
        block(terminal);
        setState(s => ({ ...s, manual: false }));
      }
      stop();
      markRetrying();
      if (!blocked) {
        nextAttemptAt = Date.now() + viewerRetryDelay(failures++);
        attempt();
      }
      void checkStatus();
    };
    const connect = async () => {
      if (disposed || active || blocked || !available()) return;
      clearRetry();
      active = true;
      const current = ++generation;
      try {
        const { default: RFB } = await import('@novnc/novnc');
        if (disposed || current !== generation) return;
        const proto = location.protocol === 'https:' ? 'wss' : 'ws';
        socket = new WebSocket(`${proto}://${location.host}/api/bots/${encodeURIComponent(options.identity)}/screen?mode=${options.mode}${options.cloud ? '&computer=cloud' : ''}`);
        // Register before noVNC so we see the actual close code and retain the frame.
        socket.addEventListener('close', event => { if (current === generation) fail(event.code); });
        rfb = new RFB(live, socket, { shared: true });
        canvas = live.querySelector('canvas');
        rfb.viewOnly = options.mode === 'watch';
        rfb.scaleViewport = true;
        rfb.resizeSession = false;
        rfb.background = 'transparent';
        rfb.focusOnClick = options.mode === 'control';
        rfb.addEventListener('connect', () => {
          if (disposed || current !== generation) return;
          connected = true; sessionConnected = true; epoch++;
          // A server that accepts and then closes at once (1011) must not reset the backoff.
          stableTimer = setTimeout(() => { if (current === generation) { failures = 0; nextAttemptAt = 0; } }, VIEWER_STABLE_MS);
          clearTimeout(deadline); clearTimeout(manualTimer); manualTimer = undefined;
          frame.replaceChildren();
          live.style.visibility = 'visible';
          setState({ conn: 'connected', terminal: null, manual: false, kept: false });
          if (options.mode === 'control') rfb?.focus();
        });
        rfb.addEventListener('securityfailure', () => { if (current === generation) fail(4401); });
        rfb.addEventListener('disconnect', () => { if (current === generation) fail(); });
        // A stalled handshake must not stall recovery forever. Cold Chrome can take 90s.
        deadline = setTimeout(() => { if (current === generation) fail(); }, 100_000);
      } catch { if (current === generation) fail(); }
    };
    async function checkStatus() {
      // A live screen is its own proof of health; the poll only helps while it is down.
      if (disposed || checking || connected || document.visibilityState !== 'visible' || !navigator.onLine) return;
      checking = true;
      const started = epoch;
      try {
        const status = await settingsRead(signal => latest.current.readStatus(signal), reads.signal);
        if (disposed || connected || started !== epoch) return;
        status.commit?.();
        if (!status.ready) {
          clearRetry();
          stop();
          if (status.terminal) {
            block(status.terminal);
            setState(s => ({ ...s, conn: 'reconnecting', terminal: blocked, manual: false }));
          }
          return;
        }
        // A fresh authorized status is the state change after a terminal close. It may
        // already be ready again even if the intermediate asleep/off event was missed.
        if (blocked) {
          blocked = null; failures = 0; nextAttemptAt = 0;
          setState(s => ({ ...s, terminal: null }));
          void connect();
        } else attempt();
      } catch (error) {
        // HTTP upgrade failures hide their status from WebSocket. The read-only status endpoint does not.
        if (!disposed && !connected && started === epoch && (error as { status?: number }).status === 401) {
          block(4401); stop();
          setState(s => ({ ...s, conn: 'reconnecting', terminal: blocked, manual: false }));
        }
      } finally { checking = false; }
    }
    const update = () => {
      if (!available()) {
        clearRetry();
        if (connected) markRetrying();
        stop();
        // Hidden or offline keeps the frame for the return. Not running at all makes it stale,
        // and the caller shows its own asleep state instead.
        if (!latest.current.expected) dropFrame();
        return;
      }
      if (blocked) void checkStatus(); else attempt();
    };
    /** The user came back or asked: skip the backoff, but never interrupt a healthy connection. */
    const resume = () => {
      if (!available()) { update(); return; }
      if (!blocked) { clearRetry(); nextAttemptAt = 0; void connect(); }
      void checkStatus();
    };
    const visibility = () => (document.visibilityState === 'visible' ? resume() : update());
    actions.current = { update, retry: resume };
    const poll = setInterval(() => void checkStatus(), VIEWER_STATUS_POLL_MS);
    window.addEventListener('focus', update);
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    window.addEventListener('swarm:resume', resume);
    document.addEventListener('visibilitychange', visibility);
    update();
    return () => {
      disposed = true; reads.abort(); clearRetry(); clearTimeout(manualTimer); clearInterval(poll); stop();
      const last = frame.querySelector('canvas');
      if (last) carried.current = { identity: options.identity, canvas: last };
      frame.remove(); live.remove();
      window.removeEventListener('focus', update);
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
      window.removeEventListener('swarm:resume', resume);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [key, options.identity, options.mode, options.cloud, target]);
  useEffect(() => actions.current.update(), [options.expected, options.statusKey]);
  return { ...(view.key === key ? view.value : initial), retry: () => actions.current.retry() };
}
