// Speech engines never request a MediaStream. Each speech API owns its microphone.
export type SpeechEvent =
  | { type: 'listening' | 'speechStart' | 'endOfTurn' | 'speakStart' | 'speakEnd' | 'speakIdle'; id?: string }
  | { type: 'partial' | 'final'; id: string; text: string }
  | { type: 'level'; id: string; value: number }
  | { type: 'error'; id?: string; code: 'permission' | 'unavailable' | 'failed'; message: string; source?: 'tts' }
  | { type: 'models'; state: string; progress: number };
export interface NativeCapabilities {
  type: 'capabilities'; dictation?: 'parakeet' | 'apple' | null; stt: 'parakeet' | 'apple' | null; tts: 'kokoro' | 'apple' | null; sttReady: boolean; ttsReady: boolean;
}
export interface ListenOptions { mode: 'dictation' | 'talk'; locale?: string }
export interface SpeakOptions { locale?: string; voice?: string; rate?: number }
export interface SpeechEngine {
  label: 'On-device' | 'Browser';
  listenStart(options: ListenOptions): void;
  listenStop(): void;
  listenCancel(): void;
  speak(text: string, options?: SpeakOptions): void;
  speakStop(): void;
  dispose(): void;
}
export type SpeechListener = (event: SpeechEvent) => void;
interface RecognitionResult { isFinal: boolean; 0: { transcript: string } }
interface Recognition {
  continuous: boolean; interimResults: boolean; lang: string;
  onstart: (() => void) | null; onspeechstart: (() => void) | null; onend: (() => void) | null;
  onresult: ((event: { resultIndex: number; results: ArrayLike<RecognitionResult> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  start(): void; stop(): void; abort(): void;
}
declare global {
  interface Window {
    __swarmNativeVoice?: { version: number };
    SpeechRecognition?: new () => Recognition;
    webkitSpeechRecognition?: new () => Recognition;
  }
}
// Other native bridges own window.webkit too. Read only this handler without redefining their types.
function bridge() {
  return (window as unknown as { webkit?: { messageHandlers?: { swarmVoice?: { postMessage(message: unknown): void } } } }).webkit?.messageHandlers?.swarmVoice;
}
export const hasNativeVoice = () => typeof window !== 'undefined' && window.__swarmNativeVoice?.version === 1;
const recognitionType = () => window.SpeechRecognition ?? window.webkitSpeechRecognition;
const localeOf = (locale?: string) => !locale || locale === 'auto' ? navigator.language || 'en-US' : locale;
let operation = 0;
const id = () => `speech-${Date.now()}-${++operation}`;

export class NativeEngine implements SpeechEngine {
  readonly label = 'On-device';
  private listening?: string;
  private speaking = new Set<string>();
  private speechQueue: { op: 'speak'; id: string; text: string; voice?: string; rate?: number }[] = [];
  private pending?: (capabilities: NativeCapabilities | null) => void;
  private timer?: ReturnType<typeof setTimeout>;
  private onEvent = (event: Event) => {
    const detail = (event as CustomEvent<NativeCapabilities | SpeechEvent>).detail;
    if (!detail || typeof detail !== 'object') return;
    if (detail.type === 'models') return;
    if (detail.type === 'capabilities') { this.pending?.(detail); return; }
    if (detail.type === 'speakIdle') {
      // An idle event from a flushed queue must not end a newer utterance.
      if (!this.speaking.size) this.emit(detail);
      return;
    }
    if (detail.id && detail.id !== this.listening && !this.speaking.has(detail.id)) return;
    if (detail.type === 'error' && detail.id && this.speaking.has(detail.id)) {
      // The native error code is shared with recognition. Its operation id identifies playback.
      this.speaking.delete(detail.id);
      this.emit({ ...detail, source: 'tts' });
      this.pumpSpeech();
      if (!this.speaking.size) this.emit({ type: 'speakIdle' });
      return;
    }
    if (detail.type === 'speakEnd' && detail.id) {
      this.speaking.delete(detail.id); this.emit(detail); this.pumpSpeech();
      if (!this.speaking.size) this.emit({ type: 'speakIdle' });
    } else this.emit(detail);
  };
  constructor(private emit: SpeechListener) { window.addEventListener('swarm-voice', this.onEvent); }
  capabilities(): Promise<NativeCapabilities | null> {
    return new Promise(resolve => {
      this.pending = value => { clearTimeout(this.timer); this.pending = undefined; resolve(value); };
      this.timer = setTimeout(() => this.pending?.(null), 1500);
      bridge()?.postMessage({ op: 'capabilities' });
    });
  }
  listenStart(options: ListenOptions) {
    this.listenCancel(); this.listening = id();
    bridge()?.postMessage({ op: 'listenStart', id: this.listening, mode: options.mode, ...(options.locale && options.locale !== 'auto' ? { locale: options.locale } : {}) });
  }
  listenStop() { if (this.listening) bridge()?.postMessage({ op: 'listenStop', id: this.listening }); }
  listenCancel() {
    const previous = this.listening; this.listening = undefined;
    if (previous) bridge()?.postMessage({ op: 'listenCancel', id: previous });
  }
  speak(text: string, options: SpeakOptions = {}) {
    const voice = options.voice ?? (options.locale && options.locale !== 'auto' ? options.locale : undefined);
    this.speechQueue.push({ op: 'speak', id: id(), text, ...(voice ? { voice } : {}), ...(options.rate ? { rate: options.rate } : {}) });
    this.pumpSpeech();
  }
  private pumpSpeech() {
    // Keep native's finite speech queue below its limit, including the utterance playing now.
    while (this.speaking.size < 8 && this.speechQueue.length) {
      const next = this.speechQueue.shift()!;
      this.speaking.add(next.id);
      bridge()?.postMessage(next);
    }
  }
  speakStop() { this.speechQueue = []; this.speaking.clear(); bridge()?.postMessage({ op: 'speakStop' }); }
  dispose() { this.pending?.(null); this.listenCancel(); if (this.speaking.size || this.speechQueue.length) this.speakStop(); window.removeEventListener('swarm-voice', this.onEvent); }
}

const voiceCache = new Map<string, SpeechSynthesisVoice>();
export function chooseBrowserVoice(voices: SpeechSynthesisVoice[], locale: string): SpeechSynthesisVoice | undefined {
  const cached = voiceCache.get(locale);
  if (cached && voices.includes(cached)) return cached;
  const language = locale.toLowerCase().split('-')[0];
  const choices = voices.filter(voice => voice.lang.toLowerCase().split('-')[0] === language);
  const score = (voice: SpeechSynthesisVoice) => (voice.localService ? 100 : 0)
    + (voice.lang.toLowerCase() === locale.toLowerCase() ? 20 : 0)
    + (/premium|enhanced|natural|google/i.test(voice.name) ? 10 : 0) + (voice.default ? 1 : 0);
  const best = choices.sort((a, b) => score(b) - score(a))[0];
  if (best) voiceCache.set(locale, best);
  return best;
}

export class BrowserEngine implements SpeechEngine {
  readonly label = 'Browser';
  private recognition?: Recognition;
  private listening = false;
  private restart?: ReturnType<typeof setTimeout>;
  private speechEpoch = 0;
  private queued = 0;
  constructor(private emit: SpeechListener) {}
  listenStart(options: ListenOptions) {
    this.listenCancel();
    const Recognition = recognitionType();
    if (!Recognition) return this.emit({ type: 'error', code: 'unavailable', message: 'Try voice in Chrome, Safari, or the Swarm app.' });
    const recognition = this.recognition = new Recognition(), operationId = id();
    this.listening = true;
    recognition.continuous = true; recognition.interimResults = true; recognition.lang = localeOf(options.locale);
    recognition.onstart = () => { if (this.recognition === recognition) this.emit({ type: 'listening', id: operationId }); };
    recognition.onspeechstart = () => { if (this.recognition === recognition) this.emit({ type: 'speechStart', id: operationId }); };
    recognition.onresult = event => {
      if (this.recognition !== recognition) return;
      let partial = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        if (result.isFinal) this.emit({ type: 'final', id: operationId, text: result[0].transcript });
        else partial += result[0].transcript;
      }
      if (partial) this.emit({ type: 'partial', id: operationId, text: partial });
    };
    recognition.onerror = event => {
      if (this.recognition !== recognition) return;
      if (event.error === 'aborted' || event.error === 'no-speech') return;
      this.listening = false;
      this.emit({ type: 'error', id: operationId, code: /not-allowed/.test(event.error) ? 'permission' : 'unavailable',
        message: /not-allowed/.test(event.error) ? 'Allow microphone access to use voice.' : 'Speech recognition is unavailable. Try again or use the Swarm app.' });
    };
    recognition.onend = () => {
      if (this.recognition !== recognition) return;
      if (this.listening) this.restart = setTimeout(() => {
        if (!this.listening || this.recognition !== recognition) return;
        try { recognition.start(); } catch { this.listening = false; this.emit({ type: 'error', code: 'failed', message: 'Tap voice to listen again.' }); }
      }, 250);
      else this.emit({ type: 'endOfTurn', id: operationId });
    };
    recognition.start();
  }
  listenStop() { this.listening = false; clearTimeout(this.restart); this.recognition?.stop(); }
  listenCancel() {
    this.listening = false; clearTimeout(this.restart);
    const previous = this.recognition; this.recognition = undefined;
    if (previous) {
      previous.onstart = previous.onspeechstart = previous.onresult = previous.onerror = previous.onend = null;
      previous.abort();
    }
  }
  speak(text: string, options: SpeakOptions = {}) {
    const epoch = this.speechEpoch, operationId = id();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = localeOf(options.locale); utterance.rate = options.rate ?? 1;
    utterance.voice = chooseBrowserVoice(window.speechSynthesis.getVoices(), utterance.lang) ?? null;
    this.queued++;
    utterance.onstart = () => { if (epoch === this.speechEpoch) this.emit({ type: 'speakStart', id: operationId }); };
    const finish = () => {
      if (epoch !== this.speechEpoch) return;
      this.emit({ type: 'speakEnd', id: operationId });
      if (--this.queued === 0) this.emit({ type: 'speakIdle' });
    };
    utterance.onend = finish;
    utterance.onerror = event => { if (epoch !== this.speechEpoch) return; finish(); if (event.error !== 'canceled' && event.error !== 'interrupted') this.emit({ type: 'error', id: operationId, source: 'tts', code: 'failed', message: 'Audio playback is unavailable. Replies are in chat.' }); };
    window.speechSynthesis.speak(utterance);
  }
  speakStop() { this.speechEpoch++; this.queued = 0; window.speechSynthesis?.cancel(); }
  dispose() { this.listenCancel(); if (this.queued) this.speakStop(); }
}

export interface FreeEngines { stt: SpeechEngine | null; tts: SpeechEngine | null; dispose(): void }
export function engineSelection(native: NativeCapabilities | null, browser: { stt: boolean; tts: boolean }, nativePresent: boolean, serverSpeech = false, mode: ListenOptions['mode'] = 'talk') {
  const stt = mode === 'dictation' && native?.dictation !== undefined ? native.dictation : native?.stt;
  const ready = mode === 'dictation' && native?.dictation === 'parakeet' ? true : native?.sttReady;
  return {
    stt: stt ? ready ? 'native' : null : nativePresent && !native ? null : browser.stt ? 'browser' : !nativePresent && serverSpeech ? 'server' : null,
    tts: native?.tts ? native.ttsReady ? 'native' : null : nativePresent && !native ? null : browser.tts ? 'browser' : null,
  } as const;
}
export async function freeEngines(emit: SpeechListener, mode: ListenOptions['mode'] = 'talk'): Promise<FreeEngines> {
  const native = hasNativeVoice() ? new NativeEngine(emit) : null;
  const browser = new BrowserEngine(emit);
  const capabilities = native ? await native.capabilities() : null;
  const selection = engineSelection(capabilities, { stt: !!recognitionType(), tts: !!window.speechSynthesis }, !!native, false, mode);
  return { stt: selection.stt === 'native' ? native : selection.stt === 'browser' ? browser : null,
    tts: selection.tts === 'native' ? native : selection.tts === 'browser' ? browser : null,
    dispose: () => { native?.dispose(); browser.dispose(); } };
}

export function prefersFreeVoice(): boolean {
  try { return localStorage.getItem('swarm.voice.mode') === 'free'; } catch { return false; }
}
export function preferFreeVoice(free: boolean) {
  try { localStorage.setItem('swarm.voice.mode', free ? 'free' : 'auto'); } catch { /* Storage is optional. */ }
}
