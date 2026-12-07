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

/** App action slugs this Bot has called. Identifiers only, never arguments or results. */
export function calledToolkits(botId: string): string[] {
  const calls = db.prepare(`SELECT json_extract(body,'$.name') name, json_extract(body,'$.args.tool_slug') slug FROM rows
    WHERE bot_id=? AND kind='tool-call' AND json_valid(body)`).all(botId) as { name: string | null; slug: string | null }[];
  const ids = new Set<string>();
  for (const call of calls) {
    const slug = call.name === 'SWARM_APPS_EXECUTE' ? call.slug : call.name;
    if (typeof slug === 'string' && ACTION.test(slug) && !INTERNAL.test(slug)) ids.add(toolkitOf(slug));
  }
  return [...ids].filter(validToolkit);
}

const toolPrefix = (server: McpServer) => `mcp_${createHash('sha256').update(server.id).digest('hex').slice(0, 12)}_`;
/** MCP servers assigned to this Bot by id, or whose tools this Bot has called. Servers for all Bots are excluded otherwise. */
export function botMcpServers(userId: string, botId: string): McpServer[] {
  const names = new Set((db.prepare(`SELECT DISTINCT json_extract(body,'$.name') name FROM rows WHERE bot_id=? AND kind='tool-call' AND json_valid(body)
    AND json_extract(body,'$.name') LIKE 'mcp\\_%' ESCAPE '\\'`).all(botId) as { name: string }[]).map(r => r.name));
  return listMcpServers(userId).filter(server => server.config.botIds?.includes(botId) || [...names].some(name => name?.startsWith(toolPrefix(server))));
}

export function botToolkits(botId: string, input: { texts: string[]; checkToolSlugs: string[]; eventToolkits: string[] }): string[] {
  const ids = new Set<string>(calledToolkits(botId));
  for (const text of input.texts) for (const id of explicitToolkits(text)) ids.add(id);
  for (const slug of input.checkToolSlugs) if (ACTION.test(slug) && !INTERNAL.test(slug)) ids.add(toolkitOf(slug));
  for (const id of input.eventToolkits) if (validToolkit(id)) ids.add(id);
  return [...ids].sort();
}
