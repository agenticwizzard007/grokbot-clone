import { publicHttpsUrl } from '../security/network.js';
import { redactText } from '../activity/redact.js';
import { filterSchema } from './schema.js';

/** Narrow projection, never a recursive copy of a provider's configuration. */
export function safeFilters(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.keys(filterSchema.shape).flatMap(rawKey => {
    const key = rawKey as keyof typeof filterSchema.shape;
    const value = (raw as Record<string, unknown>)[key], result = filterSchema.shape[key].safeParse(value);
    return result.success && value !== undefined ? [[key, result.data]] : [];
  }));
}
export function publicHost(raw: string): string | null {
  try {
    const url = publicHttpsUrl(raw);
    if (!url.hostname.includes('.') || /\.(test|invalid|example|lan|home|arpa)$/i.test(url.hostname)) return null;
    return url.hostname;
  } catch { return null; }
}

export const REDACTED = '[redacted]';
/** Hosts whose URL path is itself the credential. */
const WEBHOOK = [
  /^hooks\.slack\.com$/i, /^(?:[\w-]+\.)?discord(?:app)?\.com$/i, /^hooks\.zapier\.com$/i, /\.webhook\.office\.com$/i, /^outlook\.office(?:365)?\.com$/i,
  /^maker\.ifttt\.com$/i, /^api\.telegram\.org$/i, /^hook\.(?:[\w-]+\.)?make\.com$/i, /^(?:[\w-]+\.)?webhook\.site$/i, /^chat\.googleapis\.com$/i,
];
const webhookUrl = (url: URL) => WEBHOOK.some(host => host.test(url.hostname)) && (!/discord/i.test(url.hostname) || /\/api\/webhooks\//i.test(url.pathname)) && (!/outlook\.office/i.test(url.hostname) || /\/webhook/i.test(url.pathname)) && (!/chat\.googleapis/i.test(url.hostname) || /[?&](?:key|token)=/i.test(url.search));

/** A long run of mixed letters and digits with high entropy reads as a credential, not prose. */
function entropy(value: string) {
  const counts = new Map<string, number>();
  for (const c of value) counts.set(c, (counts.get(c) ?? 0) + 1);
  return [...counts.values()].reduce((sum, n) => sum - (n / value.length) * Math.log2(n / value.length), 0);
}
export function looksSecret(value: string) {
  if (value.length >= 32 && /[a-z]/.test(value) && /[A-Z]/.test(value) && /\d/.test(value) && entropy(value) >= 3.5) return true;
  // Hex or lower case keys without separators.
  return value.length >= 32 && /^[a-z0-9]+$/i.test(value) && /[a-z]/i.test(value) && /\d/.test(value) && entropy(value) >= 3.5;
}
/** A path segment that carries a credential: long and random, or a keyed token. */
const secretSegment = (segment: string) => looksSecret(segment) || (segment.length >= 20 && /[a-z]/i.test(segment) && /\d/.test(segment) && entropy(segment) >= 3.8);

function cleanUrl(raw: string): string {
  // Keep sentence punctuation outside the URL.
  const trail = raw.match(/[.,;:!?]+$/)?.[0] ?? '', text = trail ? raw.slice(0, -trail.length) : raw;
  let url: URL;
  try { url = new URL(text); } catch { return REDACTED + trail; }
  if (url.pathname === `/${REDACTED}` && !url.search && !url.hash && !url.username && !url.password) return text + trail;
  if (webhookUrl(url)) return `${url.origin}/${REDACTED}${trail}`;
  const segments = url.pathname.split('/').map(s => { try { return decodeURIComponent(s); } catch { return s; } });
  if (segments.some(secretSegment) || /\/(?:bot\d{6,}:|services\/T\w+\/B\w+)/.test(url.pathname)) return `${url.origin}/${REDACTED}${trail}`;
  url.username = ''; url.password = ''; url.search = ''; url.hash = '';
  return url.toString() === text ? text + trail : url.toString() + trail;
}

/** Values assigned to credential keywords are always removed, even short passwords. */
const CREDENTIAL_KEY = String.raw`(?:secrets?|keys?|tokens?|passwords?|passwd|passphrase|pw|pwd|pin|x[_-]?api[_-]?key|api[_-]?keys?|apikey|access[_-]?key(?:[_-]?id)?|secret[_-]?(?:access[_-]?)?key|client[_-]?secret|aws[_-]?secret(?:[_-]?access)?(?:[_-]?key)?|auth[_-]?token|access[_-]?token|refresh[_-]?token|bot[_-]?token|private[_-]?key)`;
const PATTERNS: [RegExp, (match: string, ...groups: string[]) => string][] = [
  // Telegram bot tokens and Composio keys.
  [/\b\d{6,}:[\w-]{30,}/g, () => REDACTED],
  [/\bak_\w{16,}/g, () => REDACTED],
  // AWS secret access key values and JWTs.
  [/\baws[_-]?secret(?:[_-]?access)?(?:[_-]?key)?(["']?\s*(?:is|[:=])\s*["']?)[A-Za-z0-9/+=]{40}\b/gi, (m, sep) => m.slice(0, m.indexOf(sep) + sep.length) + REDACTED],
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, () => REDACTED],
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, () => REDACTED],
  [/\b(bearer)\s+(?!\[redacted\])[A-Za-z0-9._~+/=-]{8,}/gi, (_m, scheme) => `${scheme} ${REDACTED}`],
  [new RegExp(String.raw`(\b${CREDENTIAL_KEY}["']?\s*(?:\bis\b|:|=)\s*["']?)(?!\[redacted)([^\s"',;]+)`, 'gi'), (_m, head) => head + REDACTED],
  // Private references sometimes get pasted into prose. They are not portable content.
  [/\b(?:bot|rt|skl|mem|artifact|mcp|usr|job|wf|req|apr|call)_[A-Za-z0-9_-]{12}\b/g, () => REDACTED],
  [/\bca_[A-Za-z0-9_-]{6,64}\b/g, () => REDACTED],
];
const EMAIL = /[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
/** Phone numbers only when written as one: a leading + or grouped digits. Bare order numbers stay. */
const PHONE = /(?<![\w+])(?:\+\d[\d ().-]{7,}\d|\(\d{3}\)\s?\d{3}[ .-]\d{4}|\d{3}[.-]\d{3}[.-]\d{4})(?![\w])/g;
const TOKEN = /[A-Za-z0-9+/_=-]{32,}/g;
const URL_RE = /\bhttps?:\/\/[^\s<>"'`()[\]]+(?:\[redacted\])?/gi;

export interface Redaction { field: string; count: number }
const placeholders = (text: string) => text.split('[redacted').length - 1;

/**
 * Defense in depth for private values pasted into otherwise portable prose.
 * Every change is a redaction, never a refusal: the export always succeeds and lists what was removed.
 */
export function privacyFilter(privateValues: string[]) {
  const values = [...new Set(privateValues.filter(v => typeof v === 'string' && v.length >= 4))].sort((a, b) => b.length - a.length);
  const redactions = new Map<string, number>();
  const cleanWithCount = (text: string): { text: string; count: number } => {
    let result = text, count = 0;
    const replace = (pattern: RegExp, fn: (match: string, ...groups: any[]) => string) => {
      result = result.replace(pattern, (match: string, ...groups: any[]) => {
        const next = fn(match, ...groups);
        if (next !== match) count++;
        return next;
      });
    };
    for (const value of values) {
      const parts = result.split(value);
      count += parts.length - 1;
      result = parts.join(REDACTED);
    }
    replace(URL_RE, cleanUrl);
    const shared = redactText(result);
    if (shared !== result) count += Math.max(1, placeholders(shared) - placeholders(result));
    result = shared;
    for (const [pattern, fn] of PATTERNS) replace(pattern, fn);
    replace(EMAIL, () => REDACTED);
    replace(PHONE, match => match.replace(/\D/g, '').length >= 10 ? REDACTED : match);
    replace(TOKEN, match => looksSecret(match) ? REDACTED : match);
    return { text: result.replace(/\s*[\u2013\u2014]\s*/g, ', '), count };
  };
  const clean = (text: string) => cleanWithCount(text).text;
  const walk = (value: unknown, path = ''): unknown => {
    if (typeof value === 'string') {
      const result = cleanWithCount(value);
      if (result.count > 0) redactions.set(path, (redactions.get(path) ?? 0) + result.count);
      return result.text;
    }
    if (Array.isArray(value)) return value.map((child, i) => walk(child, `${path}[${i}]`));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, walk(child, path ? `${path}.${key}` : key)]));
    return value;
  };
  return { clean, walk, redactions: () => [...redactions].map(([field, count]) => ({ field, count })) as Redaction[] };
}
