import { webUrlTokens } from './webUrlTokens';

/** External source links must be ordinary web URLs, with no embedded credentials. */
export function externalHref(value: string | undefined): string | undefined {
  if (!value || !/^https?:\/\//i.test(value) || /[\u0000-\u0020<>]/.test(value)) return;
  try {
    const url = new URL(value);
    if (!url.username && !url.password) return url.href;
  } catch { /* Invalid URL remains text. */ }
}

/** Relative Markdown navigation retains base behavior, including protocol-relative web URLs. */
export function relativeMarkdownHref(value: string | undefined): string | undefined {
  if (!value || /^[a-z][a-z\d+.-]*:/i.test(value) || /[\u0000-\u0020\u007f\\]/.test(value)) return;
  try {
    if (externalHref(new URL(value, 'https://relative.invalid/').href)) return value;
  } catch { /* Invalid relative destination remains text. */ }
}

/** Preserve the full result text, including JSON, while linking its web URLs. */
export function linkedText(text: string): { text: string; href?: string }[] {
  const parts: { text: string; href?: string }[] = [];
  let end = 0;
  for (const { index, url: value } of webUrlTokens(text)) {
    const href = externalHref(value);
    if (!href) continue;
    parts.push({ text: text.slice(end, index) }, { text: value, href });
    end = index + value.length;
  }
  parts.push({ text: text.slice(end) });
  return parts;
}
