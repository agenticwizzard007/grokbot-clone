import { humanizeKey } from './actionPreview';
import { plainBodyText } from './PreviewBody';

/** One plain line in an approval card's Details: "Label: value". */
export interface DetailLine {
  label: string;
  /** Full plain value. */
  value: string;
  /** First 300 characters with an ellipsis, present only when value is longer. */
  short?: string;
}
export interface DetailGroup { title?: string; lines: DetailLine[] }

export const DETAIL_TEXT_LIMIT = 300;
export const DETAIL_LIST_LIMIT = 5;
export const HIDDEN = 'Hidden';

type ObjectValue = Record<string, unknown>;
const isObject = (value: unknown): value is ObjectValue => !!value && typeof value === 'object' && !Array.isArray(value);

/** Words, first letter capital: `recipient_email` and `recipientEmail` become "Recipient email".
 * Acronyms such as URL or ID keep their capitals unless the whole key is upper case. */
export function detailLabel(key: string): string {
  const words = humanizeKey(key).replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return key;
  const shouting = key === key.toUpperCase();
  const text = words.map(word => !shouting && word.length > 1 && word === word.toUpperCase() ? word : word.toLowerCase()).join(' ');
  return text[0].toUpperCase() + text.slice(1);
}
const innerLabel = (key: string) => {
  const label = detailLabel(key);
  return /^[A-Z][A-Z]/.test(label) ? label : label[0].toLowerCase() + label.slice(1);
};

const secretWords = new Set(['token', 'tokens', 'password', 'passwords', 'passwd', 'secret', 'secrets', 'key', 'keys', 'authorization', 'cookie', 'cookies']);
const tokenLimits = /^(max|min)[_-]?(completion[_-]?|output[_-]?|new[_-]?)?tokens?$|^tokens?[_-]?(count|limit)$|^max(Completion|Output|New)?Tokens?$/i;
/** Keys that look like credentials. Their values are never shown in the plain summary. */
export function isSecretKey(key: string): boolean {
  if (tokenLimits.test(key)) return false;
  const words = detailLabel(key).toLowerCase().split(/\s+/);
  if (words.some(word => secretWords.has(word))) return true;
  return /token|password|passwd|secret|apikey|authorization|cookie/i.test(key.replace(/[\s_-]+/g, ''));
}

function scalar(value: unknown): string | undefined {
  if (value === null || value === undefined) return 'None';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  if (typeof value === 'string') return value === '' ? 'Empty' : plainBodyText(value);
  return undefined;
}

function list(items: unknown[], item: (value: unknown) => string): string {
  if (!items.length) return 'None';
  const shown = items.slice(0, DETAIL_LIST_LIMIT).map(item);
  const separator = items.some(isObject) ? '; ' : ', ';
  const rest = items.length - shown.length;
  return shown.join(separator) + (rest > 0 ? ` and ${rest} more` : '');
}

/** A value two levels down: scalars and plain lists stay readable, deeper structure stays in Raw. */
function deep(value: unknown): string {
  const plain = scalar(value);
  if (plain !== undefined) return plain;
  if (Array.isArray(value)) return value.every(v => scalar(v) !== undefined) ? list(value, v => scalar(v)!) : `${value.length} ${value.length === 1 ? 'item' : 'items'}`;
  const size = Object.keys(value as ObjectValue).length;
  return size ? `${size} ${size === 1 ? 'field' : 'fields'}, see Raw` : 'None';
}

/** An object one level down: "key value, key value". A single field shows just its value. */
function flat(entry: ObjectValue, single = false): string {
  const entries = Object.entries(entry);
  if (!entries.length) return 'None';
  if (single && entries.length === 1) return isSecretKey(entries[0][0]) ? HIDDEN : deep(entries[0][1]);
  return entries.map(([key, value]) => `${innerLabel(key)} ${isSecretKey(key) ? HIDDEN : deep(value)}`).join(', ');
}

/** The plain value for one argument, before truncation. */
export function detailValue(value: unknown): string {
  const plain = scalar(value);
  if (plain !== undefined) return plain;
  if (Array.isArray(value)) return list(value, item => isObject(item) ? flat(item, true) : deep(item));
  return flat(value as ObjectValue);
}

export function detailLine(key: string, value: unknown): DetailLine {
  const label = detailLabel(key);
  if (isSecretKey(key)) return { label, value: HIDDEN };
  const text = detailValue(value);
  const chars = Array.from(text);
  return chars.length > DETAIL_TEXT_LIMIT ? { label, value: text, short: `${chars.slice(0, DETAIL_TEXT_LIMIT).join('')}…` } : { label, value: text };
}

const linesFor = (args: unknown): DetailLine[] => isObject(args)
  ? Object.entries(args).map(([key, value]) => detailLine(key, value))
  : args === undefined ? [] : [detailLine('value', args)];

/** Plain summary of the arguments an approval will run with. Presentation only: the
 * original args are never changed. App envelopes unwrap the same way toolPreviews does. */
export function approvalDetails(raw: unknown): DetailGroup[] {
  if (isObject(raw) && Array.isArray(raw.tools)) {
    return raw.tools.map((item, index) => {
      const entry = isObject(item) ? item : {};
      const name = [entry.tool_slug, entry.tool, entry.name].find(v => typeof v === 'string' && v) as string | undefined;
      return { title: name ? detailLabel(name) : `Action ${index + 1}`, lines: linesFor(entry.arguments ?? entry.args ?? item) };
    });
  }
  if (isObject(raw) && isObject(raw.arguments)) return [{ lines: linesFor(raw.arguments) }];
  if (isObject(raw) && isObject(raw.args)) return [{ lines: linesFor(raw.args) }];
  return [{ lines: linesFor(raw) }];
}
