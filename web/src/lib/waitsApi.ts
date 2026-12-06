import { ApiError } from './api';

/** A follow-up the Bot set with wait_until (server/src/agent/follow-ups.ts listFollowUps). */
export interface FollowUp {
  id: string; kind: string; status: 'waiting' | 'fired' | 'expired' | 'cancelled'; reason: string;
  title: string; detail: string; createdAt: number; expiresAt: number; decidedAt: number | null;
}

async function req<T>(method: string, path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`/api${path}`, { method, signal, credentials: 'include' });
  if (!res.ok) {
    let msg = res.statusText;
    try { const body = await res.json() as { error?: string }; msg = body.error ?? msg; } catch { /* not json */ }
    throw new ApiError(res.status, msg);
  }
  return res.json() as Promise<T>;
}

export const waitsApi = {
  list: (botId: string, signal?: AbortSignal) => req<{ enabled: boolean; waits: FollowUp[] }>('GET', `/bots/${encodeURIComponent(botId)}/waits`, signal),
  cancel: (waitId: string) => req<{ ok: true; status: string }>('DELETE', `/waits/${encodeURIComponent(waitId)}`),
};
