import type { VoiceOption } from '@shared/types';

export interface VoiceSession {
  callId: string;
  clientSecret: string;
  clientSecretProtocol?: 'xai-client-secret' | 'direct-client-secret';
  expiresAt: number;
  model: string;
  websocketUrl: string;
  sampleRate: number;
  instructions: string;
  voice: string;
  speed: number;
  language: string;
  tools: unknown[];
  session: Record<string, unknown>;
}

export interface VoiceCapabilities { realtime: boolean; serverSpeech: boolean }
export interface VoiceUnavailable extends VoiceCapabilities { available: false }
export interface VoiceOptions extends VoiceCapabilities { voices: VoiceOption[]; languages: { code: string; name: string }[]; speeds: number[] }

export interface VoiceTranscriptEntry { id?: string; role: 'user' | 'assistant'; text: string }
export interface VoiceToolResult {
  endCall?: boolean;
  output: string;
  taskSeq?: number;
  taskBotId?: string;
  taskId?: string;
}
export interface VoiceUpdate {
  endCall?: boolean;
  audience?: 'user' | 'internal';
  id: number;
  botId: string;
  botName: string;
  kind: 'message' | 'input' | 'waiting' | 'status';
  text: string;
}
export interface VoiceTask {
  id: string;
  botId: string;
  botName: string;
  request: string;
  status: 'queued' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled';
}
export interface VoiceUpdates {
  cursor: number;
  updates: VoiceUpdate[];
  tasks: VoiceTask[];
}

export class VoiceApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

async function post<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`/api/voice${path}`, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = ((await res.json()) as { error?: string }).error ?? msg; } catch { /* not json */ }
    throw new VoiceApiError(res.status, msg || `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export const voiceApi = {
  options: () => fetch('/api/voice/options', { credentials: 'include' }).then((r) => {
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json() as Promise<VoiceOptions>;
  }),
  capabilities: async (signal?: AbortSignal): Promise<VoiceCapabilities> => {
    const request = new AbortController();
    const cancel = () => request.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    const timer = setTimeout(cancel, 5000);
    try {
      const response = await fetch('/api/voice/capabilities', { credentials: 'include', cache: 'no-store', signal: request.signal });
      if (!response.ok) return { realtime: false, serverSpeech: false };
      const value = await response.json();
      return { realtime: value.realtime === true, serverSpeech: value.serverSpeech === true };
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', cancel); }
  },
  session: (botId: string, signal?: AbortSignal) => post<VoiceSession | VoiceUnavailable>('/session', { botId }, signal),
  tool: (botId: string, callId: string, name: string, args: unknown, toolCallId?: string, transcript?: VoiceTranscriptEntry[], transcriptRevision?: number) => post<VoiceToolResult>('/tool', { botId, callId, name, args, toolCallId, transcript, transcriptRevision }),
  updates: (botId: string, callId: string, after: number, signal?: AbortSignal) => post<VoiceUpdates>('/updates', { botId, callId, after }, signal),
  end: (botId: string, callId: string, transcript: VoiceTranscriptEntry[], error?: string, transcriptRevision?: number) => post<{ ok: true }>('/end', { botId, callId, transcript, error, transcriptRevision }),
  /** Best-effort end on tab close. */
  endBeacon: (botId: string, callId: string, transcript: VoiceTranscriptEntry[], transcriptRevision?: number) => {
    try { navigator.sendBeacon('/api/voice/end', new Blob([JSON.stringify({ botId, callId, transcript, transcriptRevision })], { type: 'application/json' })); } catch { /* ignore */ }
  },
  async preview(p: { botId: string; voice?: string; speed?: number; language?: string; text?: string }): Promise<Int16Array | null> {
    const res = await fetch('/api/voice/preview', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...p, codec: 'pcm' }) });
    if (!res.ok) throw new Error('Preview unavailable');
    if (res.headers.get('content-type')?.includes('application/json') && (await res.json()).available === false) return null;
    const buf = await res.arrayBuffer();
    return new Int16Array(buf, 0, buf.byteLength >> 1);
  },
  async transcribe(blob: Blob, language?: string, signal?: AbortSignal): Promise<string> {
    const fd = new FormData();
    if (language) fd.append('language', language);
    const ext = blob.type.includes('ogg') ? 'ogg' : blob.type.includes('mp4') ? 'm4a' : 'webm';
    fd.append('file', blob, `dictation.${ext}`);
    const res = await fetch('/api/voice/stt', { method: 'POST', credentials: 'include', body: fd, signal });
    if (!res.ok) {
      let msg = 'Transcription failed';
      try { msg = ((await res.json()) as { error?: string }).error ?? msg; } catch { /* not json */ }
      throw new Error(msg);
    }
    return ((await res.json()) as { text: string }).text;
  },
};
