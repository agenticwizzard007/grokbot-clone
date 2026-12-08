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
const SECRET_KEY_PARTS = [
  String.raw`(?:x[_-]?)?api[_-]?key`, String.raw`apikey`, String.raw`(?:access|refresh|id|auth|bearer|session|csrf|xsrf|oauth|github|slack|bot|app|client|personal[_-]?access)?[_-]?token`,
  String.raw`tokens?`, String.raw`secret`, String.raw`[a-z_-]*[_-]secret`, String.raw`client[_-]?secret`, String.raw`pass(?:word|wd|phrase)?`, String.raw`[a-z_-]*[_-]password`, String.raw`pwd`,
  String.raw`authorization`, String.raw`proxy[_-]?authorization`, String.raw`auth`, String.raw`credentials?`, String.raw`(?:set[_-]?)?cookies?`, String.raw`session(?:[_-]?id)?`,
  String.raw`private[_-]?key`, String.raw`priv[_-]?key`, String.raw`ssh[_-]?key`, String.raw`signing[_-]?key`, String.raw`secret[_-]?key`, String.raw`access[_-]?key(?:[_-]?id)?`, String.raw`encryption[_-]?key`,
  String.raw`(?:auth(?:orization)?|verification|mfa|otp|2fa|one[_-]?time|sms|login|device|oauth)[_-]?code`, String.raw`otp`, String.raw`totp`, String.raw`pin`, String.raw`cvv`, String.raw`cvc`, String.raw`code[_-]?verifier`,
  String.raw`connection[_-]?string`, String.raw`conn[_-]?str`, String.raw`database[_-]?url`, String.raw`db[_-]?url`, String.raw`dsn`, String.raw`signature`, String.raw`sig`, String.raw`webhook[_-]?secret`,
];
const SECRET_KEY = new RegExp(SECRET_KEY_PARTS.join('|'), 'i');
const SECRET_KEY_EXACT = new RegExp(`^(?:${SECRET_KEY.source})$`, 'i');
const isSecretKey = (key: string) => SECRET_KEY_EXACT.test(key.trim());

const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
const JWT_START = /\beyJ/g;
const JWT_CHAR = /[A-Za-z0-9_-]/;

