import type { Bot } from '@shared/types';
import { api } from '../lib/api';
import { useStore } from '../store';
import { freeEngines, type FreeEngines, type SpeechEvent } from './engine';
import { BargeInState, SentenceSplitter, spokenText } from './sentences';
import type { Caption, VoiceState } from './call';

interface Turn {
  id: string; seq?: number; jobs: string[]; splitter: SentenceSplitter; gate: BargeInState;
  waiting?: boolean; rowSeq?: number; finalRows: Set<number>; draftText: string;
}

/** Free speech surrounds the ordinary chat pipeline, including its tools, approvals and plan limits. */
export class FreeCall {
  ended = false;
  private engines?: FreeEngines;
  private unsubscribe?: () => void;
  private account = useStore.getState().user?.id;
  private bot?: Bot;
  private turn?: Turn;
  private muted = false;
  private final = '';
  private partial = '';
  private awaitingFinal = false;
  private inputId = crypto.randomUUID();
  private timer?: ReturnType<typeof setTimeout>;
  private level = 0;
  private speaking = false;
  private onUnload = () => this.end();
  readonly player = { level: () => this.speaking ? 0.35 : 0 };
  constructor(readonly botId: string, private update: (patch: Partial<VoiceState> & { caption?: Caption }) => void) {
    const bot = useStore.getState().bots.find(bot => bot.id === botId);
    this.bot = bot ? { ...bot } : undefined;
  }
  micLevel() { return this.muted ? 0 : this.level; }
  private valid() {
    const state = useStore.getState();
    return !this.ended && state.user?.id === this.account && state.bots.some(bot => bot.id === this.botId && bot.generation === this.bot?.generation);
  }
  async start() {
    try {
      const engines = await freeEngines(event => this.event(event));
      if (!this.valid()) { engines.dispose(); this.end(); return; }
      this.engines = engines;
      if (!engines.stt) { this.end(); this.update({ status: 'unavailable', error: 'Try voice in Chrome, Safari, or the Swarm app.' }); return; }
      this.unsubscribe = useStore.subscribe(() => {
        if (!this.valid()) this.end(); else this.reply();
      });
      window.addEventListener('pagehide', this.onUnload);
      this.update({ status: 'live', callId: crypto.randomUUID(), startedAt: Date.now(), engine: engines.stt.label, listening: true });
      this.listen();
    } catch { this.end('Voice could not start. Allow microphone access and try again.'); }
  }
  private listen() { this.awaitingFinal = false; this.engines?.stt?.listenStart({ mode: 'talk', locale: this.bot?.voiceLanguage }); }
  private caption(id: string, role: 'user' | 'assistant', text: string, final: boolean) {
    // The call owner supplies a functional update to preserve other captions.
    this.update({ caption: { id, role, text, final } });
  }
  private event(event: SpeechEvent) {
    if (!this.valid()) return;
    if (event.type === 'speakStart') { this.speaking = true; this.turn?.gate.startSpeech(); this.update({ speaking: true, thinking: false, listening: false }); return; }
    if (event.type === 'speakIdle') { this.speaking = false; this.turn?.gate.idle(); this.update({ speaking: false, listening: !this.muted }); return; }
    if (event.type === 'error') {
      // Playback failure should not close a working chat. Recognition errors stop capture.
      if (event.source === 'tts') { this.turn?.gate.interrupt(); this.engines?.tts?.speakStop(); this.speaking = false; this.update({ speaking: false, listening: !this.muted }); return; }
      if (event.code === 'unavailable') { this.end(); this.update({ status: 'unavailable', error: event.message }); }
      else this.end(event.message);
      return;
    }
    if (this.muted) return;
    if (event.type === 'listening') this.update({ waitingForMic: false, listening: !this.speaking });
    if (event.type === 'level') {
      const level = Math.max(0, Math.min(1, event.value));
      if (level > 0.12 && this.level <= 0.12) this.bargeIn();
      this.level = level;
    }
    if (event.type === 'speechStart' || event.type === 'partial') {
      this.bargeIn(); clearTimeout(this.timer);
    }
    if (event.type === 'partial' && !this.awaitingFinal) {
      this.partial = event.text;
      this.caption(this.inputId, 'user', [this.final, this.partial].filter(Boolean).join(' '), false);
    }
    if (event.type === 'final') {
      this.bargeIn(); this.partial = '';
      if (this.engines?.stt?.label === 'On-device') {
        // Swift ends capture before delivering final. Keep the listening id until this callback.
        this.final = event.text.trim(); this.flush();
        this.listen();
      } else {
        this.final = [this.final, event.text.trim()].filter(Boolean).join(' ');
        this.caption(this.inputId, 'user', this.final, false);
        clearTimeout(this.timer); this.timer = setTimeout(() => this.flush(), 700);
      }
    }
    if (event.type === 'endOfTurn') {
      if (this.engines?.stt?.label === 'On-device') this.awaitingFinal = true;
      else this.flush();
    }
  }
  private bargeIn() {
    if (!this.speaking && !this.turn?.gate.speaking) return;
    this.turn?.gate.interrupt();
    this.engines?.tts?.speakStop(); this.speaking = false;
    this.update({ speaking: false, listening: true });
  }
  private flush() {
    clearTimeout(this.timer);
    const text = this.final.trim();
    if (!text || !this.valid() || this.muted) return;
    this.final = ''; this.partial = '';
    this.caption(this.inputId, 'user', text, true); this.inputId = crypto.randomUUID();
    void this.send(text);
  }
  private async send(text: string) {
    const turn: Turn = { id: crypto.randomUUID(), jobs: [], splitter: new SentenceSplitter(), gate: new BargeInState(), finalRows: new Set(), draftText: '' };
    this.turn = turn; this.update({ thinking: true, listening: false });
    try {
      // Same endpoint, receipt, generation guard, and normal queue admission as the composer.
      const sent = await api.send(this.botId, text, turn.id, this.bot!.generation, [], 'queue');
      if (!this.valid()) return;
      turn.seq = sent.row.seq; turn.jobs = sent.jobIds;
      useStore.getState().upsertRows(this.botId, sent.row.generation, [sent.row]);
      this.reply();
      // Recover rows even when the SSE connection was interrupted during admission.
      void useStore.getState().loadRows(this.botId).catch(() => {});
    } catch {
      if (this.valid() && this.turn === turn) this.end('Could not confirm the message. Check the chat before trying again.');
    }
  }
  private reply() {
    const turn = this.turn;
    if (!turn || turn.seq === undefined) return;
    const state = useStore.getState();
    const rows = Object.values(state.transcripts[this.botId]?.bySeq ?? {}).sort((a, b) => a.seq - b.seq);
    for (const row of rows) {
      const body = row.body;
      if (row.generation !== this.bot?.generation || row.seq <= turn.seq || row.audience === 'internal' || body.audience === 'internal') continue;
      if (body.jobId && !turn.jobs.includes(body.jobId)) continue;
      if (body.type === 'notice' && body.terminal && !turn.finalRows.has(row.seq)) {
        turn.waiting = true; turn.finalRows.add(row.seq);
        this.caption(`notice-${row.seq}`, 'assistant', spokenText(body.text), true);
        this.speak(turn, spokenText(body.text));
        continue;
      }
      if (body.type === 'card' && body.status === 'pending') turn.waiting = true;
      if (body.type !== 'message' || body.role !== 'assistant' || body.from) continue;
      if (turn.finalRows.has(row.seq)) continue;
      if (turn.rowSeq !== undefined && turn.rowSeq !== row.seq) { turn.splitter = new SentenceSplitter(); turn.draftText = ''; }
      turn.rowSeq = row.seq;
      this.say(turn, body.text, !body.streaming, turn.finalRows.size ? `row-${row.seq}` : turn.id);
      if (!body.streaming) { turn.finalRows.add(row.seq); turn.draftText = body.text; }
    }
    const draft = state.drafts[this.botId];
    if (draft?.runId && turn.jobs.includes(draft.runId) && draft.text !== turn.draftText && !turn.finalRows.size) {
      this.say(turn, draft.text, false, turn.id); turn.draftText = draft.text;
    }
    const live = state.live[this.botId];
    const thinking = !turn.waiting && !live?.awaiting && !turn.finalRows.size && !this.speaking;
    this.update({ thinking, listening: !thinking && !this.speaking && !this.muted });
  }
  private say(turn: Turn, text: string, final: boolean, id: string) {
    this.caption(id, 'assistant', spokenText(text), final);
    const sentences = turn.splitter.push(text, final);
    for (const sentence of sentences) this.speak(turn, sentence);
  }
  private speak(turn: Turn, text: string) {
    if (!text || !turn.gate.canSpeak || !this.engines?.tts) return;
    turn.gate.startSpeech();
    this.engines.tts.speak(text, { locale: this.bot?.voiceLanguage, rate: this.bot?.voiceSpeed });
  }
  setMuted(muted: boolean) {
    this.muted = muted; clearTimeout(this.timer); this.final = ''; this.partial = ''; this.level = 0;
    this.update({ muted, listening: !muted && !this.speaking });
    if (muted) this.engines?.stt?.listenCancel(); else this.listen();
  }
  end(error?: string) {
    if (this.ended) return;
    this.ended = true; clearTimeout(this.timer); this.unsubscribe?.(); this.engines?.dispose();
    window.removeEventListener('pagehide', this.onUnload);
    this.update({ status: error ? 'error' : 'idle', error: error ?? null, speaking: false, listening: false, thinking: false, waitingForMic: false });
  }
}
