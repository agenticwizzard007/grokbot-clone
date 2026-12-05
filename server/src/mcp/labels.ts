import { sha256 } from '../lib/ids.js';
import { listMcpServers, mcpToolName, type McpServer } from './store.js';

/**
 * People read MCP steps as "DeepWiki: ask_wiki_question", never as the model-facing
 * name (mcp_<server hash>_<revision>_<tool>_<tool hash>). The server display name comes
 * from the account's own MCP server whose id hash is in the tool name. Without that
 * server (deleted, another account, no user context) the step reads "MCP: <tool>".
 */
const NAME = /^mcp_([0-9a-f]{12})_(\d+)_(.+)_([0-9a-f]{8})$/;
const CACHE_MS = 30_000;
const cache = new Map<string, { at: number; servers: { hash: string; name: string; tools: Map<string, string> }[] }>();

export function parseMcpToolName(name: string): { serverHash: string; revision: number; tool: string } | null {
  const match = NAME.exec(name);
  return match ? { serverHash: match[1], revision: Number(match[2]), tool: match[3] } : null;
}

/** The server and tool a model-facing MCP name refers to, for this account only. */
function lookup(userId: string, name: string, serverHash: string, fresh = false): { server: string; tool: string } | null {
  let entry = cache.get(userId);
  if (!entry || fresh || Date.now() - entry.at > CACHE_MS) {
    let servers: McpServer[];
    try { servers = listMcpServers(userId); } catch { servers = []; }
    entry = { at: Date.now(), servers: servers.map(server => ({
      hash: sha256(server.id).slice(0, 12), name: server.config.name,
      tools: new Map(server.tools.map(tool => [mcpToolName(server, tool.name), tool.name])),
    })) };
    cache.set(userId, entry);
  }
  const server = entry.servers.find(s => s.hash === serverHash);
  // A server or tool added since the last read: read once more before falling back.
  if ((!server || !server.tools.has(name)) && !fresh && Date.now() - entry.at > 1000) return lookup(userId, name, serverHash, true);
  if (!server) return null;
  return { server: server.name, tool: server.tools.get(name) ?? '' };
}

/** Drops cached server names after an MCP server is saved, renamed or removed. */
export function forgetMcpLabels(userId?: string) {
  if (userId) cache.delete(userId); else cache.clear();
}

const clean = (text: string, max: number) => text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
/** A tool name worth showing: not empty and not an opaque hex or id string. */
const readableTool = (tool: string) => {
  const value = clean(tool, 60);
  return value && !/^[0-9a-f_-]{8,}$/i.test(value) ? value : '';
};

export interface McpToolDisplay { server: string; tool: string; label: string }

/** "DeepWiki: ask_wiki_question" for a model-facing MCP tool name, or null for other tools. */
export function mcpToolDisplay(name: string, userId?: string | null): McpToolDisplay | null {
  if (!name.startsWith('mcp_')) return null;
  const parsed = parseMcpToolName(name);
  const found = parsed && userId ? lookup(userId, name, parsed.serverHash) : null;
  const server = clean(found?.server ?? '', 60) || 'MCP';
  const tool = readableTool(found?.tool || parsed?.tool || '') || 'tool';
  return { server, tool, label: `${server}: ${tool}` };
}
