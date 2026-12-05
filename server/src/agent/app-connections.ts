import { z } from 'zod';
import { catalog, connectionsDetail, enabledNoAuthToolkits, noAuthConnectionId, toolkitInfo } from '../composio.js';
import { db } from '../db.js';
import { assertTenant, isTenant } from '../deployment.js';
import { env } from '../env.js';
import { appendRow, getBotRow, updateRow } from '../store.js';
import type { ActivityKind, CardBody } from '../types.js';
import type { ToolCtx, ToolResult } from './tools.js';
import { connectionSummary, connectionStatus } from '../connection-details.js';

export interface AppConnectionRequest { botId: string; seq: number; toolkit: string; toolkitName: string }
export interface AppConnectionResult extends ToolResult { connectionRequest?: AppConnectionRequest }
interface AppConnectionTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  activity: ActivityKind;
  label: string;
  impl: (args: unknown, ctx: ToolCtx) => Promise<AppConnectionResult>;
}

const listSchema = z.object({}).strict();
const searchSchema = z.object({
  query: z.string().trim().max(300).default('').describe('Match a supported service by its name, slug, description or category. Empty lists all services.'),
  offset: z.number().int().min(0).max(1_000_000).default(0),
  limit: z.number().int().min(1).max(100).default(20),
}).strict();
const requestSchema = z.object({
  toolkit: z.string().trim().toLowerCase().min(1).max(100).regex(/^[a-z0-9_]+$/)
    .describe('A verified service slug from search_apps, for example github or googlecalendar.'),
  reason: z.string().trim().min(1).max(2000).describe('Why the user needs to authorize this app for the requested work.'),
}).strict();

const result = (data: unknown, extra: Omit<AppConnectionResult, 'output'> = {}): AppConnectionResult => ({ output: JSON.stringify(data), ...extra });
const unavailable = (configured = true) => result({ ok: false, available: false, status: 'unavailable',
  error: configured ? 'The app request could not be completed. Open Connected apps to check the account, then ask again. This does not mean your apps are disconnected.'
    : 'Connected apps are not set up on this server. Ask the server owner to enable connected apps.' }, { summary: 'App connections unavailable' });

export const connectionRequiredMessage = (app: string, reconnect: boolean) => reconnect
  ? `${app} needs to be reconnected. Use the Connect card in the main chat to reconnect it. Nothing has been sent or saved.`
  : `${app} is not connected. Connect it to continue your requested work. Nothing has been sent or saved.`;

function ownBot(ctx: ToolCtx, generation?: number) {
  assertTenant(ctx.userId);
  const bot = getBotRow(ctx.botId);
  if (!bot || bot.user_id !== ctx.userId || bot.kind === 'room' || generation !== undefined && bot.generation !== generation) {
    throw new Error('Agent not found or its conversation changed.');
  }
  return bot;
}

type Connection = Awaited<ReturnType<typeof connectionsDetail>>[number];
function publicConnection(connection: Connection) {
  // The standalone adapter explicitly executes revision 1. Tenant revisions are
  // provider/gateway facts; never substitute a guessed tenant revision.
  return { id: connection.id, toolkit: connection.toolkit, status: connection.status,
    isDisabled: connection.isDisabled ?? false,
    accountLabel: connection.accountLabel, displayStatus: connectionStatus(connection.status, connection.isDisabled), connectedAt: connection.connectedAt,
    revision: connection.revision ?? (isTenant ? null : 1), isDefault: connection.isDefault ?? false };
}

function define<S extends z.ZodType>(name: string, description: string, schema: S,
  action: (args: z.output<S>, ctx: ToolCtx, generation: number) => Promise<AppConnectionResult>): AppConnectionTool {
  const { $schema, ...parameters } = z.toJSONSchema(schema, { io: 'input' });
  return { name, description, parameters, activity: 'connecting_service', label: 'Using a connected app',
    impl: async (args, ctx) => {
      let generation: number;
      try { generation = ownBot(ctx).generation; }
      catch { return result({ ok: false, status: 'not_found', error: 'Agent not found.' }); }
      const parsed = schema.safeParse(args);
      if (!parsed.success) return result({ ok: false, status: 'invalid_request', error: `Invalid arguments for ${name}. Follow the tool schema.` });
      if (!env.composioEnabled) return unavailable(false);
      try { return await action(parsed.data, ctx, generation); }
      catch { return unavailable(); } // SDK errors may contain credentials, URLs and provider payloads.
    },
  };
}

const listTool = define('list_app_connections',
  'List this user’s private app accounts using the same statuses and connectedCount as Settings. Only active usable apps count as connected. Expired or revoked accounts need reconnecting; unfinished sign-ins are absent. Includes account IDs and connection revisions, never credentials.',
  listSchema, async (_args, ctx, generation) => {
    const snapshot = connectionSummary(await connectionsDetail(ctx.userId, { details: true }));
    const connections = snapshot.connections.map(publicConnection);
    ownBot(ctx, generation);
    return result({ ok: true, available: true, status: connections.length ? 'available' : 'none', connections, connected: snapshot.connected, connectedCount: snapshot.connectedCount });
  });

