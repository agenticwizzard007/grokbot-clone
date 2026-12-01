export interface ImageReference {
  raw: string;
  title?: string;
  context?: string;
  explicit: boolean;
}

export function decodeEntities(text: string) {
  return text.replace(/&(?:amp|quot|lt|gt|apos|nbsp|#39);/gi, ref =>
    ({ '&amp;': '&', '&quot;': '"', '&lt;': '<', '&gt;': '>', '&apos;': "'", '&nbsp;': ' ', '&#39;': "'" })[ref.toLowerCase()] ?? ref);
}

const ignored = /<!--[\s\S]*?(?:-->|(?![\s\S]))|<(?<rawTag>script|style|template|textarea|pre)\b[^<>]*>[\s\S]*?(?:<\/\k<rawTag>\s*>|(?![\s\S]))/;
const tag = /<(?<closing>\/)?(?<tag>[a-z][\w:-]*)(?=\s|\/?>)(?<attrs>(?:[^<>"']|"[^"]*"|'[^']*')*)>/;
const fence = /^ {0,3}(?<fence>`{3,}|~{3,})[^\r\n]*(?:\r?\n|$)[\s\S]*?(?:^ {0,3}\k<fence>[~`]*[ \t]*(?:\r?\n|$)|(?![\s\S]))/;
const heading = /^ {0,3}#{1,6}[ \t]+(?<heading>[^\r\n]+)|^ {0,3}(?<setext>[^\s#<>][^\r\n]*)\r?\n {0,3}(?:=+|-+)[ \t]*(?=\r?$)/;
const link = /(?<image>!)?\[(?<text>[^\]\n]*)\]\(<?(?<url>[^\s)>]+)>?(?:\s+"[^"]*")?\)/;
const htmlTokens = new RegExp([ignored.source, tag.source].join('|'), 'gi');
const markdownTokens = new RegExp([fence.source, ignored.source, heading.source, tag.source, link.source].join('|'), 'gim');

function imageAttrs(text: string) {
  const attrs = new Map<string, string>();
  for (const attr of text.matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+)))?/g)) {
    const name = attr[1].toLowerCase();
    if (!attrs.has(name)) attrs.set(name, decodeEntities(attr[2] ?? attr[3] ?? attr[4] ?? ''));
  }
  return attrs;
}

type Figure = { refs: ImageReference[]; caption?: string };
const contextText = (text: string) => decodeEntities(text).replace(/\s+/g, ' ').trim().slice(0, 180);
const combinedContext = (...values: (string | undefined)[]) => [...new Set(values.filter(Boolean))].join(' · ') || undefined;

/** Extract only image references and adjacent authored context from an inert document. */
export function documentReferences(body: string, html: boolean): ImageReference[] {
  const refs: ImageReference[] = [];
  const sections: { name: string; previous: string }[] = [];
  const figures: Figure[] = [];
  let section = '';
  let label: { name: string; text: string } | undefined;
  let offset = 0;

  function add(raw: string, title: string | undefined, explicit: boolean, extra?: string) {
    const ref = { raw, title: title?.slice(0, 180), explicit, context: combinedContext(section, extra?.slice(0, 180)) };
    refs.push(ref);
    figures.at(-1)?.refs.push(ref);
  }

  for (const token of body.matchAll(html ? htmlTokens : markdownTokens)) {
    const groups = token.groups!;
    if (label && label.text.length < 360) label.text += body.slice(offset, Math.min(token.index, offset + 360 - label.text.length));
    offset = token.index + token[0].length;
    const name = groups.tag?.toLowerCase();
    if (name && groups.closing) {
      if (label?.name === name) {
        const text = contextText(label.text);
        if (name === 'figcaption') {
          const figure = figures.at(-1);
          if (figure) figure.caption = text;
        } else if (text) section = text;
        label = undefined;
      }
      if (name === 'figure') {
        const figure = figures.pop();
        if (figure?.caption) for (const ref of figure.refs) ref.context = combinedContext(ref.context, figure.caption);
      }
      if (sections.at(-1)?.name === name) section = sections.pop()!.previous;
      continue;
    }
    if (groups.heading || groups.setext) section = contextText((groups.heading ?? groups.setext).replace(/[ \t]+#+[ \t]*$/, ''));
    if (groups.url) add(groups.url, groups.text, Boolean(groups.image));
    if (!name) continue;
    if (name === 'section' || name === 'article' || name === 'aside') {
      sections.push({ name, previous: section });
      section = contextText(imageAttrs(groups.attrs).get('aria-label') ?? '') || section;
    }
    if (name === 'figure') figures.push({ refs: [] });
    if (/^h[1-6]$/.test(name) || name === 'figcaption') label = { name, text: '' };
    if (name === 'img') {
      const attrs = imageAttrs(groups.attrs), raw = attrs.get('src'), title = attrs.get('title');
      if (raw) add(raw, attrs.get('alt') || title, true, title);
    }
  }
  return refs;
}
