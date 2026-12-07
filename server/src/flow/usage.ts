import { createHash } from 'node:crypto';
import { listMcpServers } from '../mcp/store.js';
import { APP_CATEGORIES } from '../app-catalog.js';
import { appName, isKnownToolkit } from '../tool-activity.js';
import { liveState, parse, safeText } from './facts.js';
import { one, rows } from './storage.js';
import type { FlowNode } from './model-types.js';

export interface UsedApp { id: string; name: string; attention?: boolean; status: 'connected' | 'needs reconnect' | 'not connected' | 'status unknown'; lastUsed: number | null; state: FlowNode['state']; evidence: string; lastError: string | null; lastStatus?: string }
export interface ToolUse { name: string; slug: string | null; at: number; status: string; error?: string | null }
/** Usage evidence is the newest calls only, so a read stays bounded however long the transcript grows. */
export const TOOL_CALL_WINDOW = 500;

export function botToolUses(botId: string): ToolUse[] {
  // Jobs write into the same transcript. Project identifiers only, never tool arguments/results.
  const calls = rows('rows', `SELECT json_extract(body,'$.name') name, json_extract(body,'$.args.tool_slug') slug, created_at at, json_extract(body,'$.status') status,
    CASE WHEN json_extract(body,'$.status') IN ('error','uncertain','interrupted') THEN json_extract(body,'$.summary') ELSE NULL END error
    FROM (SELECT body,created_at FROM rows WHERE bot_id=? AND kind='tool-call' ORDER BY created_at DESC LIMIT ${TOOL_CALL_WINDOW}) WHERE json_valid(body)`, botId) as ToolUse[];
  calls.push(...rows('tool_dispatches', `SELECT tool name,NULL slug,created_at at,state status FROM tool_dispatches WHERE bot_id=? ORDER BY created_at DESC LIMIT ${TOOL_CALL_WINDOW}`, botId) as ToolUse[]);
  return calls.filter(c => typeof c.name === 'string').sort((a, b) => b.at - a.at).slice(0, TOOL_CALL_WINDOW);
}

const CATALOG = new Set([...APP_CATEGORIES.flatMap(c => c.slugs), 'hackernews']);
const known = (id: string, extra: ReadonlySet<string>) => CATALOG.has(id) || extra.has(id) || isKnownToolkit(id);
const SLUG = /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/;
// Times, numbers and periods are not actions: 9AM, 0900, 30M, Q3, 2026.
const NOT_ACTION = /^(?:\d+[a-z]{0,3}|q[1-4]|h[12]|fy\d{2,4})$/;
/**
 * Toolkit of an app action slug such as GMAIL_SEND_EMAIL or MICROSOFT_TEAMS_SEND_MESSAGE.
 * The toolkit must be known: the catalog or curated list, the account's connections, or this bot's
 * recorded calls (passed in extra). The longest known prefix wins. The remainder must read as an
 * action, so time-like tokens such as MONDAY_9AM are not slugs. Only a recorded call (`recorded`)
 * may name a toolkit outside those sets, because the call itself proves the action exists.
 */
export function toolkitOfSlug(slug: string, options: { recorded?: boolean; extra?: ReadonlySet<string> } = {}): string | null {
  if (!SLUG.test(slug) || /^(SWARM|COMPOSIO)_/.test(slug)) return null;
  const parts = slug.toLowerCase().split('_').filter(Boolean), extra = options.extra ?? new Set<string>();
  const action = (from: number) => parts.slice(from).some(part => /^[a-z][a-z0-9]*$/.test(part) && part.length >= 2 && !NOT_ACTION.test(part));
  for (let i = parts.length - 1; i >= 1; i--) { const id = parts.slice(0, i).join('_'); if (known(id, extra)) return action(i) ? id : null; }
  return options.recorded && action(1) ? parts[0] : null;
}

