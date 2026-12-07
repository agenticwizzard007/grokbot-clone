import { createHash } from 'node:crypto';
import { db } from '../db.js';
import { APP_CATEGORIES } from '../app-catalog.js';
import { listMcpServers, type McpServer } from '../mcp/store.js';

/**
 * What this one Bot actually uses, never what the account has connected.
 * Sources: the Bot's own tool-call history, explicit app action slugs (GMAIL_SEND_EMAIL) or
 * `toolkit: slug` declarations in its own text, routine check tool slugs and event trigger toolkits.
 * App names in prose are never matched: "Gmail is off limits" must not require Gmail.
 */
const ACTION = /^[A-Z][A-Z0-9]*_[A-Z0-9_]{1,180}$/;
const INTERNAL = /^(?:SWARM|COMPOSIO|MCP)_/;
const KNOWN = new Set([...APP_CATEGORIES.flatMap(c => c.slugs), 'hackernews', 'googlecalendar', 'googledrive', 'googlesheets', 'github', 'gmail', 'linkedin', 'notion', 'slack']);
export const toolkitOf = (slug: string) => slug.split('_')[0].toLowerCase();
const validToolkit = (id: string) => /^[a-z][a-z0-9_-]{0,79}$/.test(id);
/** A negation earlier in the same clause ("never use GMAIL_SEND_EMAIL") is not a requirement. */
const negated = (text: string, index: number) => /\b(?:not|never|avoid|without|exclude|excluding|don't|do not|no)\b[^,;.!?\n]*$/i.test(text.slice(Math.max(0, index - 100), index));

/** Toolkits named by explicit action slugs or toolkit declarations in a Bot's own text. */
export function explicitToolkits(text: string): string[] {
  const ids = new Set<string>();
  for (const match of text.matchAll(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g)) {
    const slug = match[0], id = toolkitOf(slug);
    if (!ACTION.test(slug) || INTERNAL.test(slug) || negated(text, match.index!)) continue;
    // A known toolkit prefix, or a TOOLKIT_VERB_OBJECT action. Two part constants such as MAX_RESULTS are not apps.
    if (KNOWN.has(id) || slug.split('_').filter(Boolean).length >= 3) ids.add(id);
  }
  for (const match of text.matchAll(/\btoolkit\s*[:=]\s*["']?([a-z][a-z0-9_-]*)/gi)) if (!negated(text, match.index!)) ids.add(match[1].toLowerCase());
  return [...ids].filter(validToolkit);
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
function calledNames(botId: string): Set<string> {
  const names = new Set<string>();
  // SQL projects call envelopes, never results, runtime output or account connection snapshots.
  for (const row of db.prepare(`SELECT json_extract(body,'$.name') name, json_extract(body,'$.args') args FROM rows
    WHERE bot_id=? AND kind='tool-call' AND json_valid(body)`).iterate(botId) as Iterable<{name: unknown; args: unknown}>) {
    for (const name of executedNames(row.name, row.args)) names.add(name);
  }
  for (const row of db.prepare(`SELECT json_extract(item,'$.name') name, json_extract(item,'$.arguments') args FROM llm_items
    WHERE bot_id=? AND json_valid(item) AND json_extract(item,'$.type')='function_call'`).iterate(botId) as Iterable<{name: unknown; args: unknown}>) {
    for (const name of executedNames(row.name, row.args)) names.add(name);
  }
  return names;
}
/** App action slugs this Bot has called, including discovered and legacy batch calls. */
export function calledToolkits(botId: string): string[] {
  return [...new Set([...calledNames(botId)].filter(name => ACTION.test(name) && !INTERNAL.test(name)).map(toolkitOf))].filter(validToolkit);
}

const toolPrefix = (server: McpServer) => `mcp_${createHash('sha256').update(server.id).digest('hex').slice(0, 12)}_`;
/** MCP servers assigned to this Bot, or whose tools it has called, including older revisions. */
export function botMcpServers(userId: string, botId: string): McpServer[] {
  const names = [...calledNames(botId)].filter(name => name.startsWith('mcp_'));
  return listMcpServers(userId).filter(server => server.config.botIds?.includes(botId) || names.some(name => name.startsWith(toolPrefix(server))));
}

export function botToolkits(botId: string, input: { texts: string[]; checkToolSlugs: string[]; eventToolkits: string[] }): string[] {
  const ids = new Set<string>(calledToolkits(botId));
  for (const text of input.texts) for (const id of explicitToolkits(text)) ids.add(id);
  for (const slug of input.checkToolSlugs) if (ACTION.test(slug) && !INTERNAL.test(slug)) ids.add(toolkitOf(slug));
  for (const id of input.eventToolkits) if (validToolkit(id)) ids.add(id);
  return [...ids].sort();
}