/** Each base64url run is scanned at most three times, even with overlapping eyJ prefixes. */
function redactJwt(text: string): string {
  const runEnd = (start: number) => {
    while (start < text.length && JWT_CHAR.test(text[start])) start++;
    return start;
  };
  const parts: string[] = [];
  let cursor = 0;
  JWT_START.lastIndex = 0;
  for (let match; (match = JWT_START.exec(text));) {
    const first = runEnd(JWT_START.lastIndex);
    // Later prefixes in this same run have less room and the same following dots.
    JWT_START.lastIndex = first;
    if (first - match.index < 11 || text[first] !== '.') continue;
    const second = runEnd(first + 1);
    if (second - first < 9 || text[second] !== '.') continue;
    const third = runEnd(second + 1);
    if (third - second < 9) continue;
    parts.push(text.slice(cursor, match.index), REDACTED);
    cursor = JWT_START.lastIndex = third;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}

/** Value patterns that are secrets wherever they appear. */
const VALUE_PATTERNS: RegExp[] = [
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
const URL_CREDENTIAL = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s:/@"']+):([^\s@/"']+)@/iy;
/** Secret query parameters. */
const QUERY_SECRET = /([?&#](?:access_token|refresh_token|id_token|token|api_key|apikey|key|password|secret|client_secret|code|sig|signature|auth)=)[^&#\s"']+/gi;
/** `key=value`, `key: value` and `"key": "value"` pairs in free text where the key names a secret. */
const PAIR = new RegExp(String.raw`(["']?)\b(${SECRET_KEY.source})\1(\s*[:=]\s*)(["']?)([^\s"',;&}]+)\4`, 'iy');
const QUOTED_PAIR = new RegExp(String.raw`(["']?)\b(${SECRET_KEY.source})\1(\s*[:=]\s*)(["'])((?:\\.|(?!\4)[^\\])*)\4`, 'iy');
const FIXED_SECRET_KEYS = SECRET_KEY_PARTS.filter(part => !part.startsWith('[a-z_-]*')).join('|');
const SECRET_PAIR_STARTS = new RegExp(String.raw`(?=(["']?)\b(?:${FIXED_SECRET_KEYS})\1\s*[:=])`, 'gi');
const SECRET_KEY_RUN = /[a-z_-]+/gi;
const SECRET_KEY_END = /[_-](?:secret|password)$/i;
const WORD_CHAR = /\w/;
const ASCII_LETTER = /[a-z]/i;
const SCHEME_RUN = /[a-z0-9+.-]+/gi;

/** Locate possible keys once, rather than retrying a long hyphenated prefix at every word boundary. */
function secretPairStarts(text: string): Uint8Array {
  const starts = new Uint8Array(text.length);
  // matchAll clones these regexes; their shared lastIndex remains zero.
  for (const match of text.matchAll(SECRET_PAIR_STARTS)) starts[match.index!] = 1;
  for (const match of text.matchAll(SECRET_KEY_RUN)) {
    if (!SECRET_KEY_END.test(match[0])) continue;
    const end = match.index! + match[0].length;
    for (let i = match.index!; i < end; i++) {
      if (WORD_CHAR.test(text[i]) === WORD_CHAR.test(text[i - 1] ?? '')) continue;
      starts[i] = 1;
      if (text[i - 1] === '"' || text[i - 1] === "'") starts[i - 1] = 1;
      break;
    }
  }
  return starts;
}

function redactPairs(text: string, quoted: boolean): string {
  const starts = secretPairStarts(text);
  const pattern = quoted ? QUOTED_PAIR : PAIR;
  const parts: string[] = [];
  let cursor = 0;
  for (let i = 0; i < text.length; i++) {
    if (!starts[i]) continue;
    pattern.lastIndex = i;
    const match = pattern.exec(text);
    if (!match) continue;
    const [full, q1, key, sep, q2, value] = match;
    const end = pattern.lastIndex;
    const replacement = !quoted && (value === REDACTED || value.startsWith('[redacted'))
      ? full : `${q1}${key}${q1}${sep}${q2}${REDACTED}${q2}`;
    parts.push(text.slice(cursor, i), replacement);
    cursor = end; i = end - 1;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}

function redactUrlCredentials(text: string): string {
  const runs = SCHEME_RUN, credential = URL_CREDENTIAL;
  runs.lastIndex = 0;
  const parts: string[] = [];
  let cursor = 0;
  for (let match; (match = runs.exec(text));) {
    if (!text.startsWith('://', runs.lastIndex)) continue;
    let start = match.index;
    while (start < runs.lastIndex && (!ASCII_LETTER.test(text[start]) || WORD_CHAR.test(text[start - 1] ?? ''))) start++;
    if (start === runs.lastIndex) continue;
    credential.lastIndex = start;
    const found = credential.exec(text);
    if (!found) continue;
    parts.push(text.slice(cursor, start), `${found[1]}${found[2]}:${REDACTED}@`);
    cursor = runs.lastIndex = credential.lastIndex;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}

/** Redacts secrets in free text. */
export function redactText(text: string): string {
  if (!text) return text;
  // Structured JSON needs key-aware redaction, including values with spaces.
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') return JSON.stringify(redactValue(parsed), null, 2);
  } catch { /* Continue with free-text patterns. */ }
  // Preserve the original pass order: PEM, JWT, provider tokens, then credentials.
  let out = redactJwt(text.replace(PRIVATE_KEY, REDACTED));
  for (const pattern of VALUE_PATTERNS) out = out.replace(pattern, REDACTED);
  out = out.replace(HEADER_LINE, (_m, name: string, sep: string, quote: string) => `${name}${sep}${quote}${REDACTED}${quote}`);
  out = out.replace(SCHEME_CREDENTIAL, (_m, scheme: string) => `${scheme} ${REDACTED}`);
  out = redactUrlCredentials(out);
  out = out.replace(QUERY_SECRET, (_m, prefix: string) => `${prefix}${REDACTED}`);
  // Quoted free-text secrets may contain whitespace or escaped quotes.
  out = redactPairs(out, true);
  out = redactPairs(out, false);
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
