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
/** Defense in depth for private values pasted into otherwise portable prose. */
export function privacyFilter(privateValues: string[]) {
  const values = [...new Set(privateValues.filter(Boolean))].sort((a, b) => b.length - a.length);
  const clean = (text: string): string => {
    let result = redactText(text);
    for (const value of values) result = result.split(value).join('[redacted]');
    return result
      .replace(/[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted email]')
      .replace(/(?<![\w])\+?\d[\d ().-]{7,}\d(?![\w])/g, match => match.replace(/\D/g, '').length >= 10 ? '[redacted phone]' : match)
      .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|xox[baprs]-[\w-]{10,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, '[redacted credential]')
      .replace(/\b(?:bearer\s+|(?:api[_ -]?key|token|password|secret|cookie|authorization)\s*[:=]\s*)[^\s,;]+/gi, '[redacted credential]')
      .replace(/https?:\/\/[^\s<>"')]+/gi, raw => {
        try { const u = new URL(raw); u.username = ''; u.password = ''; u.search = ''; u.hash = ''; return u.toString(); } catch { return '[redacted URL]'; }
      })
      .replace(/[\u2013\u2014]/g, ', ');
  };
  const walk = (value: unknown): unknown => typeof value === 'string' ? clean(value) : Array.isArray(value) ? value.map(walk) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, child]) => [key, walk(child)])) : value;
  return { clean, walk };
}

/** Future flow versions must not accidentally widen the credential boundary. */
export function hasPrivateKeys(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(hasPrivateKeys);
  return Object.entries(value).some(([key, child]) => /^(?:user_?id|connection_?id|connected_?account_?id|auth_?config(?:_?id)?|headers|env|cookies?|tokens?|secrets?|password|bearerToken|authorization)$/i.test(key) || hasPrivateKeys(child));
}