const negated = (text: string, index: number) => /\b(?:not|never|avoid|without|exclude|don't|do not|no)\b[^,;.!?\n]*$/i.test(text.slice(Math.max(0, index - 100), index));
/**
 * Apps a definition explicitly names. Only two forms count: an app action slug (GITHUB_LIST_COMMITS) and a
 * toolkit declaration (toolkit: github). App names in prose never count, so "Gmail is not an input",
 * "every Monday" or "stripe-like" add nothing.
 */
export function referencedToolkits(text: string, extra: ReadonlySet<string> = new Set()): string[] {
  const ids = new Set<string>();
  for (const match of text.matchAll(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g)) {
    const id = toolkitOfSlug(match[0], { extra });
    if (id && !negated(text, match.index!)) ids.add(id);
  }
  for (const match of text.matchAll(/\btoolkit\s*[:=]\s*["']?([a-z][a-z0-9_]*)(?![\w-])/gi)) if (!negated(text, match.index!)) ids.add(match[1].toLowerCase());
  return [...ids];
}

export interface DefinitionSources { text: string; eventSlugs: string[]; checkSlugs: string[] }
/** Explicit app references in this bot's own definition: setup brief, skills, routine prompts, event triggers and checks. */
/** Account connection ids, used only to validate explicit slugs, never to add apps. */
export const connectedToolkits = (userId: string) => new Set(connectionSnapshot(userId).connections.map(c => c.id.toLowerCase()));
export function definitionToolkits(source: DefinitionSources, extra: ReadonlySet<string> = new Set()): string[] {
  return [...new Set([
    ...referencedToolkits(source.text, extra),
    ...[...source.eventSlugs, ...source.checkSlugs].flatMap(slug => toolkitOfSlug(slug, { extra }) ?? []),
  ])];
}

export function connectionSnapshot(userId: string) {
  const snapshot = one('flow_connection_snapshots', 'SELECT snapshot FROM flow_connection_snapshots WHERE user_id=?', userId) as { snapshot: string } | undefined;
  return { known: !!snapshot, connections: parse<{ id: string; name: string; attention?: boolean }[]>(snapshot?.snapshot, []) };
}

const mcpPrefix = (id: string) => `mcp_${createHash('sha256').update(id).digest('hex').slice(0, 12)}_`;
export function readBotUsage(userId: string, botId: string, definition: DefinitionSources, calls = botToolUses(botId)) {
  const { known: connectionsKnown, connections } = connectionSnapshot(userId);
  const extra = new Set(connections.map(c => c.id.toLowerCase()));
  const used = new Map<string, ToolUse>();
  for (const call of calls) {
    const slug = call.name === 'SWARM_APPS_EXECUTE' ? call.slug : call.name;
    const id = typeof slug === 'string' ? toolkitOfSlug(slug, { recorded: true, extra }) : null;
    if (id && !used.has(id)) used.set(id, call);
  }
  // Toolkits this bot actually called also validate slugs in its definition.
  for (const id of used.keys()) extra.add(id);
  const apps: UsedApp[] = [...new Set([...used.keys(), ...definitionToolkits(definition, extra)])].sort().map(id => {
    const connection = connections.find(c => c.id.toLowerCase() === id), call = used.get(id);
    const status = connection ? connection.attention ? 'needs reconnect' : 'connected' : connectionsKnown ? 'not connected' : 'status unknown';
    return { id, name: safeText(connection?.name ?? appName(id) ?? id, 60), status, attention: status !== 'connected', lastUsed: call?.at ?? null,
      state: status !== 'connected' ? 'attention' : liveState(call?.status), evidence: call ? 'Tool-call history' : 'Configured reference', lastError: call?.error ? safeText(call.error, 160) : null, lastStatus: call?.status };
  });
  const mcp = listMcpServers(userId).flatMap(server => {
    const prefix = mcpPrefix(server.id), call = calls.find(c => c.name.startsWith(prefix));
    if (!call && !server.config.botIds?.includes(botId)) return [];
    return [{ id: server.id, name: safeText(server.config.name, 60), enabled: server.config.enabled, attention: !!server.error || !server.checkedAt,
      lastUsed: call?.at ?? null, state: !server.config.enabled ? 'paused' as const : server.error || !server.checkedAt ? 'attention' as const : liveState(call?.status),
      lastError: server.error ? safeText(server.error, 160) : call?.error ? safeText(call.error, 160) : null, lastStatus: call?.status, status: !server.config.enabled ? 'Paused' : server.error ? 'Needs reconnect' : server.checkedAt ? 'Connected' : 'Not checked' }];
  });
  const builtins = [
    ['Browser', /^(?:(?:browser|browse)(?:_|$)|open_browser$)/i], ['Computer', /^(?:computer|desktop)(?:_|$)/i],
    ['Files', /^(?:read_file|write_file|edit_file|list_files|save_file|show_image|file_)/i],
    ['Shell', /^(?:shell|exec_command|bash|terminal)(?:_|$)/i], ['Web search', /^(?:web_search|web_fetch|search_web|fetch_url|read_url)$/i],
  ] as const;
  const builtin = builtins.flatMap(([name, pattern]) => { const call = calls.find(c => pattern.test(c.name)); return call ? [{ name, lastUsed: call.at, state: liveState(call.status), error: call.error ? safeText(call.error, 160) : null }] : []; });
  return { apps, mcp, builtin, connectionsKnown };
}
