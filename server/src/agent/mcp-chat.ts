import crypto from 'node:crypto';
import { z } from 'zod';
import { db } from '../db.js';
import { getBotRow, getRow, updateRow, appendRow } from '../store.js';
import type { CardBody } from '../types.js';
import { getMcpServer, listMcpServers, mcpForBot, saveMcpServer, type McpServer } from '../mcp/store.js';
import type { ToolCtx, ToolDef } from './tools.js';

/**
 * MCP from chat (chat fixes t205u). Agents add and check MCP servers with native tools and chat cards, never by
 * opening Swarm's own Settings in their browser. add_mcp_server only shows an approval card: nothing is saved until
 * the user taps Allow. Then the server is saved, assigned and tested; a server that needs OAuth gets a Connect
 * button on the same card, which starts the existing MCP OAuth flow (beginMcpOAuth) in the user's own browser tab.
 * The agent continues when the card resolves. Tokens and secrets never enter chat, tool arguments or logs: the tool
 * accepts no credentials, and URLs with credentials or query secrets are refused.
 */
type McpCard = Extract<CardBody, { card: 'mcp' }>;

const addSchema = z.object({
  name: z.string().trim().min(1).max(80).describe('Short display name, for example "Conductor".'),
  url: z.string().trim().min(1).max(2000).describe('The MCP server endpoint (https). Never include tokens, keys or passwords in it.'),
  transport: z.enum(['http', 'sse']).default('http').describe('http (Streamable HTTP, the default) or sse.'),
  assign_to: z.enum(['this_agent', 'all_agents']).default('this_agent').describe('Give the server to this agent only (default) or to every agent.'),
  reason: z.string().trim().max(300).optional().describe('One sentence the user sees on the approval card.'),
}).strict();

const json = (value: unknown) => JSON.stringify(value);

/** Credentials never travel through chat: no userinfo, no query string or fragment that could carry a token. */
function chatSafeUrl(raw: string): URL | null {
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
  return url;
}

export function publicMcpStatus(server: McpServer, botId: string) {
  const assigned = server.config.botIds === null ? 'all_agents' : server.config.botIds.includes(botId) ? 'this_agent' : 'other_agents';
  const status = !server.config.enabled ? 'disabled' : server.error ? (needsAuth(server.error) ? 'needs_authorization' : 'error') : server.checkedAt ? 'connected' : 'not_tested';
  return { id: server.id, name: server.config.name, transport: server.config.transport, host: server.config.transport === 'stdio' ? null : safeHost(server.config.url),
    assigned, status, oauth: server.config.oauth, toolCount: server.tools.length, ...(server.error && status === 'error' ? { error: server.error.slice(0, 200) } : {}) };
}
const safeHost = (url: string) => { try { return new URL(url).host; } catch { return null; } };

/** A test failure that means the server wants the user to authorize (HTTP 401 or an OAuth challenge). */
export const needsAuth = (error: string | null | undefined) => !!error && /\b401\b|unauthori[sz]ed|invalid[_ ]token|authenticat(?:ion|e) (?:is )?required|www-authenticate|oauth/i.test(error);

const listSchema = z.object({}).strict();

