import { inflateRawSync, inflateSync, unzipSync } from 'node:zlib';
import type { UploadKind } from './policy.js';

/**
 * Text from an uploaded file for the model. Pure JavaScript with node:zlib only: PDF text operators
 * (with ToUnicode maps), Word and Excel XML inside the zip, and UTF-8 text as is. Anything this cannot
 * read returns an explicit reason so the model is told the truth instead of guessing.
 */
export const MAX_EXTRACTED_CHARS = 60_000;
const MAX_UNZIPPED = 40 * 1024 * 1024;

export type Extracted = { ok: true; text: string; truncated: boolean } | { ok: false; reason: string };

export function extractText(kind: UploadKind, data: Buffer, maxChars = MAX_EXTRACTED_CHARS): Extracted {
  try {
    const text = kind === 'text' ? new TextDecoder('utf-8').decode(data).replace(/^﻿/, '')
      : kind === 'pdf' ? pdfText(data)
      : kind === 'docx' ? docxText(data)
      : kind === 'xlsx' ? xlsxText(data)
      : '';
    const clean = text.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    if (!clean) return { ok: false, reason: kind === 'pdf' ? 'it has no extractable text (it may be scanned images)' : 'it has no readable text' };
    return clean.length > maxChars ? { ok: true, text: clean.slice(0, maxChars), truncated: true } : { ok: true, text: clean, truncated: false };
  } catch (error) {
    return { ok: false, reason: error instanceof ExtractError ? error.message : 'the file could not be parsed' };
  }
}

class ExtractError extends Error {}

// ---------- zip (docx, xlsx) ----------

/** Entries of a zip archive, inflated on demand with a total size cap against zip bombs. */
export function readZip(data: Buffer): Map<string, () => Buffer> {
  let end = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 65_557); i--) if (data.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  if (end < 0) throw new ExtractError('the file is not a valid Office document');
  const count = data.readUInt16LE(end + 10);
  let offset = data.readUInt32LE(end + 16);
  const entries = new Map<string, () => Buffer>();
  let budget = MAX_UNZIPPED;
  for (let n = 0; n < count && offset + 46 <= data.length; n++) {
    if (data.readUInt32LE(offset) !== 0x02014b50) break;
    const method = data.readUInt16LE(offset + 10), compressed = data.readUInt32LE(offset + 20), size = data.readUInt32LE(offset + 24);
    const nameLength = data.readUInt16LE(offset + 28), extra = data.readUInt16LE(offset + 30), comment = data.readUInt16LE(offset + 32);
    const local = data.readUInt32LE(offset + 42);
    const name = data.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    offset += 46 + nameLength + extra + comment;
    entries.set(name, () => {
      if (local + 30 > data.length || data.readUInt32LE(local) !== 0x04034b50) throw new ExtractError('the file is not a valid Office document');
      const start = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
      const raw = data.subarray(start, start + compressed);
      if (size > budget) throw new ExtractError('the document is too large to read');
      const out = method === 0 ? raw : method === 8 ? inflateRawSync(raw, { maxOutputLength: Math.max(1, budget) }) : null;
      if (!out) throw new ExtractError('the document uses an unsupported compression');
      budget -= out.length;
      return out;
    });
  }
  return entries;
}

const entities = (s: string) => s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (_, e: string) =>
  e === 'lt' ? '<' : e === 'gt' ? '>' : e === 'amp' ? '&' : e === 'quot' ? '"' : e === 'apos' ? "'"
    : String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)));

function docxText(data: Buffer): string {
  const zip = readZip(data);
  const parts = ['word/document.xml', ...[...zip.keys()].filter(k => /^word\/(header|footer|footnotes|endnotes)\d*\.xml$/.test(k)).sort()];
  return parts.filter(p => zip.has(p)).map(p => {
    const xml = zip.get(p)!().toString('utf8');
    let text = '';
    for (const m of xml.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\/>|<w:br[^>]*\/>|<\/w:p>|<\/w:tc>/g)) {
      text += m[1] !== undefined ? entities(m[1]) : m[0] === '<w:tab/>' || m[0] === '</w:tc>' ? '\t' : '\n';
    }
    return text;
  }).join('\n\n');
}

