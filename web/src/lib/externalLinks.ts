/** External source links must be ordinary web URLs, with no embedded credentials. */
export function externalHref(value: string | undefined): string | undefined {
  if (!value || !/^https?:\/\//i.test(value) || /[\u0000-\u0020<>]/.test(value)) return;
  try {
    const url = new URL(value);
    if (!url.username && !url.password) return url.href;
  } catch { /* Invalid URL remains text. */ }
}

/** Preserve the full result text, including JSON, while linking its web URLs. */
export function linkedText(text: string): { text: string; href?: string }[] {
  const parts: { text: string; href?: string }[] = [];
  let end = 0;
  for (const match of text.matchAll(/https?:\/\/(?:\[redacted\]|[^\s<>"'`\\[\]{},])+/gi)) {
    let value = match[0];
    // Parentheses belong to many page paths. Trim only sentence punctuation and unmatched closers.
    while (/[.,;:!?]$/.test(value) || (value.endsWith(')') && value.split(')').length > value.split('(').length)) value = value.slice(0, -1);
    const href = externalHref(value);
    if (!href) continue;
    parts.push({ text: text.slice(end, match.index) }, { text: value, href });
    end = match.index + value.length;
  }
  parts.push({ text: text.slice(end) });
  return parts;
}
