import { INTERNAL_ID_PATTERN } from './stripInternalIds';

/**
 * Visible text for a bare URL. The href always stays exact (an internal id in it is what makes the link
 * work), but the text must never print an internal id: a link to a Bot's live screen reads "the live
 * screen", any other URL with an id reads as its site name. Null means the URL itself is fine to show.
 */
export function urlLabel(href: string): string | null {
  let url: URL;
  try { url = new URL(href); } catch { return INTERNAL_ID_PATTERN.test(href) ? 'link' : null; }
  if (url.searchParams.has('screen') && (url.pathname === '/' || url.pathname === '')) return 'the live screen';
  return INTERNAL_ID_PATTERN.test(href) ? url.hostname || 'link' : null;
}

/** The Bot id of a link to this app's own live screen (/?screen=<botId>), opened in the in-app viewer. */
export function inAppScreen(href: string): string | null {
  if (typeof location === 'undefined') return null;
  try {
    const url = new URL(href);
    return url.origin === location.origin && (url.pathname === '/' || url.pathname === '') ? url.searchParams.get('screen') : null;
  } catch { return null; }
}

/** Bare http(s) URLs in plain text, with trailing sentence punctuation and unbalanced ")" left outside. */
export function splitUrls(text: string): Array<string | { href: string }> {
  const parts: Array<string | { href: string }> = [];
  let last = 0;
  for (const match of text.matchAll(/\bhttps?:\/\/[^\s<>"]+/g)) {
    let href = match[0];
    for (;;) {
      if (/[.,;:!?'*_]$/.test(href)) { href = href.slice(0, -1); continue; }
      if (href.endsWith(')') && (href.match(/\(/g)?.length ?? 0) < (href.match(/\)/g)?.length ?? 0)) { href = href.slice(0, -1); continue; }
      break;
    }
    const start = match.index ?? 0;
    if (start > last) parts.push(text.slice(last, start));
    parts.push({ href });
    last = start + href.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

export type LinkPart = string | { href: string; label: string };

/**
 * Plain text split into text and labelled links. When the text right before a URL already names it
 * ("sign in on the live screen: https://...?screen=bot_..."), that phrase becomes the link and the URL is
 * not repeated, so the sentence reads "sign in on the live screen." A colon that only introduced the URL
 * becomes the sentence's period when the line ends there.
 */
export function linkParts(text: string): LinkPart[] {
  const parts: LinkPart[] = [];
  const split = splitUrls(text);
  for (let index = 0; index < split.length; index++) {
    const part = split[index];
    if (typeof part === 'string') { parts.push(part); continue; }
    const label = urlLabel(part.href);
    const before = parts.at(-1);
    const named = label && typeof before === 'string' ? before.match(new RegExp(`(^|\\s)(${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})(\\s*:)?\\s*$`, 'i')) : null;
    if (named && typeof before === 'string') {
      const start = (named.index ?? 0) + named[1].length;
      parts[parts.length - 1] = before.slice(0, start);
      if (!parts[parts.length - 1]) parts.pop();
      parts.push({ href: part.href, label: named[2] });
      const after = split[index + 1];
      if (named[3] && (after === undefined || (typeof after === 'string' && /^\s*(\n|$)/.test(after)))) parts.push('.');
      continue;
    }
    parts.push({ href: part.href, label: label ?? part.href });
  }
  return parts;
}
