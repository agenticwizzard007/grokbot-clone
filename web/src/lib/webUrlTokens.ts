/** Also embedded in the standalone CLI bridge. The parity test prevents its generated copy drifting. */
export function webUrlTokens(text: string): { index: number; url: string }[] {
  const tokens: { index: number; url: string }[] = [];
  const starts = /https?:\/\//gi;
  const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  for (let match; (match = starts.exec(text));) {
    const closers: string[] = [];
    let end = starts.lastIndex;
    for (; end < text.length; end++) {
      const char = text[end];
      if (/[\s"<>`\\]/.test(char)) break;
      if (pairs[char]) closers.push(pairs[char]);
      else if (')]}'.includes(char)) {
        if (closers.at(-1) !== char) break;
        closers.pop();
      }
    }
    // Commas, apostrophes and Markdown punctuation are valid inside a URL, only trim its tail.
    // Walk backwards once; an unanchored suffix regex retries long interior runs in V8.
    let urlEnd = end;
    while (urlEnd > match.index && ".,;:!?'*_~".includes(text[urlEnd - 1])) urlEnd--;
    const url = text.slice(match.index, urlEnd);
    if (url.length > match[0].length) tokens.push({ index: match.index, url });
    starts.lastIndex = end;
  }
  return tokens;
}