const searchTool = define('search_apps',
  'Search the complete supported service catalog by query. Results are bounded and paginated with offset/limit and nextOffset; this discovers services, not executable app tools or authorization.',
  searchSchema, async (args, ctx, generation) => {
    // catalog() exhausts provider/gateway cursor pages before filtering and slicing.
    const all = await catalog();
    ownBot(ctx, generation);
    const query = args.query.toLowerCase();
    const matches = all.filter(app => !query || [app.slug, app.name, app.description ?? '', ...app.categories].join(' ').toLowerCase().includes(query));
    const apps = matches.slice(args.offset, args.offset + args.limit).map(app => ({
      slug: app.slug, name: app.name, description: app.description ?? '', logo: app.logo,
      categories: app.categories, managedAuth: app.managedAuth, noAuth: app.noAuth,
    }));
    return result({ ok: true, available: true, status: 'available', query: args.query, offset: args.offset, limit: args.limit,
      total: matches.length, nextOffset: args.offset + apps.length < matches.length ? args.offset + apps.length : null, apps });
  });

const requestTool = define('request_app_connection',
  'Ask the user to authorize a supported app through Swarm’s connect card. Checks active private accounts first and reuses a pending card in this chat. Returns a connectionRequest for the client; never generates an OAuth URL or grants app permissions.',
  requestSchema, async (args, ctx, generation) => {
    const info = await toolkitInfo(args.toolkit);
    ownBot(ctx, generation);
    if (!info) return result({ ok: false, status: 'unknown_toolkit', error: 'Unknown app. Use search_apps to find a supported toolkit slug.' });
    // Toolkits that need no login have no account. Once enabled, they are usable through a synthetic connection.
    if (enabledNoAuthToolkits(ctx.userId).has(info.slug)) return result({ ok: true, status: 'connected', connection: {
      id: noAuthConnectionId(info.slug), toolkit: info.slug, status: 'ACTIVE', isDisabled: false, noAuth: true,
      displayStatus: 'active', revision: isTenant ? null : 1, isDefault: false },
    note: `${info.name} needs no sign-in and is ready to use.` }, { summary: `${info.name} connected` });
    const accounts = connectionSummary(await connectionsDetail(ctx.userId, { details: true })).connections.filter(connection => connection.toolkit === info.slug);
    const active = accounts.filter(connection => connection.status === 'ACTIVE' && !connection.isDisabled).map(publicConnection);
    ownBot(ctx, generation);
    if (active.length) return result({ ok: true, status: 'connected',
      ...(active.length === 1 ? { connection: active[0] } : { connections: active }),
      ...(active.length > 1 ? { note: 'Multiple private accounts are active. Select the exact account ID for app tool discovery and execution.' } : {}) },
    { summary: `${info.name} connected` });
    const pending = db.prepare("SELECT seq,body FROM rows WHERE bot_id=? AND generation=? AND kind='card' AND json_extract(body,'$.card')='connect' AND json_extract(body,'$.toolkit')=? AND json_extract(body,'$.status')='pending' ORDER BY seq DESC LIMIT 1")
      .get(ctx.botId, generation, info.slug) as { seq: number; body: string } | undefined;
    let seq: number;
    if (pending) {
      seq = pending.seq;
      const body = JSON.parse(pending.body) as Extract<CardBody, { card: 'connect' }>;
      // Keep an existing assignment's lineage. A legacy unbound card can adopt
      // the current durable job without replacing its identity or starting OAuth.
      const adopt = ctx.jobId && !body.jobId ? { jobId: ctx.jobId } : {};
      const noAuth = info.noAuth && !body.noAuth ? { noAuth: true } : {};
      if (Object.keys(adopt).length || Object.keys(noAuth).length) updateRow(ctx.botId, seq, { ...body, ...adopt, ...noAuth });
    } else {
      seq = appendRow(ctx.botId, 'card', { type: 'card', card: 'connect', jobId: ctx.jobId,
        toolkit: info.slug, toolkitName: info.name, logo: info.logo, reason: accounts.length ? connectionRequiredMessage(info.name, true) : args.reason,
        ...(info.noAuth ? { noAuth: true } : {}), status: 'pending' }).seq;
    }
    const connectionRequest: AppConnectionRequest = { botId: ctx.botId, seq, toolkit: info.slug, toolkitName: info.name };
    return result({ ok: true, status: 'pending', connectionRequest,
      note: `${connectionRequiredMessage(info.name, accounts.length > 0)} Use the Connect card in the main chat. No action approval has been requested. Stop and wait until the provider confirms an active account.` },
    { connectionRequest, summary: `Waiting to connect ${info.name}`, endTurn: true });
  });

/** Shared native definitions for the text tool registry and realtime voice adapter. */
export const APP_CONNECTION_TOOLS: AppConnectionTool[] = [listTool, searchTool, requestTool];

/** Creates/reuses a card only; the frontend starts api.connect with its native callback. */
export async function requestAppConnection(args: unknown, ctx: ToolCtx): Promise<AppConnectionResult> {
  return requestTool.impl(args, ctx);
}