export const MCP_CHAT_TOOLS: ToolDef[] = [
  {
    name: 'add_mcp_server',
    description: 'Add a remote MCP server (http or sse URL) when the user asks you to connect one, for example "connect the Conductor MCP". Shows an approval card in this chat; nothing is saved until the user taps Allow. After Allow the server is saved, assigned to you (or all agents) and tested; if it needs OAuth the card offers Connect so the user authorizes in their own browser tab. Ends your turn; you are told the outcome. Never open Swarm\'s own app or Settings in your browser and never ask the user to sign in to Swarm there. Never put tokens, keys or passwords in the URL or in chat. Local command (stdio) servers cannot be added from chat.',
    parameters: (() => { const { $schema, ...schema } = z.toJSONSchema(addSchema, { io: 'input' }); return schema; })(),
    activity: 'connecting_service',
    label: 'Asking to add an MCP server',
    impl: async (a: unknown, ctx: ToolCtx) => {
      if (ctx.roomId) return { output: 'MCP servers cannot be added from a group chat. Ask in your own chat.', isError: true };
      const parsed = addSchema.safeParse(a);
      if (!parsed.success) return { output: 'Invalid arguments for add_mcp_server. Provide name and an https url; transport is http or sse.', isError: true, replan: true };
      const args = parsed.data;
      const url = chatSafeUrl(args.url);
      if (!url) return { output: 'Use the plain MCP endpoint URL (https, no credentials, query string or fragment). If the server needs a token, add the server without it: the card offers OAuth, or the user can add credentials privately in Settings themselves.', isError: true, replan: true };
      const bot = getBotRow(ctx.botId);
      if (!bot || bot.user_id !== ctx.userId) return { output: 'Agent not found.', isError: true };
      const existing = listMcpServers(ctx.userId).find(server => server.config.transport !== 'stdio' && server.config.url.replace(/\/$/, '') === url.href.replace(/\/$/, ''));
      if (existing && (existing.config.botIds === null || existing.config.botIds.includes(ctx.botId))) {
        return { output: json({ ok: true, status: 'already_added', server: publicMcpStatus(existing, ctx.botId), note: 'This server is already assigned to you. Use list_mcp_servers for its status; its tools appear in tool_search as mcp_ tools.' }), summary: `${existing.config.name} already added` };
      }
      const pending = db.prepare("SELECT seq FROM rows WHERE bot_id=? AND generation=? AND kind='card' AND json_extract(body,'$.card')='mcp' AND json_extract(body,'$.url')=? AND json_extract(body,'$.status')='pending' LIMIT 1").get(ctx.botId, bot.generation, url.href) as { seq: number } | undefined;
      if (!pending) appendRow(ctx.botId, 'card', { type: 'card', card: 'mcp', requestId: crypto.randomBytes(16).toString('hex'), ...(ctx.jobId ? { jobId: ctx.jobId } : {}),
        name: args.name, url: url.href, transport: args.transport, assign: args.assign_to === 'all_agents' ? 'all' : 'agent', ...(args.reason ? { reason: args.reason } : {}), status: 'pending' });
      return { output: 'An approval card to add this MCP server is shown in the chat. Nothing is saved until the user taps Allow. Stop here and wait; you will be told the outcome.', endTurn: true, summary: `Asked to add ${args.name}` };
    },
  },
  {
    name: 'list_mcp_servers',
    description: 'Read-only status of the custom MCP servers available to you: name, host, assignment, status (connected, needs_authorization, error, not_tested, disabled) and tool count. Never returns credentials. Use add_mcp_server to add one.',
    parameters: (() => { const { $schema, ...schema } = z.toJSONSchema(listSchema, { io: 'input' }); return schema; })(),
    activity: 'connecting_service',
    label: 'Checking MCP servers',
    impl: async (_a: unknown, ctx: ToolCtx) => {
      const servers = mcpForBot(ctx.userId, ctx.botId).map(server => publicMcpStatus(server, ctx.botId));
      return { output: json({ ok: true, servers }), summary: `${servers.length} MCP ${servers.length === 1 ? 'server' : 'servers'}` };
    },
  },
];

async function continueAgent(botId: string, text: string) {
  const { enqueue } = await import('./loop.js');
  enqueue(botId, { type: 'system', text });
}

/**
 * The MCP SDK reports a 401 without its status in the message ("Error POSTing to endpoint: ..."). Ask the endpoint
 * once, unauthenticated, through the same public-only fetch: 401 means the user must authorize it.
 */