function xlsxText(data: Buffer): string {
  const zip = readZip(data);
  const read = (name: string) => zip.has(name) ? zip.get(name)!().toString('utf8') : '';
  const shared = [...read('xl/sharedStrings.xml').matchAll(/<si>([\s\S]*?)<\/si>/g)]
    .map(m => entities([...m[1].matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map(t => t[1]).join('')));
  const names = [...read('xl/workbook.xml').matchAll(/<sheet\s[^>]*name="([^"]*)"/g)].map(m => entities(m[1]));
  const sheets = [...zip.keys()].filter(k => /^xl\/worksheets\/sheet\d+\.xml$/.test(k)).sort((a, b) => Number(/\d+/.exec(a.slice(14))![0]) - Number(/\d+/.exec(b.slice(14))![0]));
  const column = (ref: string) => [.../^[A-Z]+/.exec(ref)?.[0] ?? 'A'].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
  const csv = (v: string) => /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  return sheets.map((sheet, index) => {
    const rows = [...read(sheet).matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)].map(r => {
      const cells: string[] = [];
      for (const c of r[1].matchAll(/<c\s([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = c[1], body = c[2] ?? '';
        const ref = /r="([A-Z]+\d+)"/.exec(attrs)?.[1] ?? '', type = /t="(\w+)"/.exec(attrs)?.[1];
        const v = /<v>([^<]*)<\/v>/.exec(body)?.[1];
        const value = type === 's' ? shared[Number(v)] ?? '' : type === 'inlineStr' ? entities([...body.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map(t => t[1]).join('')) : entities(v ?? '');
        cells[ref ? column(ref) : cells.length] = value;
      }
      return Array.from(cells, v => csv(v ?? '')).join(',');
    }).filter(line => line.replace(/,/g, '').trim());
    return `Sheet: ${names[index] ?? `Sheet ${index + 1}`}\n${rows.join('\n')}`;
  }).join('\n\n');
}

// ---------- pdf ----------

interface PdfObject { dict: string; stream?: Buffer }

function decodeStream(dict: string, raw: Buffer): Buffer | undefined {
  const filters = [...(/\/Filter\s*(\[[^\]]*\]|\/\w+)/.exec(dict)?.[1] ?? '').matchAll(/\/(\w+)/g)].map(m => m[1]);
  let out = raw;
  for (const filter of filters) {
    if (filter !== 'FlateDecode' && filter !== 'Fl') return undefined;
    try { out = inflateSync(out, { maxOutputLength: MAX_UNZIPPED }); }
    catch { try { out = unzipSync(out, { finishFlush: 2, maxOutputLength: MAX_UNZIPPED }); } catch { return undefined; } }
  }
  return out;
}

function pdfObjects(data: Buffer): Map<number, PdfObject> {
  const text = data.toString('latin1');
  const objects = new Map<number, PdfObject>();
  const pattern = /(\d+)\s+\d+\s+obj\b/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    const start = match.index + match[0].length;
    const end = text.indexOf('endobj', start);
    if (end < 0) break;
    const body = text.slice(start, end);
    const streamAt = body.search(/\bstream\r?\n/);
    if (streamAt < 0) { objects.set(Number(match[1]), { dict: body }); pattern.lastIndex = end; continue; }
    const dict = body.slice(0, streamAt);
    const dataStart = start + streamAt + (body[streamAt + 6] === '\r' ? 8 : 7);
    const length = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(dict);
    let dataEnd = length ? dataStart + Number(length[1]) : -1;
    if (dataEnd < 0 || text.slice(dataEnd, dataEnd + 12).trim().slice(0, 9) !== 'endstream') dataEnd = text.lastIndexOf('endstream', end);
    const stream = decodeStream(dict, data.subarray(dataStart, Math.max(dataStart, dataEnd)));
    objects.set(Number(match[1]), { dict, stream });
    pattern.lastIndex = end;
  }
  // Compressed object streams hold font dictionaries in newer PDFs.
  for (const object of [...objects.values()]) {
    if (!/\/Type\s*\/ObjStm/.test(object.dict) || !object.stream) continue;
    const first = Number(/\/First\s+(\d+)/.exec(object.dict)?.[1] ?? 0);
    const content = object.stream.toString('latin1');
    const header = content.slice(0, first).trim().split(/\s+/).map(Number);
    for (let i = 0; i + 1 < header.length; i += 2) {
      const from = first + header[i + 1], to = i + 3 < header.length ? first + header[i + 3] : content.length;
      if (!objects.has(header[i])) objects.set(header[i], { dict: content.slice(from, to) });
    }
  }
  return objects;
}

/** bfchar and bfrange entries of a ToUnicode CMap, keyed by the code's hex string. */
function parseCMap(cmap: string): { map: Map<string, string>; width: number } {
  const map = new Map<string, string>();
  const utf16 = (hex: string) => { let s = ''; for (let i = 0; i + 3 < hex.length + 1 && i < hex.length; i += 4) s += String.fromCharCode(parseInt(hex.slice(i, i + 4).padEnd(4, '0'), 16)); return s; };
  let width = 1;
  for (const block of cmap.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]*)>/g)) { map.set(m[1].toLowerCase(), utf16(m[2])); width = Math.max(width, m[1].length / 2); }
  }
  for (const block of cmap.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(<[0-9a-fA-F]*>|\[[^\]]*\])/g)) {
      const low = parseInt(m[1], 16), high = parseInt(m[2], 16), size = m[1].length;
      width = Math.max(width, size / 2);
      if (high - low > 65_535) continue;
      const targets = m[3].startsWith('[') ? [...m[3].matchAll(/<([0-9a-fA-F]*)>/g)].map(t => t[1]) : null;
      const base = targets ? 0 : parseInt(m[3].slice(1, -1) || '0', 16);
      for (let code = low; code <= high; code++) {
        const key = code.toString(16).padStart(size, '0');
        map.set(key, targets ? utf16(targets[code - low] ?? '') : utf16((base + code - low).toString(16).padStart(Math.max(4, m[3].length - 2), '0')));
      }
    }
  }
  return { map, width };
}

