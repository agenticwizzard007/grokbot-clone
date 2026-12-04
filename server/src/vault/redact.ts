/**
 * Central vault redactor. Every plaintext vault value the server decrypts for a fill (and for an explicit reveal)
 * is registered here for a while. Transcript rows, model history and request payloads, SSE events, tool results,
 * error messages and console logs pass through scrubVault/scrubVaultDeep, which replace any registered value
 * (and its common escaped forms) with the vault reference it came from.
 *
 * Kept dependency free so low level modules (store, hub, logging) can import it without cycles.
 */

const TTL_MS = 60 * 60_000;
/** Values shorter than this are only scrubbed from the fill result itself (a CVC or "12/27" would mangle ordinary text). */
export const GLOBAL_MIN_LENGTH = 6;
const MAX_VALUES = 2000;

interface Entry { replacement: string; expiresAt: number; forms: string[] }
const entries = new Map<string, Entry>();
let pattern: RegExp | null = null;
let byForm = new Map<string, string>();

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The forms a value takes in JSON, JS source (Playwright "Ran code" output), URLs and HTML. */
function formsOf(value: string): string[] {
  const forms = new Set<string>([value]);
  const json = JSON.stringify(value).slice(1, -1);
  forms.add(json);
  forms.add(JSON.stringify(json).slice(1, -1));
  forms.add(value.replace(/\\/g, '\\\\').replace(/'/g, "\\'"));
  forms.add(value.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${'));
  try { forms.add(encodeURIComponent(value)); } catch { /* lone surrogate */ }
  forms.add(value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
  return [...forms].filter(form => form.length >= Math.min(value.length, GLOBAL_MIN_LENGTH));
}

function rebuild() {
  const at = Date.now();
  for (const [value, entry] of entries) if (entry.expiresAt <= at) entries.delete(value);
  byForm = new Map();
  for (const entry of entries.values()) for (const form of entry.forms) if (!byForm.has(form)) byForm.set(form, entry.replacement);
  // Longest first so a value containing another value is replaced whole.
  const forms = [...byForm.keys()].sort((a, b) => b.length - a.length);
  pattern = forms.length ? new RegExp(forms.map(escapeRegExp).join('|'), 'g') : null;
}

/**
 * Register a decrypted value so it is scrubbed everywhere for the next hour. `replacement` is the vault reference
 * (for example vault_<id>_password) or a neutral marker.
 */
export function registerVaultSecret(value: string, replacement: string) {
  if (typeof value !== 'string' || value.length < GLOBAL_MIN_LENGTH) return;
  if (entries.size >= MAX_VALUES && !entries.has(value)) {
    const oldest = [...entries.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt)[0];
    if (oldest) entries.delete(oldest[0]);
  }
  entries.set(value, { replacement: `[${replacement}]`, expiresAt: Date.now() + TTL_MS, forms: formsOf(value) });
  rebuild();
}

export const hasVaultSecrets = () => {
  if (!entries.size) return false;
  const at = Date.now();
  for (const entry of entries.values()) if (entry.expiresAt <= at) { rebuild(); break; }
  return entries.size > 0;
};

/** Replace registered values and any `extra` values (used for short values in a single fill result). */
export function scrubVault(text: string, extra: { value: string; replacement: string }[] = []): string {
  if (typeof text !== 'string' || !text) return text;
  let out = text;
  for (const { value, replacement } of extra) {
    if (!value) continue;
    for (const form of new Set([value, JSON.stringify(value).slice(1, -1), value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")])) {
      if (form) out = out.split(form).join(`[${replacement}]`);
    }
  }
  if (!hasVaultSecrets() || !pattern) return out;
  return out.replace(pattern, match => byForm.get(match) ?? '[vault value]');
}

/** scrubVault applied to every string in a JSON-like value. Returns the input unchanged when nothing is registered. */
export function scrubVaultDeep<T>(value: T, extra: { value: string; replacement: string }[] = []): T {
  if (!extra.length && !hasVaultSecrets()) return value;
  const walk = (v: any, depth: number): any => {
    if (depth > 64) return v;
    if (typeof v === 'string') return scrubVault(v, extra);
    if (Array.isArray(v)) { let changed = false; const out = v.map(item => { const next = walk(item, depth + 1); if (next !== item) changed = true; return next; }); return changed ? out : v; }
    if (v && typeof v === 'object' && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)) {
      let changed = false; const out: Record<string, unknown> = {};
      for (const [k, item] of Object.entries(v)) { const next = walk(item, depth + 1); if (next !== item) changed = true; out[k] = next; }
      return changed ? out : v;
    }
    if (v instanceof Error) { const message = scrubVault(v.message, extra); if (message !== v.message) { const copy = new Error(message); copy.name = v.name; return copy; } }
    return v;
  };
  return walk(value, 0);
}

/** For tests: forget every registered value. */
export function clearVaultSecrets() { entries.clear(); rebuild(); }

let consoleInstalled = false;
/** Scrub registered values from console output (server logs). Idempotent. */
export function installConsoleRedaction() {
  if (consoleInstalled) return;
  consoleInstalled = true;
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => original(...(hasVaultSecrets() ? args.map(arg => typeof arg === 'string' ? scrubVault(arg) : scrubVaultDeep(arg)) : args));
  }
}
