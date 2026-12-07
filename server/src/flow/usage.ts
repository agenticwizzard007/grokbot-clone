import { createHash } from 'node:crypto';
import { db } from '../db.js';
import { listMcpServers } from '../mcp/store.js';
import { APP_CATEGORIES } from '../app-catalog.js';
import { appName, appToolLabel } from '../tool-activity.js';
import { liveState, parse, safeText } from './facts.js';
import { hasTable } from './storage.js';
import type { FlowNode } from './model-types.js';

export interface UsedApp { id: string; name: string; attention?: boolean; status: 'connected' | 'needs reconnect' | 'not connected' | 'status unknown'; lastUsed: number | null; state: FlowNode['state']; evidence: string; lastError: string | null; lastStatus?: string }
export interface ToolUse { name: string; slug: string | null; at: number; status: string; error?: string | null }
export function botToolUses(botId: string): ToolUse[] {
  // Jobs write into the same transcript. Project identifiers only, never tool arguments/results.
  const calls = db.prepare(`SELECT json_extract(body,'$.name') name, json_extract(body,'$.args.tool_slug') slug,
    created_at at, json_extract(body,'$.status') status, CASE WHEN json_extract(body,'$.status') IN ('error','uncertain','interrupted') THEN json_extract(body,'$.summary') ELSE NULL END error FROM rows WHERE bot_id=? AND kind='tool-call' AND json_valid(body) ORDER BY created_at DESC`).all(botId) as ToolUse[];
  if (hasTable('tool_dispatches')) calls.push(...db.prepare(`SELECT tool name,NULL slug,created_at at,state status FROM tool_dispatches WHERE bot_id=?`).all(botId) as ToolUse[]);
  return calls.sort((a,b) => b.at - a.at);
}
export function referencedToolkits(text: string, candidates: { id: string; name: string }[] = []): string[] {
  const ids = new Set<string>();
  const affirmed = (index:number) => !/\b(?:not|never|avoid|without|exclude|don't|no)\b[^,;.!?\n]*$/i.test(text.slice(Math.max(0,index-100),index));
  for (const match of text.matchAll(/\b([A-Z][A-Z0-9]*)_[A-Z0-9_]+\b/g)) if (!/^(SWARM|COMPOSIO)_/.test(match[0]) && affirmed(match.index!) && appToolLabel(match[0])) ids.add(match[1].toLowerCase());
  for (const match of text.matchAll(/\btoolkit\s*[:=]\s*["']?([a-z][a-z0-9_-]*)/gi)) if(affirmed(match.index!)) ids.add(match[1].toLowerCase());
  const known = [...new Set([...APP_CATEGORIES.flatMap(c=>c.slugs),'hackernews'])];
  for (const candidate of [...known.map(id => ({ id, name: appName(id)! })), ...candidates]) {
    const escaped = [candidate.id, candidate.name].map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    const matches=[...text.matchAll(new RegExp(`\\b(?:${escaped})\\b`, 'gi'))];
    const ambiguous=['linear','notion','zoom','outlook','sentry','slack'].includes(candidate.id.toLowerCase());
    if(matches.some(match=>affirmed(match.index!) && (!ambiguous || match[0]===candidate.name || /\b(?:use|using|via|from|in|with|on|connect|scan|read|check)\s+(?:the\s+)?$/i.test(text.slice(Math.max(0,match.index!-30),match.index!))))) ids.add(candidate.id.toLowerCase());
  }
  return [...ids];
}
export function readBotUsage(userId: string, botId: string, definition: string, calls = botToolUses(botId)) {
  const snapshot = hasTable('flow_connection_snapshots') ? (db.prepare('SELECT snapshot FROM flow_connection_snapshots WHERE user_id=?').get(userId) as {snapshot:string} | undefined) : undefined;
  const connections = parse<{id:string;name:string;attention?:boolean}[]>(snapshot?.snapshot, []);
  const used = new Map<string, ToolUse>();
  for (const call of calls) {
    if (!call.name || !appToolLabel(call.name, { tool_slug: call.slug })) continue;
    const slug = call.name === 'SWARM_APPS_EXECUTE' ? call.slug : call.name;
    if (slug && !/^(SWARM|COMPOSIO)_/.test(slug) && /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(slug)) {
      const id = slug.split('_')[0].toLowerCase();
      if (!used.has(id)) used.set(id, call);
    }
  }
  const apps: UsedApp[] = [...new Set([...used.keys(), ...referencedToolkits(definition, connections)])].sort().map(id => {
    const connection = connections.find(c => c.id.toLowerCase() === id), call = used.get(id);
    const status = connection ? connection.attention ? 'needs reconnect' : 'connected' : snapshot ? 'not connected' : 'status unknown';
    return { id, name: safeText(connection?.name ?? appName(id) ?? id, 60), status, attention: status !== 'connected', lastUsed: call?.at ?? null,
      state: status !== 'connected' ? 'attention' : liveState(call?.status), evidence: call ? 'Tool-call history' : 'Configured reference', lastError:call?.error?safeText(call.error,160):null, lastStatus:call?.status };
  });
  const mcp = listMcpServers(userId).flatMap(server => {
    const prefix = `mcp_${createHash('sha256').update(server.id).digest('hex').slice(0,12)}_`;
    const call = calls.find(c => c.name?.startsWith(prefix));
    if (!call && !server.config.botIds?.includes(botId)) return [];
    return [{ id: server.id, name: safeText(server.config.name, 60), enabled: server.config.enabled, attention: !!server.error || !server.checkedAt,
      lastUsed: call?.at ?? null, state: !server.config.enabled ? 'paused' as const : server.error || !server.checkedAt ? 'attention' as const : liveState(call?.status),
      lastError:server.error?safeText(server.error,160):call?.error?safeText(call.error,160):null, lastStatus:call?.status, status: !server.config.enabled ? 'Paused' : server.error ? 'Needs reconnect' : server.checkedAt ? 'Connected' : 'Not checked' }];
  });
  const builtins = [
    ['Browser', /^(?:(?:browser|browse)(?:_|$)|open_browser$)/i], ['Computer', /^(?:computer|desktop)(?:_|$)/i],
    ['Files', /^(?:read_file|write_file|edit_file|list_files|save_file|show_image|file_)/i],
    ['Shell', /^(?:shell|exec_command|bash|terminal)(?:_|$)/i], ['Web search', /^(?:web_search|web_fetch|search_web|fetch_url|read_url)$/i],
  ] as const;
  const builtin = builtins.flatMap(([name, pattern]) => { const call = calls.find(c => pattern.test(c.name)); return call ? [{name, lastUsed:call.at, state:liveState(call.status),error:call.error?safeText(call.error,160):null}] : []; });
  return { apps, mcp, builtin, connectionsKnown: !!snapshot };
}
