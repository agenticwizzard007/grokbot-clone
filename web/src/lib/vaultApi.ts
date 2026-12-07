import { ApiError } from './api';
import { requireActiveSession, revalidateSession } from './session';

/**
 * Password vault client. Secrets travel only in POST/PATCH JSON bodies to /api/vault, never in URLs, and are
 * held in component state just long enough to submit or display them.
 */
export type VaultItemType = 'login' | 'card' | 'note';
export type VaultApproval = 'always' | 'session' | 'never';
export interface VaultItem {
  id: string; type: VaultItemType; label: string; site: string | null; usernameHint: string | null; last4: string | null;
  hasPassword: boolean; hasTotp: boolean; approval: VaultApproval; createdAt: number; updatedAt: number; lastUsedAt: number | null;
}
export interface VaultSecrets { username?: string; password?: string; totp?: string; name?: string; number?: string; expiry?: string; cvc?: string; note?: string }
export interface VaultAuditEntry { id: number; itemId: string | null; label: string | null; action: 'create' | 'update' | 'delete' | 'reveal' | 'fill' | 'denied' | 'fill_failed' | 'fill_blocked'; origin: string | null; botId: string | null; botName: string | null; createdAt: number }
export interface VaultRequestRef { botId: string; seq: number; requestId: string }

async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  requireActiveSession();
  const response = await fetch(`/api/vault${path}`, {
    method, signal, credentials: 'include', cache: 'no-store',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  requireActiveSession();
  if (!response.ok) {
    const detail = await response.json().catch(() => null) as { error?: string; code?: string } | null;
    if (response.status === 401 && detail?.code !== 'reauth_required') void revalidateSession();
    throw new ApiError(response.status, detail?.error || response.statusText || 'Request failed.', detail?.code);
  }
  return await response.json() as T;
}

export const vaultApi = {
  status: (signal?: AbortSignal) => request<{ configured: boolean; reauthMinutes: number; canConfigure?: boolean }>('GET', '/status', undefined, signal),
  list: (signal?: AbortSignal) => request<{ items: VaultItem[] }>('GET', '/items', undefined, signal),
  create: (item: { type: VaultItemType; label: string; site?: string | null; approval?: VaultApproval; secrets: VaultSecrets; request?: VaultRequestRef }) =>
    request<{ item: VaultItem }>('POST', '/items', item),
  update: (id: string, patch: { label?: string; site?: string | null; approval?: VaultApproval; secrets?: VaultSecrets }) =>
    request<{ item: VaultItem }>('PATCH', `/items/${encodeURIComponent(id)}`, patch),
  remove: (id: string) => request<{ ok: true }>('DELETE', `/items/${encodeURIComponent(id)}`),
  reveal: (id: string) => request<{ secrets: VaultSecrets & { id: string } }>('POST', `/items/${encodeURIComponent(id)}/reveal`, {}),
  audit: (signal?: AbortSignal) => request<{ entries: VaultAuditEntry[] }>('GET', '/audit', undefined, signal),
  dismiss: (ref: VaultRequestRef) => request<{ ok: true }>('POST', '/requests/dismiss', ref),
};

const LOWER = 'abcdefghijkmnopqrstuvwxyz', UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ', DIGITS = '23456789', SYMBOLS = '!@#$%^&*-_=+?';

/** Unbiased index below `n` from crypto.getRandomValues (rejection sampling). */
function randomIndex(n: number): number {
  const limit = Math.floor(0x100000000 / n) * n, buffer = new Uint32Array(1);
  for (;;) { crypto.getRandomValues(buffer); if (buffer[0] < limit) return buffer[0] % n; }
}

/** A strong random password generated in the browser, with every enabled character class present. */
export function generatePassword(length = 20, symbols = true): string {
  const size = Math.max(12, Math.min(128, Math.floor(length) || 20));
  const classes = [LOWER, UPPER, DIGITS, ...(symbols ? [SYMBOLS] : [])], all = classes.join('');
  for (;;) {
    const chars = Array.from({ length: size }, () => all[randomIndex(all.length)]);
    if (classes.every(set => chars.some(ch => set.includes(ch)))) return chars.join('');
  }
}