async function answersUnauthorized(server: McpServer) {
  if (server.config.transport === 'stdio') return false;
  try {
    const { publicFetch } = await import('../security/network.js');
    const response = await publicFetch(server.config.url, server.config.transport === 'sse'
      ? { method: 'GET', headers: { accept: 'text/event-stream' }, signal: AbortSignal.timeout(10_000) }
      : { method: 'POST', headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' }, signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'swarm', version: '1.0.0' } } }) });
    await response.body?.cancel().catch(() => {});
    return response.status === 401;
  } catch { return false; }
}

/** A pending (or resolvable) MCP card in one of the user's own chats. */
function ownCard(userId: string, botId: string, seq: number, requestId: string) {
  const bot = getBotRow(botId);
  if (!bot || bot.user_id !== userId) return null;
  const row = getRow(botId, seq);
  const body = row?.body;
  if (!row || body?.type !== 'card' || body.card !== 'mcp' || body.requestId !== requestId) return null;
  return { row, card: body as McpCard };
}

async function testAndReport(userId: string, botId: string, seq: number, card: McpCard, server: McpServer, after: 'allow' | 'retry' | 'oauth') {
  const { testMcpServer, closeMcpSessions } = await import('../mcp/client.js');
  await closeMcpSessions(server.id);
  let tested = await testMcpServer(server);
  if (tested && !tested.config.oauth && tested.error && (needsAuth(tested.error) || await answersUnauthorized(tested))) {
    // The server wants authorization: switch it to OAuth (a revision change) so the card can start the flow.
    tested = saveMcpServer(userId, { oauth: true }, tested);
  }
  const latest = getRow(botId, seq)?.body as McpCard | undefined;
  const base = latest?.type === 'card' && latest.card === 'mcp' ? latest : card;
  if (!tested) {
    updateRow(botId, seq, { ...base, status: 'failed', error: 'The server was removed.' });
    return;
  }
  const authNeeded = tested.config.oauth && (!tested.checkedAt || needsAuth(tested.error));
  if (!tested.error && tested.checkedAt) {
    updateRow(botId, seq, { ...base, status: 'connected', serverId: tested.id, toolCount: tested.tools.length, error: undefined });
    await continueAgent(botId, `The user ${after === 'oauth' ? 'connected' : 'allowed'} the MCP server "${tested.config.name}". It is assigned to you and connected with ${tested.tools.length} tools. Find them with tool_search (their names start with mcp_) and continue the task.`);
  } else if (authNeeded) {
    updateRow(botId, seq, { ...base, status: 'needs_auth', serverId: tested.id, error: undefined });
    if (after !== 'oauth') await continueAgent(botId, `The user allowed the MCP server "${tested.config.name}". It is saved and assigned to you, and it needs the user to authorize it: the card in the chat now offers Connect. Stop and wait; you will be told when it is connected. Do not open any settings page.`);
  } else {
    const error = (tested.error ?? 'The connection test failed.').slice(0, 300);
    updateRow(botId, seq, { ...base, status: 'failed', serverId: tested.id, error });
    if (after !== 'retry') await continueAgent(botId, `The user allowed the MCP server "${tested.config.name}" and it was saved, but the connection test failed: ${error}. Tell the user plainly; the card offers Try again. Do not open any settings page.`);
  }
}

/** The user's decision on an MCP card: allow (save, assign, test), deny, or retry a failed test. */
export async function decideMcpCard(userId: string, botId: string, seq: number, requestId: string, decision: 'allow' | 'deny' | 'retry') {
  const found = ownCard(userId, botId, seq, requestId);
  if (!found) return { status: 404 as const, error: 'This request is no longer open.' };
  const { card } = found;
  if (decision === 'deny') {
    if (card.status !== 'pending') return { status: 409 as const, error: 'This request was already decided.' };
    updateRow(botId, seq, { ...card, status: 'denied' });
    await continueAgent(botId, `The user did not allow adding the MCP server "${card.name}". Nothing was saved. Do not retry unless they ask, and do not open any settings page.`);
    return { status: 200 as const, card: getRow(botId, seq)!.body };
  }
  if (decision === 'retry') {
    if (!card.serverId || !['failed', 'needs_auth'].includes(card.status)) return { status: 409 as const, error: 'Nothing to retry.' };
    updateRow(botId, seq, { ...card, status: 'testing' });
    const server = getMcpServer(userId, card.serverId);
    if (!server) { updateRow(botId, seq, { ...card, status: 'failed', error: 'The server was removed.' }); return { status: 200 as const, card: getRow(botId, seq)!.body }; }
    await testAndReport(userId, botId, seq, card, server, 'retry');
    return { status: 200 as const, card: getRow(botId, seq)!.body };
  }
  if (card.status !== 'pending') return { status: 409 as const, error: 'This request was already decided.' };
  // Claim the card before saving, so a double tap can never save the server twice.
  const claimed = db.prepare("UPDATE rows SET body=json_set(body,'$.status','testing') WHERE bot_id=? AND generation=? AND seq=? AND json_extract(body,'$.status')='pending'").run(botId, found.row.generation, seq);
  if (!claimed.changes) return { status: 409 as const, error: 'This request was already decided.' };
  let server: McpServer;
  try {
    server = saveMcpServer(userId, { name: card.name, transport: card.transport, url: card.url, botIds: card.assign === 'all' ? null : [botId], requireApproval: true, enabled: true });
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 300) : 'Invalid MCP configuration.';
    updateRow(botId, seq, { ...card, status: 'failed', error: message });
    await continueAgent(botId, `The user allowed the MCP server "${card.name}", but it could not be saved: ${message} Tell the user plainly.`);
    return { status: 200 as const, card: getRow(botId, seq)!.body };
  }
  updateRow(botId, seq, { ...card, status: 'testing', serverId: server.id });
  await testAndReport(userId, botId, seq, card, server, 'allow');
  return { status: 200 as const, card: getRow(botId, seq)!.body };
}

/** After the MCP OAuth callback: test the server and resolve any chat card that was waiting for it. */
export async function mcpAuthorizedFromChat(userId: string, serverId: string) {
  const server = getMcpServer(userId, serverId);
  if (!server) return;
  const rows = db.prepare(`SELECT r.bot_id, r.seq, r.body FROM rows r JOIN bots b ON b.id=r.bot_id
    WHERE b.user_id=? AND r.generation=b.generation AND r.kind='card' AND json_extract(r.body,'$.card')='mcp' AND json_extract(r.body,'$.serverId')=? AND json_extract(r.body,'$.status')='needs_auth'`).all(userId, serverId) as { bot_id: string; seq: number; body: string }[];
  for (const row of rows) await testAndReport(userId, row.bot_id, row.seq, JSON.parse(row.body) as McpCard, getMcpServer(userId, serverId) ?? server, 'oauth');
}