function pdfText(data: Buffer): string {
  if (/\/Encrypt\s/.test(data.subarray(Math.max(0, data.length - 4096)).toString('latin1')) || /\/Encrypt\s+\d+\s+\d+\s+R/.test(data.toString('latin1'))) {
    throw new ExtractError('the PDF is encrypted');
  }
  const objects = pdfObjects(data);
  const ref = (s: string | undefined) => s ? objects.get(Number(s)) : undefined;
  // Font resource name -> ToUnicode map. Names are per page, but most PDFs reuse them consistently.
  const fonts = new Map<string, { map: Map<string, string>; width: number }>();
  for (const object of objects.values()) {
    const block = /\/Font\s*(<<[\s\S]*?>>|\d+\s+\d+\s+R)/.exec(object.dict)?.[1];
    if (!block) continue;
    const entries = block.startsWith('<<') ? block : ref(/^(\d+)/.exec(block)?.[1])?.dict ?? '';
    for (const m of entries.matchAll(/\/([^\s/<>[\]()]+)\s+(\d+)\s+\d+\s+R/g)) {
      if (fonts.has(m[1])) continue;
      const font = ref(m[2]);
      const toUnicode = ref(/\/ToUnicode\s+(\d+)\s+\d+\s+R/.exec(font?.dict ?? '')?.[1]);
      if (toUnicode?.stream) fonts.set(m[1], parseCMap(toUnicode.stream.toString('latin1')));
    }
  }
  const pages: string[] = [];
  for (const object of objects.values()) {
    if (!object.stream || /\/Type\s*\/(ObjStm|XRef|XObject|Metadata)|\/Subtype\s*\/Image|\/Length1/.test(object.dict)) continue;
    const content = object.stream.toString('latin1');
    if (!/\bBT\b/.test(content) || !/T[jJ]\b/.test(content)) continue;
    pages.push(contentText(content, fonts));
  }
  return pages.join('\n\n');
}

