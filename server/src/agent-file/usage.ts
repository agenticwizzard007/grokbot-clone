import { createHash } from 'node:crypto';
import { db } from '../db.js';
import { isKnownToolkit } from '../tool-activity.js';
import { APP_CATEGORIES } from '../app-catalog.js';
import { listMcpServers, type McpServer } from '../mcp/store.js';

/**
 * What this one Bot actually uses, never what the account has connected.
 * Sources: the Bot's own tool-call history, explicit app action slugs (GMAIL_SEND_EMAIL) or
 * `toolkit: slug` declarations in its own text, routine check tool slugs and event trigger toolkits.
 * App names in prose are never matched: "Gmail is off limits" must not require Gmail.
 */
// Kept identical to flow/usage.ts toolkitOfSlug at PR #444 (9a7353d6) until that helper lands.
const CATALOG = new Set([...APP_CATEGORIES.flatMap(c => c.slugs), 'hackernews']);
const known = (id: string, extra: ReadonlySet<string>) => CATALOG.has(id) || extra.has(id) || isKnownToolkit(id);
const SLUG = /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/;
export function toolkitOfSlug(slug: string, options: { trusted?: boolean; extra?: ReadonlySet<string> } = {}): string | null {
  if (!SLUG.test(slug) || /^(SWARM|COMPOSIO)_/.test(slug)) return null;
  const parts = slug.toLowerCase().split('_'), extra = options.extra ?? new Set<string>();
  for (let i = parts.length - 1; i >= 1; i--) { const id = parts.slice(0, i).join('_'); if (known(id, extra)) return id; }
  return options.trusted ? parts[0] : null;
}
export const toolkitOf = (slug: string, extra?: ReadonlySet<string>) => toolkitOfSlug(slug, { trusted: true, extra }) ?? slug.split('_')[0].toLowerCase();
const validToolkit = (id: string) => /^[a-z][a-z0-9_-]{0,79}$/.test(id);
const negated = (text: string, index: number) => /\b(?:not|never|avoid|without|exclude|don't|do not|no)\b[^,;.!?\n]*$/i.test(text.slice(Math.max(0, index - 100), index));

/** Explicit action references need a known toolkit; prose app names and arbitrary constants do not count. */
export function explicitToolkits(text: string, extra: ReadonlySet<string> = new Set()): string[] {
  const ids = new Set<string>();
  for (const match of text.matchAll(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g)) {
    const id = toolkitOfSlug(match[0], { extra });
    // Monday is a real catalog toolkit, but MONDAY_9AM is a time, not an action.
    const action = id ? match[0].slice(id.length + 1) : '';
    if (id && /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/.test(action) && !negated(text, match.index!)) ids.add(id);
  }
  for (const match of text.matchAll(/\btoolkit\s*[:=]\s*["']?([a-z][a-z0-9_]*)(?![\w-])/gi)) if (!negated(text, match.index!)) ids.add(match[1].toLowerCase());
  return [...ids];
}

const object = (value: unknown): Record<string, unknown> => {
  if (typeof value === 'string') { try { return object(JSON.parse(value)); } catch { return {}; } }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
};
/** Only execution envelopes are inspected. Prose, search queries and tool results are never usage. */
function executedNames(name: unknown, rawArgs: unknown, depth = 0): string[] {
  if (typeof name !== 'string' || depth > 2) return [];
  const args = object(rawArgs);
  if (name === 'tool_call') return executedNames(args.tool_name, args.arguments, depth + 1);
  if (name === 'SWARM_APPS_EXECUTE') return typeof args.tool_slug === 'string' ? [args.tool_slug] : [];
  if (name === 'COMPOSIO_MULTI_EXECUTE_TOOL') {
    const calls = args.tools ?? args.tool_calls ?? args.actions;
    return Array.isArray(calls) ? calls.flatMap(call => {
      const c = object(call), slug = c.tool_slug ?? c.slug ?? c.name ?? c.tool;
      return typeof slug === 'string' ? [slug] : [];
    }) : [];
  }
  return [name];
}
export const TOOL_CALL_WINDOW = 500;
export function calledNames(botId: string): Set<string> {
  const names = new Set<string>();
  // The existing primary keys (bot_id,generation,seq/idx) support both reverse scans without sorting.
  // Transcript calls are primary. Model-only history can fill the remaining slots, never exceed the window.
  const calls = db.prepare(`SELECT json_extract(body,'$.name') name, json_extract(body,'$.args') args FROM (
    SELECT body FROM rows WHERE bot_id=? AND kind='tool-call' ORDER BY generation DESC,seq DESC LIMIT ?
  ) WHERE json_valid(body)`).all(botId, TOOL_CALL_WINDOW) as {name: unknown; args: unknown}[];
  if (calls.length < TOOL_CALL_WINDOW) calls.push(...db.prepare(`SELECT json_extract(item,'$.name') name, json_extract(item,'$.arguments') args FROM (
    SELECT item FROM llm_items WHERE bot_id=? AND json_valid(item) AND json_extract(item,'$.type')='function_call'
    ORDER BY generation DESC,idx DESC LIMIT ?
  )`).all(botId, TOOL_CALL_WINDOW - calls.length) as {name: unknown; args: unknown}[]);
  for (const call of calls) for (const name of executedNames(call.name, call.args)) names.add(name);
  return names;
}
export function botUsageContext(userId: string, botId: string) {
  const names = calledNames(botId), extra = new Set<string>();
  // Snapshot slugs only validate explicit references. They never become requirements by themselves.
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='flow_connection_snapshots'").get()) {
    const row = db.prepare('SELECT snapshot FROM flow_connection_snapshots WHERE user_id=?').get(userId) as {snapshot: string} | undefined;
    try {
      const connections = JSON.parse(row?.snapshot ?? '[]');
      if (Array.isArray(connections)) for (const c of connections) if (typeof c?.id === 'string' && validToolkit(c.id.toLowerCase())) extra.add(c.id.toLowerCase());
    } catch { /* A corrupt optional snapshot is not usage evidence. */ }
  }
  for (const name of names) { const id = toolkitOfSlug(name, { trusted: true, extra }); if (id) extra.add(id); }
  return { names, extra };
}
type UsageContext = ReturnType<typeof botUsageContext>;

const toolPrefix = (server: McpServer) => `mcp_${createHash('sha256').update(server.id).digest('hex').slice(0, 12)}_`;
/** MCP servers assigned to this Bot, or whose tools it has called, including older revisions. */
export function botMcpServers(userId: string, botId: string, usage = botUsageContext(userId, botId)): McpServer[] {
  const names = [...usage.names].filter(name => name.startsWith('mcp_'));
  return listMcpServers(userId).filter(server => server.config.botIds?.includes(botId) || names.some(name => name.startsWith(toolPrefix(server))));
}

export function botToolkits(usage: UsageContext, input: { texts: string[]; checkToolSlugs: string[]; eventToolkits: string[] }): string[] {
  const ids = new Set<string>();
  for (const name of usage.names) { const id = toolkitOfSlug(name, { trusted: true, extra: usage.extra }); if (id) ids.add(id); }
  for (const text of input.texts) for (const id of explicitToolkits(text, usage.extra)) ids.add(id);
  for (const slug of input.checkToolSlugs) { const id = toolkitOfSlug(slug, { trusted: true, extra: usage.extra }); if (id) ids.add(id); }
  for (const id of input.eventToolkits) if (validToolkit(id)) ids.add(id);
  return [...ids].sort();
}
