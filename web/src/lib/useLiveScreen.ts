import { useEffect, useRef, useState, type RefObject } from 'react';
import type RFBType from '@novnc/novnc';
import { viewerRetryDelay, viewerTerminal, VIEWER_RETRY_BUTTON_MS, VIEWER_STATUS_POLL_MS, type ViewerTerminal } from './viewerReconnect';
import { settingsRead } from './settingsReads';
import './live-screen.css';

export interface ScreenStatus { ready: boolean; terminal?: ViewerTerminal }
interface Options {
  identity: string;
  mode: 'watch' | 'control';
  expected: boolean;
  statusKey: string;
  readStatus: (signal: AbortSignal) => Promise<ScreenStatus>;
}
type ScreenState = { conn: 'connecting' | 'connected' | 'reconnecting'; terminal: ViewerTerminal | null; manual: boolean };
const initial: ScreenState = { conn: 'connecting', terminal: null, manual: false };

/** One connection owner, including timers, status polling and the retained frame. */
export function useLiveScreen(target: RefObject<HTMLDivElement>, options: Options) {
  const latest = useRef(options);
  latest.current = options;
  const key = `${options.identity}:${options.mode}`;
  const [view, setView] = useState({ key, value: initial });
  const actions = useRef({ update: () => {}, retry: () => {} });

  useEffect(() => {
    const host = target.current;
    if (!host) return;
    const reads = new AbortController();
    const setState = (next: ScreenState | ((state: ScreenState) => ScreenState)) => setView(previous => ({
      key, value: typeof next === 'function' ? next(previous.key === key ? previous.value : initial) : next,
    }));
    let disposed = false, active = false, connected = false, checking = false;
    let generation = 0, failures = 0;
    let blocked: ViewerTerminal | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let manualTimer: ReturnType<typeof setTimeout> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let rfb: RFBType | null = null, socket: WebSocket | null = null;
    let canvas: HTMLCanvasElement | null = null, sessionConnected = false;
    const frame = document.createElement('div');
    frame.className = 'live-screen__frame';
    const live = document.createElement('div');
    live.className = 'live-screen__live';
    live.style.visibility = 'hidden';
    host.append(frame, live);
    setState(initial);
    const available = () => document.visibilityState === 'visible' && navigator.onLine && latest.current.expected;
    const clearRetry = () => { clearTimeout(retryTimer); retryTimer = undefined; };
    const stop = () => {
      generation++;
      clearTimeout(deadline);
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
      }
    };
    const markRetrying = () => {
      setState(s => ({ ...s, conn: 'reconnecting', terminal: blocked }));
      if (!manualTimer && !blocked) manualTimer = setTimeout(() => {
        if (!disposed && !connected && !blocked) setState(s => ({ ...s, manual: true }));
      }, VIEWER_RETRY_BUTTON_MS);
    };
    const fail = (code = 0) => {
      if (disposed || !active) return;
      const terminal = viewerTerminal(code);
      if (terminal) {
        blocked = terminal;
        clearTimeout(manualTimer); manualTimer = undefined;
        setState(s => ({ ...s, manual: false }));
      }
      stop();
      markRetrying();
      if (!blocked && available()) retryTimer = setTimeout(() => { retryTimer = undefined; void connect(); }, viewerRetryDelay(failures++));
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
        socket = new WebSocket(`${proto}://${location.host}/api/bots/${encodeURIComponent(options.identity)}/screen?mode=${options.mode}`);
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
          connected = true; sessionConnected = true; failures = 0;
          clearTimeout(deadline); clearTimeout(manualTimer); manualTimer = undefined;
          frame.replaceChildren();
          live.style.visibility = 'visible';
          setState({ conn: 'connected', terminal: null, manual: false });
          if (options.mode === 'control') rfb?.focus();
        });
        rfb.addEventListener('securityfailure', () => { if (current === generation) fail(4401); });
        rfb.addEventListener('disconnect', () => { if (current === generation) fail(); });
        // A stalled handshake must not stall recovery forever. Cold Chrome can take 90s.
        deadline = setTimeout(() => { if (current === generation) fail(); }, 100_000);
      } catch { if (current === generation) fail(); }
    };
    async function checkStatus() {
      if (disposed || checking || document.visibilityState !== 'visible' || !navigator.onLine) return;
      checking = true;
      try {
        const status = await settingsRead(signal => latest.current.readStatus(signal), reads.signal);
        if (disposed) return;
        if (!status.ready) {
          clearRetry();
          if (connected) markRetrying();
          stop();
          if (status.terminal) {
            blocked = status.terminal;
            clearTimeout(manualTimer); manualTimer = undefined;
            setState(s => ({ ...s, conn: 'reconnecting', terminal: blocked, manual: false }));
          }
          return;
        }
        // A fresh authorized status is the state change after a terminal close. It may
        // already be ready again even if the intermediate asleep/off event was missed.
        if (blocked) {
          blocked = null; failures = 0;
          setState(s => ({ ...s, terminal: null }));
          void connect();
        } else if (!blocked && !active && !retryTimer) void connect();
      } catch (error) {
        // HTTP upgrade failures hide their status from WebSocket. The read-only status endpoint does not.
        if (!disposed && (error as { status?: number }).status === 401) {
          blocked = 4401; clearRetry(); stop();
          clearTimeout(manualTimer); manualTimer = undefined;
          setState({ conn: 'reconnecting', terminal: blocked, manual: false });
        }
      } finally { checking = false; }
    }
    const update = () => {
      if (!available()) {
        clearRetry();
        if (connected) markRetrying();
        stop(); return;
      }
      if (!blocked && !active && !retryTimer) void connect();
      if (blocked) void checkStatus();
    };
    const resume = () => {
      if (!available()) { update(); return; }
      // Focus/online/native resume skips backoff, but never interrupts a healthy connection.
      if (!blocked) { clearRetry(); void connect(); }
      void checkStatus();
    };
    actions.current = { update, retry: resume };
    const poll = setInterval(() => void checkStatus(), VIEWER_STATUS_POLL_MS);
    window.addEventListener('focus', resume);
    window.addEventListener('online', resume);
    window.addEventListener('offline', update);
    window.addEventListener('swarm:resume', resume);
    document.addEventListener('visibilitychange', resume);
    update();
    return () => {
      disposed = true; reads.abort(); clearRetry(); clearTimeout(manualTimer); clearInterval(poll); stop();
      frame.remove(); live.remove();
      window.removeEventListener('focus', resume);
      window.removeEventListener('online', resume);
      window.removeEventListener('offline', update);
      window.removeEventListener('swarm:resume', resume);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [key, options.identity, options.mode, target]);
  useEffect(() => actions.current.update(), [options.expected, options.statusKey]);
  return { ...(view.key === key ? view.value : initial), retry: () => actions.current.retry() };
}