function literal(s: string): number[] {
  const bytes: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch !== '\\') { bytes.push(ch.charCodeAt(0) & 0xff); continue; }
    const next = s[++i];
    if (next === undefined) break;
    const escapes: Record<string, number> = { n: 10, r: 13, t: 9, b: 8, f: 12, '(': 40, ')': 41, '\\': 92 };
    if (next in escapes) bytes.push(escapes[next]);
    else if (/[0-7]/.test(next)) { let oct = next; while (oct.length < 3 && /[0-7]/.test(s[i + 1] ?? '')) oct += s[++i]; bytes.push(parseInt(oct, 8) & 0xff); }
    else if (next === '\r') { if (s[i + 1] === '\n') i++; }
    else if (next !== '\n') bytes.push(next.charCodeAt(0) & 0xff);
  }
  return bytes;
}

function decodeBytes(bytes: number[], font: { map: Map<string, string>; width: number } | undefined): string {
  if (!font) return String.fromCharCode(...bytes);
  let out = '';
  for (let i = 0; i < bytes.length; i += font.width) {
    const key = bytes.slice(i, i + font.width).map(b => b.toString(16).padStart(2, '0')).join('');
    out += font.map.get(key) ?? (font.width === 1 ? String.fromCharCode(bytes[i]) : '');
  }
  return out;
}

function contentText(content: string, fonts: Map<string, { map: Map<string, string>; width: number }>): string {
  let out = '', font: { map: Map<string, string>; width: number } | undefined;
  const operands: (string | number[] | (number[] | number)[])[] = [];
  const tokens = /\((?:\\[\s\S]|[^\\()]|\((?:\\[\s\S]|[^\\()])*\))*\)|<[0-9a-fA-F\s]*>|\[|\]|\/[^\s/<>[\]()]+|[-+]?\d*\.?\d+|[A-Za-z'"*]+/g;
  let array: (number[] | number)[] | null = null;
  const bytesOf = (token: string): number[] => {
    if (token.startsWith('(')) return literal(token.slice(1, -1));
    const hex = token.slice(1, -1).replace(/\s+/g, '');
    return ((hex.length % 2 ? `${hex}0` : hex).match(/../g) ?? []).map(h => parseInt(h, 16));
  };
  const newline = () => { if (out && !out.endsWith('\n')) out += '\n'; };
  for (const [token] of content.matchAll(tokens)) {
    if (token === '[') { array = []; continue; }
    if (token === ']') { if (array) operands.push(array); array = null; continue; }
    if (token.startsWith('(') || token.startsWith('<')) { const bytes = bytesOf(token); if (array) array.push(bytes); else operands.push(bytes); continue; }
    if (/^[-+]?\d*\.?\d+$/.test(token)) { if (array) array.push(Number(token)); else operands.push(token); continue; }
    if (token.startsWith('/')) { operands.push(token); continue; }
    switch (token) {
      case 'Tf': font = fonts.get(String(operands.at(-2) ?? '').slice(1)); break;
      case 'Tj': case "'": case '"': {
        if (token !== 'Tj') newline();
        const bytes = operands.at(-1);
        if (Array.isArray(bytes)) out += decodeBytes(bytes as number[], font);
        break;
      }
      case 'TJ': {
        const items = operands.at(-1);
        if (Array.isArray(items)) for (const item of items as (number[] | number)[]) {
          if (typeof item === 'number') { if (item < -200 && !out.endsWith(' ')) out += ' '; }
          else out += decodeBytes(item, font);
        }
        break;
      }
      case 'Td': case 'TD': { const ty = Number(operands.at(-1)); if (Math.abs(ty) > 0.01) newline(); break; }
      case 'T*': case 'ET': newline(); break;
      case 'Tm': newline(); break;
    }
    if (!array) operands.length = 0;
  }
  return out;
}
