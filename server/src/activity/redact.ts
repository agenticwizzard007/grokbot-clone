/**
 * Secret redaction for activity shown to people: tool arguments, results and
 * run errors. Pure functions, shared by the server (before anything is stored
 * or streamed) and the web app (defense in depth when rendering).
 *
 * Two passes: by key name (an object key or a `key=value` / `key: value` pair
 * that names a secret) and by value pattern (well known token formats, bearer
 * credentials, private keys, credentials inside URLs and connection strings).
 */
export const REDACTED = '[redacted]';

/** Key names that always hold a secret. Matched against the whole key, case insensitive. */
const SECRET_KEY = new RegExp([
  String.raw`(?:x[_-]?)?api[_-]?key`, String.raw`apikey`, String.raw`(?:access|refresh|id|auth|bearer|session|csrf|xsrf|oauth|github|slack|bot|app|client|personal[_-]?access)?[_-]?token`,
  String.raw`tokens?`, String.raw`secret`, String.raw`[a-z_-]*[_-]secret`, String.raw`client[_-]?secret`, String.raw`pass(?:word|wd|phrase)?`, String.raw`[a-z_-]*[_-]password`, String.raw`pwd`,
  String.raw`authorization`, String.raw`proxy[_-]?authorization`, String.raw`auth`, String.raw`credentials?`, String.raw`(?:set[_-]?)?cookies?`, String.raw`session(?:[_-]?id)?`,
  String.raw`private[_-]?key`, String.raw`priv[_-]?key`, String.raw`ssh[_-]?key`, String.raw`signing[_-]?key`, String.raw`secret[_-]?key`, String.raw`access[_-]?key(?:[_-]?id)?`, String.raw`encryption[_-]?key`,
  String.raw`(?:auth(?:orization)?|verification|mfa|otp|2fa|one[_-]?time|sms|login|device|oauth)[_-]?code`, String.raw`otp`, String.raw`totp`, String.raw`pin`, String.raw`cvv`, String.raw`cvc`, String.raw`code[_-]?verifier`,
  String.raw`connection[_-]?string`, String.raw`conn[_-]?str`, String.raw`database[_-]?url`, String.raw`db[_-]?url`, String.raw`dsn`, String.raw`signature`, String.raw`sig`, String.raw`webhook[_-]?secret`,
].join('|'), 'i');
const isSecretKey = (key: string) => new RegExp(`^(?:${SECRET_KEY.source})$`, 'i').test(key.trim());

/** Value patterns that are secrets wherever they appear. */
const VALUE_PATTERNS: RegExp[] = [
  // PEM private keys, whole block.
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  // JSON Web Tokens.
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  // Provider key formats.
  /\b(?:sk|pk|rk)[-_](?:live|test|proj|ant|or)[-_][A-Za-z0-9_-]{8,}/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
  /\bxapp-[A-Za-z0-9-]{10,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\bya29\.[0-9A-Za-z_-]{20,}/g,
  /\bxai-[A-Za-z0-9]{20,}/g,
  /\bhf_[A-Za-z0-9]{20,}/g,
  /\bnpm_[A-Za-z0-9]{30,}/g,
  /\bshpat_[a-fA-F0-9]{20,}/g,
  /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g,
];

/** `Authorization: Bearer x`, `Cookie: a=b` and similar header lines. */
const HEADER_LINE = /\b((?:proxy-)?authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token)(\s*[:=]\s*)("?)[^\r\n"]+\3/gi;
/** Bare bearer or basic credentials. */
const SCHEME_CREDENTIAL = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/g;
/** Credentials in URLs and connection strings: scheme://user:password@host. */
const URL_CREDENTIAL = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s:/@"']+):([^\s@/"']+)@/gi;
/** Secret query parameters. */
const QUERY_SECRET = /([?&#](?:access_token|refresh_token|id_token|token|api_key|apikey|key|password|secret|client_secret|code|sig|signature|auth)=)[^&#\s"']+/gi;
/** `key=value`, `key: value` and `"key": "value"` pairs in free text where the key names a secret. */
const PAIR = new RegExp(String.raw`(["']?)\b(${SECRET_KEY.source})\1(\s*[:=]\s*)(["']?)([^\s"',;&}]+)\4`, 'gi');

/** Redacts secrets in free text. */
export function redactText(text: string): string {
  if (!text) return text;
  // Structured JSON needs key-aware redaction, including values with spaces.
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') return JSON.stringify(redactValue(parsed), null, 2);
  } catch { /* Continue with free-text patterns. */ }
  let out = text;
  for (const pattern of VALUE_PATTERNS) out = out.replace(pattern, REDACTED);
  out = out.replace(HEADER_LINE, (_m, name: string, sep: string, quote: string) => `${name}${sep}${quote}${REDACTED}${quote}`);
  out = out.replace(SCHEME_CREDENTIAL, (_m, scheme: string) => `${scheme} ${REDACTED}`);
  out = out.replace(URL_CREDENTIAL, (_m, scheme: string, user: string) => `${scheme}${user}:${REDACTED}@`);
  out = out.replace(QUERY_SECRET, (_m, prefix: string) => `${prefix}${REDACTED}`);
  // Quoted free-text secrets may contain whitespace or escaped quotes.
  const quotedPair = new RegExp(String.raw`(["']?)\b(${SECRET_KEY.source})\1(\s*[:=]\s*)(["'])((?:\\.|(?!\4)[^\\])*)\4`, 'gi');
  out = out.replace(quotedPair, (_m, q1: string, key: string, sep: string, q2: string) => `${q1}${key}${q1}${sep}${q2}${REDACTED}${q2}`);
  out = out.replace(PAIR, (match, q1: string, key: string, sep: string, q2: string, value: string) =>
    value === REDACTED || value.startsWith('[redacted') ? match : `${q1}${key}${q1}${sep}${q2}${REDACTED}${q2}`);
  return out;
}

/** Redacts secrets in any JSON-like value: secret keys lose their value, strings pass through redactText. */
export function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 12) return REDACTED;
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map(item => redactValue(item, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = isSecretKey(key) && item !== null && item !== undefined && item !== '' && typeof item !== 'boolean'
        ? REDACTED
        : redactValue(item, depth + 1);
    }
    return out;
  }
  return value;
}

export { isSecretKey };
