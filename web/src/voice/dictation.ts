// Prefer built-in speech. Server recording is only a configured fallback.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { freeEngines, hasNativeVoice, type FreeEngines } from './engine';
import { voiceApi } from './api';
import { micErrorMessage, openMic } from './audio';

export type DictationState = 'idle' | 'starting' | 'recording' | 'transcribing';
export interface DictationOptions { contextKey: string; enabled: boolean; onPartial?: (text: string) => void; onCancel?: () => void; onNotice?: (text: string) => void }

const HOLD_MS = 350;
const MAX_MS = 120_000;

interface Capture {
  contextKey: string;
  onText: (text: string) => void;
  onError: (msg: string) => void;
  language?: string;
  abort: AbortController;
  engines?: FreeEngines;
  onPartial?: (text: string) => void;
  onCancel?: () => void;
  onNotice?: (text: string) => void;
  transcript: string;
  stream?: MediaStream;
  mr?: MediaRecorder;
  chunks: Blob[];
  downAt: number;
  startedAt: number;
  timer?: ReturnType<typeof setTimeout>;
  stopping: boolean;
  toggleMode: boolean;
}

function pickMime(): string | undefined {
  for (const m of ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/webm', 'audio/mp4']) if (MediaRecorder.isTypeSupported?.(m)) return m;
  return undefined;
}

function stopTracks(stream?: MediaStream) {
  stream?.getTracks().forEach((track) => {
    try { track.stop(); } catch { /* Continue releasing the other tracks. */ }
  });
}

function releaseTracks(r: Capture) {
  stopTracks(r.stream);
  r.stream = undefined;
}

function dispose(r: Capture) {
  clearTimeout(r.timer);
  r.abort.abort();
  r.engines?.dispose();
  if (r.mr) {
    r.mr.ondataavailable = r.mr.onstop = r.mr.onerror = null;
    try { if (r.mr.state !== 'inactive') r.mr.stop(); } catch { /* Tracks still need releasing. */ }
  }
  releaseTracks(r);
  r.chunks = [];
}

export function useDictation(
  onText: (text: string) => void,
  onError: (msg: string) => void,
  language?: string,
  options?: DictationOptions,
) {
  const [state, setState] = useState<DictationState>('idle');
  const active = useRef<Capture | null>(null);
  const mounted = useRef(false);
  const contextKey = options?.contextKey ?? '';
  const enabled = options?.enabled ?? true;
  const latest = useRef({ onText, onError, language, contextKey, enabled, onPartial: options?.onPartial, onCancel: options?.onCancel, onNotice: options?.onNotice });
  latest.current = { onText, onError, language, contextKey, enabled, onPartial: options?.onPartial, onCancel: options?.onCancel, onNotice: options?.onNotice };

  const isCurrent = useCallback((r: Capture) => mounted.current && active.current === r
    && !r.abort.signal.aborted && latest.current.enabled && latest.current.contextKey === r.contextKey, []);

  const complete = useCallback((r: Capture) => {
    if (active.current !== r) return;
    // Invalidate before stopping/aborting: browser events and callbacks may run synchronously.
    active.current = null;
    dispose(r);
    if (mounted.current) setState('idle');
  }, []);

  const cancel = useCallback(() => {
    if (active.current) { const r = active.current; complete(r); r.onCancel?.(); }
  }, [complete]);

  const fail = useCallback((r: Capture, message: string) => {
    const report = isCurrent(r);
    complete(r);
    if (report) { r.onCancel?.(); r.onError(message); }
  }, [complete, isCurrent]);

  const stop = useCallback(() => {
    const r = active.current;
    if (!r || r.stopping) return;
    if (r.engines?.stt && isCurrent(r)) {
      r.stopping = true; clearTimeout(r.timer); setState('transcribing');
      r.timer = setTimeout(() => {
        if (!isCurrent(r)) return;
        complete(r); r.onCancel?.(); r.onNotice?.('Didn’t catch anything. Try again.');
      }, 4000);
      try { r.engines.stt.listenStop(); } catch (e) { fail(r, micErrorMessage(e)); }
      return;
    }
    // A permission prompt cannot be stopped into a transcript.
    if (!r.mr || !isCurrent(r)) { complete(r); return; }
    r.stopping = true;
    clearTimeout(r.timer);
    try {
      r.mr.stop();
    } catch (e) {
      fail(r, micErrorMessage(e));
    } finally {
      releaseTracks(r);
    }
  }, [complete, fail, isCurrent]);

  const start = useCallback(async () => {
    if (!mounted.current || !latest.current.enabled || active.current) return;
    const r: Capture = {
      ...latest.current, abort: new AbortController(), chunks: [], downAt: Date.now(), startedAt: 0,
      stopping: false, toggleMode: false, transcript: '',
    };
    active.current = r;
    setState('starting');
    try {
      const engines = await freeEngines(event => {
        if (!isCurrent(r)) return;
        if (event.type === 'listening') setState('recording');
        if (event.type === 'partial') r.onPartial?.([r.transcript, event.text].filter(Boolean).join(' '));
        if (event.type === 'final') {
          r.transcript = [r.transcript, event.text.trim()].filter(Boolean).join(' ');
          r.onPartial?.(r.transcript);
          if (r.stopping) { complete(r); r.onText(r.transcript); }
        }
        if (event.type === 'endOfTurn') {
          const text = r.transcript;
          complete(r);
          if (text) r.onText(text);
          else { r.onCancel?.(); r.onNotice?.('Didn’t catch anything. Try again.'); }
        }
        if (event.type === 'error') {
          if (event.code === 'unavailable') { complete(r); r.onCancel?.(); (r.onNotice ?? r.onError)(event.message); }
          else fail(r, event.message);
        }
      }, 'dictation');
      if (!isCurrent(r)) { engines.dispose(); return; }
      r.engines = engines;
      if (engines.stt) {
        r.timer = setTimeout(stop, MAX_MS);
        engines.stt.listenStart({ mode: 'dictation', locale: r.language });
        return;
      }
      const capabilities = await voiceApi.capabilities(r.abort.signal).catch(() => ({ serverSpeech: false }));
      if (!isCurrent(r)) return;
      if (!capabilities.serverSpeech || hasNativeVoice() || typeof MediaRecorder === 'undefined') {
        complete(r); r.onCancel?.();
        (r.onNotice ?? r.onError)('Try dictation in Chrome, Safari, or the Swarm app.');
        return;
      }
      const stream = await openMic();
      // getUserMedia has no AbortSignal; release a late permission grant immediately.
      if (!isCurrent(r)) { stopTracks(stream); return; }
      r.stream = stream;
      const mime = pickMime();
      const mr = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      r.mr = mr;
      mr.ondataavailable = (e) => { if (isCurrent(r) && e.data.size) r.chunks.push(e.data); };
      mr.onerror = (e) => fail(r, micErrorMessage((e as Event & { error?: DOMException }).error ?? new Error('Recording failed')));
      mr.onstop = async () => {
        clearTimeout(r.timer);
        releaseTracks(r);
        if (!isCurrent(r)) return;
        r.stopping = true;
        if (!r.chunks.length || Date.now() - r.startedAt < 250) { complete(r); return; }
        setState('transcribing');
        try {
          const text = await voiceApi.transcribe(new Blob(r.chunks, { type: mr.mimeType || mime || 'audio/webm' }), r.language, r.abort.signal);
          if (!isCurrent(r)) return;
          complete(r);
          // MF-058: silence (or nothing intelligible) still gets feedback.
          if (text && text.trim()) r.onText(text);
          else r.onError('Didn’t catch anything. Try again.');
        } catch (e) {
          fail(r, (e as Error).message || 'Transcription failed');
        }
      };
      mr.start(250);
      if (!isCurrent(r)) return;
      r.startedAt = Date.now();
      r.timer = setTimeout(stop, MAX_MS);
      setState('recording');
    } catch (e) {
      fail(r, micErrorMessage(e));
    }
  }, [complete, fail, isCurrent, stop]);

  // Retained for callers that use press-and-hold or tap-to-toggle dictation.
  const onPointerDown = useCallback((e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    try { (e.currentTarget as Element).setPointerCapture(e.pointerId); } catch { /* ignore */ }
    if (active.current?.toggleMode) stop();
    else void start();
  }, [start, stop]);

  const onPointerUp = useCallback(() => {
    const r = active.current;
    if (!r || r.toggleMode) return;
    if ((!r.mr && !r.engines?.stt) || Date.now() - r.downAt < HOLD_MS) r.toggleMode = true;
    else stop();
  }, [stop]);

  const onKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    if (active.current) stop();
    else void start();
  }, [start, stop]);

  // Layout cleanup invalidates even A -> B -> A and disabled -> enabled transitions.
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; cancel(); };
  }, [cancel]);
  useLayoutEffect(() => { cancel(); }, [contextKey, enabled, cancel]);

  useEffect(() => {
    if (state === 'idle') return;
    const keydown = (e: KeyboardEvent) => { if (e.key === 'Escape') cancel(); };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, [state, cancel]);

  return { state, starting: state === 'starting', start, stop, cancel, onPointerDown, onPointerUp, onKeyDown };
}
