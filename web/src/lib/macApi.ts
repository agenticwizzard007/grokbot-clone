import { ApiError } from './api';

/** Phone (or browser) control of the user's Mac, relayed through Swarm. See docs/phone-mac-control.md. */
export interface ControlDevice { id: string; kind: 'phone' | 'web'; name: string; createdAt: number; lastSeenAt: number; current: boolean }
export interface MacStatus {
  granted?: boolean;
  enabled?: boolean;
  selected?: 'mac' | 'cloud';
  linked: boolean;
  device: ControlDevice | null;
  mac: {
    remoteControl?: boolean;
    selected: boolean; paired: boolean; online: boolean; name: string | null; width: number | null; height: number | null;
    stopped: { by: 'mac' | 'phone'; at: number } | null;
    controller: string | null;
    activity: { botId: string; name: string }[];
  };
  cli: { onMac: boolean; connected: boolean; device: string | null };
  offlinePolicy: 'wait' | 'cloud';
}
export interface MacLink { code: string; link: string; appLink: string; qrSvg: string; expiresAt: number }
export interface AuditEntry { action: string; result: 'ok' | 'denied' | 'limited' | 'failed'; device: string | null; detail: string | null; at: number }
export interface MacCliProvider { label: string; installed: boolean; version: string | null; signedIn: boolean; subscription: boolean; plan: string | null }
export interface MacCli { onMac: boolean; bridge: { connected: boolean; device: string | null }; mac: { claude?: MacCliProvider; codex?: MacCliProvider } | null; error: string | null }
export interface MacBot { id: string; name: string; running: boolean; onMac: boolean }
export type MacInput =
  | { kind: 'tap'; x: number; y: number; button?: 'left' | 'right'; double?: boolean }
  | { kind: 'drag'; from: { x: number; y: number }; to: { x: number; y: number } }
  | { kind: 'scroll'; x: number; y: number; dy: number }
  | { kind: 'key'; keys: string }
  | { kind: 'text'; text: string };

/** Errors carry the server's code (mac_offline, mac_stopped, rate_limited, device_revoked...). */
export class MacError extends ApiError {
  constructor(status: number, message: string, public macCode?: string, public retryAfter?: number) { super(status, message, macCode); }
}

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api/mac${path}`, {
    method, credentials: 'include',
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let msg = res.status === 429 ? 'Too many requests. Try again in a moment.' : res.statusText || 'Something went wrong.', code: string | undefined, retryAfter: number | undefined;
    try { const b = await res.json(); msg = b.error === 'remote_off' ? 'Remote control is off on your Mac. Turn it on in the Swarm Mac app.' : b.error ?? msg; code = b.code; retryAfter = b.retryAfter; } catch { /* not JSON */ }
    throw new MacError(res.status, msg, code, retryAfter);
  }
  return res.json() as Promise<T>;
}

export function newSubmissionId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `run_${Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')}`;
}

/** Network errors, 5xx and capacity 429s are retried twice with the same request (and so the same submission id). */
export async function withRetry<T>(send: () => Promise<T>, attempts = 3, delayMs = 600): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try { return await send(); }
    catch (e) {
      const retryable = !(e instanceof MacError) || e.status >= 500 || e.macCode === 'chat_capacity';
      if (!retryable || attempt >= attempts) throw e;
      await new Promise(resolve => setTimeout(resolve, delayMs * attempt));
    }
  }
}

function startRunOnce(botId: string, text: string) {
  const submissionId = newSubmissionId();
  return withRetry(() => req<{ ok: true; replayed?: boolean }>('POST', '/runs', { botId, text, submissionId }));
}

