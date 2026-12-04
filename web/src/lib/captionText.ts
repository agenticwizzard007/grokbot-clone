/**
 * Captions for file names in a narrow space: break only after separators, never inside a word,
 * and when the whole name does not fit in two lines, shorten the middle while keeping the start,
 * the part that tells this file apart from its neighbours (banner-01 vs banner-02) and the extension.
 */

/** Pieces that may be separated by a line break: each ends after _ - . or a space. The last dot stays with its extension. */
export function nameTokens(name: string): string[] {
  const lastDot = name.lastIndexOf('.');
  const tokens: string[] = [];
  let start = 0;
  for (let i = 0; i < name.length; i++) {
    if (/[_\-. ]/.test(name[i]) && i !== lastDot && i < name.length - 1) { tokens.push(name.slice(start, i + 1)); start = i + 1; }
  }
  tokens.push(name.slice(start));
  return tokens.filter(Boolean);
}

/** The first token where this name differs from any other name shown with it, or undefined. */
export function distinguishingToken(name: string, others: readonly string[]): number | undefined {
  const own = nameTokens(name);
  let first: number | undefined;
  for (const other of others) {
    if (other === name) continue;
    const theirs = nameTokens(other);
    const index = own.findIndex((token, i) => token !== theirs[i]);
    if (index >= 0 && (first === undefined || index < first)) first = index;
  }
  return first;
}

export const ELLIPSIS = '…';

/** Greedy line filling at piece boundaries, as the browser does with <wbr> and no breaks inside words. */
export function fitsLines(pieces: readonly string[], width: number, measure: (text: string) => number, lines = 2): boolean {
  let used = 1, current = 0;
  for (const piece of pieces) {
    const w = measure(piece);
    if (w > width) return false;
    if (current + w > width) { used++; current = w; }
    else current += w;
    if (used > lines) return false;
  }
  return true;
}

/**
 * The pieces to show for a name in `width` pixels and two lines: the whole name when it fits,
 * otherwise the longest start, distinguishing middle and end that fit, joined by an ellipsis.
 * Returns undefined when nothing sensible fits (the stylesheet then clamps the full name).
 */
export function captionPieces(name: string, others: readonly string[], width: number, measure: (text: string) => number, lines = 2): string[] | undefined {
  const tokens = nameTokens(name);
  if (fitsLines(tokens, width, measure, lines)) return tokens;
  const n = tokens.length, d = distinguishingToken(name, others);
  let best: { pieces: string[]; score: number } | undefined;
  const consider = (head: number, midStart: number, midEnd: number, tail: number) => {
    const pieces = [...tokens.slice(0, head)];
    if (midEnd > midStart) { if (midStart > head) pieces.push(ELLIPSIS); pieces.push(...tokens.slice(midStart, midEnd)); }
    const before = midEnd > midStart ? midEnd : head;
    if (tail > before) pieces.push(ELLIPSIS);
    pieces.push(...tokens.slice(Math.max(tail, before)));
    // Most characters wins; keeping the word before the distinguishing part (banner- in banner-01) matters more.
    const label = d !== undefined && d > 0 && (d - 1 < head || (midEnd > midStart && d - 1 >= midStart) || d - 1 >= tail) ? 60 : 0;
    const score = pieces.filter(piece => piece !== ELLIPSIS).join('').length * 4 + head + label;
    if ((!best || score > best.score) && fitsLines(pieces, width, measure, lines)) best = { pieces, score };
  };
  for (let head = 1; head < n; head++) {
    for (let tail = head; tail < n; tail++) {
      // The distinguishing token must stay visible: in the start, the end, or a middle part.
      if (d === undefined || d < head || d >= tail) consider(head, head, head, tail);
      else for (let midStart = head; midStart <= d; midStart++) for (let midEnd = d + 1; midEnd <= tail; midEnd++) consider(head, midStart, midEnd, tail);
    }
  }
  return best?.pieces;
}
