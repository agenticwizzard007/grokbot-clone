/**
 * R2F-002 safety net: internal identifiers (connected accounts, requests, approvals, CLI calls, Bot ids)
 * must never reach visible chat text. The server redacts at the source; this keeps older stored text clean.
 */
import { stripMcpKeys } from '../../../server/src/mcp/tool-label'; // relative so node tests load it without the @shared alias

const LABELS: Record<string, { lead: RegExp; alone: string }> = {
  ca: { lead: /\b(account|connection)$/i, alone: 'the connected account' },
  req: { lead: /\brequest$/i, alone: 'a request' },
  apr: { lead: /\bapproval$/i, alone: 'an approval' },
  cli: { lead: /\b(call|request)$/i, alone: 'a request' },
  bot: { lead: /\bbot$/i, alone: 'a Bot' },
};
// Groups: leading space, "(" right before the id, a backtick before "id:", a backtick right before the id,
// the id prefix, a backtick right after the id and ")" right after it. The replacer gives back every
// bracket and backtick it does not own: an id only removes a bracket pair that is its own aside, and a
// backtick pair that wraps only the id.
const PATTERN = /( ?)(\(\s*)?(`)?(?:\bid[:=]?\s*)?(`)?(?<![A-Za-z0-9_-])(ca|req|apr|cli|bot)_(?=[A-Za-z0-9_-]*[A-Z0-9])[A-Za-z0-9_-]{6,}(`)?(\s*\))?/g;

/** Header the coordination layer prepends to a result handed back to the requesting Bot. */
const RESULT_HEADER = /^\s*\[Internal result for request[^\]\n]*\]\s*\n?/i;

export interface StripOptions { botName?: (id: string) => string | undefined }

/** Replace internal ids with neutral words, keeping the sentence readable. */
export function stripInternalIds(text: string, options: StripOptions = {}): string {
  if (!text) return text;
  // Link targets are not prose: rewriting an id inside one (and eating the ")" that closes a
  // markdown link) breaks the link, so the URL then renders as literal text. Keep them intact.
  return text.split(LINK_TARGET).map((part, index) => index % 2 ? part : stripProse(part, options)).join('');
}

/**
 * Markdown link destinations "](...)" (one level of balanced parentheses), angle autolinks and bare
 * http(s) URLs. The capture group makes split() keep them at odd indexes.
 */
const LINK_TARGET = /(\]\((?:[^()\s]|\([^()\s]*\))*\)|<(?:https?:\/\/|mailto:)[^>\s]+>|\bhttps?:\/\/[^\s<>]+)/g;

function stripProse(text: string, options: StripOptions): string {
  if (!text) return text;
  return stripOtherIds(stripMcpKeys(text)).replace(PATTERN, (match: string, space: string, open: string | undefined, tickBeforeLabel: string | undefined, tickBefore: string | undefined, prefix: string, tickAfter: string | undefined, close: string | undefined, offset: number, whole: string) => {
    const kind = prefix.toLowerCase();
    const before = whole.slice(0, offset).trimEnd();
    // Backticks: a pair around only the id goes with it (the replacement reads as plain words); a single
    // backtick belongs to a longer code span or to the surrounding text, so it is kept where it was.
    const lead = tickBeforeLabel ?? tickBefore;
    const paired = !!lead && !!tickAfter;
    const keepLead = paired ? '' : (tickBeforeLabel ?? '') + (tickBefore ?? '');
    const keepTail = paired ? '' : tickAfter ?? '';
    // Brackets: "(" and ")" both next to the id make an aside the id owns. A lone ")" closes an earlier
    // "(" (for example a list ending with the id) and a lone "(" opens a longer aside: both are kept.
    const aside = !!open && !!close;
    const wrap = (words: string) => `${space}${open ?? ''}${keepLead}${words}${keepTail}${close ?? ''}`;
    if (kind === 'bot') {
      const id = /bot_[A-Za-z0-9_-]+/.exec(match)?.[0];
      const name = id ? options.botName?.(id) : undefined;
      // A known Bot keeps its place in the sentence, brackets included: "(QA Test Bot)".
      if (name) return wrap(name);
    }
    const label = LABELS[kind];
    // "Slack account ca_x" reads as "Slack account"; a bare id becomes a neutral noun.
    // A parenthesised id is an aside: drop it with its brackets.
    if (aside) return keepLead || keepTail ? `${space}${keepLead}${keepTail}` : '';
    if (label.lead.test(before)) return `${open ?? ''}${keepLead}${keepTail}${close ?? ''}`;
    return wrap(label.alone);
  });
}

/** Other ids the server issues (routines, tasks, goals, workflows and more): a prefix and 12 random characters. */
const OTHER_LABELS: Record<string, string> = { rt: 'routine', task: 'task', goal: 'goal', wf: 'workflow', mem: 'memory', skl: 'skill', artifact: 'file', delivery: 'delivery', mcp: 'MCP server', job: 'job', bgjob: 'background job', room: 'group chat', call: 'tool call', connect: 'connection request', send: 'message', run: 'run' };
const OTHER_PREFIXES = 'run|rt|task|goal|wf|mem|skl|skr|skpr|skp|ske|ska|artifact|delivery|mcp|mch|mrv|bgjob|job|room|call|connect|send|wake|vm|synopsis|sub|claim|checkin|coverage|manual|reconcile|usr';
const OTHER_ID = `(?:${OTHER_PREFIXES})_(?:(?=[A-Za-z0-9_-]*[A-Z0-9])|(?<=bgjob_))[A-Za-z0-9_-]{12}(?![A-Za-z0-9_-])`;
// An aside is the id alone in brackets, optionally as a whole code span: "(run_x)" or "(`run_x`)".
const OTHER_ASIDE = new RegExp(`\\s*\\(\\s*(?:\`\\b${OTHER_ID}\`|\\b${OTHER_ID})\\s*\\)`, 'g');
const OTHER_BARE = new RegExp(`(\`)?\\b(${OTHER_PREFIXES})_(?:(?=[A-Za-z0-9_-]*[A-Z0-9])|(?<=bgjob_))[A-Za-z0-9_-]{12}(?![A-Za-z0-9_-])(\`)?`, 'g');

/**
 * Ids that the first pass does not cover. An id in brackets is an aside and is dropped with them. A backtick
 * pair around only the id goes with it; a single backtick belongs to a longer code span and is kept.
 */
function stripOtherIds(text: string): string {
  return text.replace(OTHER_ASIDE, '').replace(OTHER_BARE, (_m, lead: string | undefined, prefix: string, tail: string | undefined) => {
    const word = OTHER_LABELS[prefix.toLowerCase()] ?? 'item';
    return lead && tail ? word : `${lead ?? ''}${word}${tail ?? ''}`;
  });
}

/** Agent exchange text: drop the machine header (shown as a chip instead) and any ids. */
export function displayExchangeText(text: string, options: StripOptions = {}): { text: string; result: boolean } {
  const result = RESULT_HEADER.test(text);
  return { text: stripInternalIds(text.replace(RESULT_HEADER, ''), options).trim(), result };
}

/** Visible text must never match this (R2F-002 acceptance). */
export const INTERNAL_ID_PATTERN = new RegExp(`\\b(ca|req|apr|cli|bot|${OTHER_PREFIXES})_(?:(?=[A-Za-z0-9_-]*[A-Z0-9])|(?<=bgjob_))[A-Za-z0-9_-]{6,}`);