export const macApi = {
  status: () => req<MacStatus>('GET', '/status'),
  createLink: () => req<MacLink>('POST', '/link'),
  cancelLink: () => req<{ ok: true }>('DELETE', '/link'),
  exchange: (input: { token?: string; code?: string; name: string; kind: 'phone' | 'web' }) => req<{ ok: true; device: ControlDevice; signedIn: boolean }>('POST', '/link/exchange', input),
  devices: () => req<{ devices: ControlDevice[]; pendingLink: { id: string; expiresAt: number } | null }>('GET', '/devices'),
  pairThisDevice: (name: string, kind: 'phone' | 'web') => req<{ device: ControlDevice }>('POST', '/devices', { name, kind, confirm: true }),
  revoke: (id: string) => req<{ ok: true }>('DELETE', `/devices/${encodeURIComponent(id)}`),
  audit: (limit = 20) => req<{ entries: AuditEntry[] }>('GET', `/audit?limit=${limit}`),
  setOfflinePolicy: (offlinePolicy: 'wait' | 'cloud') => req<{ offlinePolicy: 'wait' | 'cloud' }>('PUT', '/preferences', { offlinePolicy }),
  apps: () => req<{ running: string[]; installed: string[] }>('GET', '/apps'),
  openApp: (app: string) => req<{ ok: true }>('POST', '/open-app', { app }),
  openUrl: (url: string) => req<{ ok: true }>('POST', '/open-url', { url }),
  input: (input: MacInput) => req<{ ok: true }>('POST', '/input', input),
  takeoverDone: () => req<{ resumed: { id: string; name: string }[] }>('POST', '/takeover/done'),
  runs: () => req<{ bots: MacBot[] }>('GET', '/runs'),
  /** One submission id per Start tap, reused on retries, so a retried request never starts the task twice. */
  startRun: (botId: string, text: string) => startRunOnce(botId, text),
  stopRun: (botId: string) => req<{ ok: true }>('POST', `/runs/${encodeURIComponent(botId)}/stop`),
  stop: () => req<{ ok: true; stopped: number }>('POST', '/stop'),
  cli: () => req<MacCli>('GET', '/cli'),
  setCli: (enabled: boolean) => req<{ ok: true; onMac: boolean }>('POST', '/cli', { enabled }),
  cliLogin: (provider: 'claude' | 'codex') => req<{ ok: true }>('POST', '/cli/login', { provider }),
};

/** A friendly default name for this device, from the browser (never sent anywhere but Swarm). */
export function thisDeviceName(): string {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Android/.test(ua)) return 'Android phone';
  if (/Macintosh/.test(ua)) return 'Mac browser';
  if (/Windows/.test(ua)) return 'Windows browser';
  return 'This browser';
}
export const isPhoneLike = () => /iPhone|iPad|Android/.test(navigator.userAgent);

/** The token from a pasted link: https://<host>/link#t=..., so.swarms.app://link?t=..., or the bare token. */
export function linkTokenFrom(text: string): string | null {
  const raw = text.trim();
  if (/^sml_[A-Za-z0-9_-]{16,200}$/.test(raw)) return raw;
  try {
    const url = new URL(raw);
    const fromHash = new URLSearchParams(url.hash.replace(/^#/, '')).get('t');
    const token = fromHash ?? url.searchParams.get('t');
    const okPlace = (url.protocol === 'https:' || url.protocol === 'http:') ? url.pathname.replace(/\/+$/, '') === '/link' : url.protocol === 'so.swarms.app:' && (url.host === 'link' || url.pathname.replace(/^\/+/, '') === 'link');
    return okPlace && token && /^sml_[A-Za-z0-9_-]{16,200}$/.test(token) ? token : null;
  } catch { return null; }
}

/** 8 characters from the readable alphabet (no 0/O, 1/I/L); dashes and spaces ignored. */
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export function cleanCode(text: string): string {
  return text.toUpperCase().replace(/[^A-Z0-9]/g, '').split('').filter(ch => CODE_ALPHABET.includes(ch)).join('').slice(0, 8);
}
export const formatCode = (code: string) => (code.length > 4 ? `${code.slice(0, 4)}-${code.slice(4)}` : code);

export const AUDIT_LABEL: Record<string, string> = {
  computer_select: 'Agent computer changed', cloud_wake: 'Cloud computer woken', remote_control: 'Remote control changed', takeover_done: 'Control handed back',
  link_create: 'Link code created', link_exchange: 'Phone linked with a code', device_pair: 'Device linked', device_revoke: 'Device unlinked',
  cross_account: 'Blocked: another account', session_start: 'Live screen opened', input: 'Remote input', open_app: 'Opened an app', open_url: 'Opened a page',
  list_apps: 'Listed apps', run_start: 'Started a task', run_stop: 'Stopped a task', stop: 'Stop from a phone', local_stop: 'Stopped on the Mac',
  mac_resume: 'Mac connected again', cli_connect: 'Using the Mac\'s plans', cli_disconnect: 'Stopped using the Mac\'s plans', cli_login: 'CLI sign-in opened', offline_policy: 'Offline choice changed',
};
