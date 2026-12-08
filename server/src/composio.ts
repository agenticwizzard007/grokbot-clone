import { runSignal } from './agent/run-scope.js';
import { createCatalogCache } from './catalog-cache.js';
import { createConnectionDetailsCache, unfinishedAuthorization, type ConnectionDetails } from './connection-details.js';
import { Composio } from '@composio/core';
import { OpenAIResponsesProvider } from '@composio/openai';
import { gatewayRequest } from './runtime/gateway-client.js';
import { assertTenant, isTenant, tenantId } from './deployment.js';
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { db } from './db.js';
import { env } from './env.js';
import { composioCredentials, composioHeaders, composioIdentity } from './composio-auth.js';
import type { Toolkit } from './types.js';
import { rememberToolkits } from './tool-activity.js';
import { appArguments, publicAppTools, trustedReadOnly } from './platform/composio-policy.js';
import { createMetadataCache, rankAppTools } from './platform/app-discovery.js';

/** Full toolkit metadata (no credentials), cached briefly per project key so discovery can rank locally. */
const toolkitMetadata = createMetadataCache<Awaited<ReturnType<ReturnType<typeof composio>['tools']['getRawComposioTools']>>>(5 * 60_000);

const makeClient = (apiKey: string) => new Composio({ ...composioCredentials(apiKey), provider: new OpenAIResponsesProvider() });
const accountDetailsCache = createConnectionDetailsCache();
let current: { key: string; client: ReturnType<typeof makeClient> } | null = null;
/** The Composio client for the current key; rebuilt (and caches dropped) when the key changes in Settings. */
export function composio() {
  if (isTenant) throw new Error('Raw Composio access is forbidden in tenant runtimes.');
  const key = env.composioKey;
  if (!key) throw new Error(APPS_OFF);
  const identity = composioIdentity();
  if (!current || current.key !== identity) {
    current = { key: identity, client: makeClient(key) };
    accountDetailsCache.clear();
    sessionCache.clear();
    promptConnections.clear();
    catalogCache.clear();
    toolkitMetadata.clear();
  }
  return current.client;
}

/** Shown when connected apps are used without a COMPOSIO_API_KEY. */
export const APPS_OFF = "Connected apps aren't set up on this server (it needs a COMPOSIO_API_KEY).";

const REST = 'https://backend.composio.dev/api/v3.1';
async function rest<T = any>(path: string, headers: Record<string, string>, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`${REST}${path}`, { headers, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Composio returned ${res.status}. Check the server's Composio key in Settings → API keys.`);
  return res.json() as Promise<T>;
}

// ---------- catalog (user-independent, cached) ----------

type CatalogItem = Omit<Toolkit, 'connected'>;
const catalogCache = createCatalogCache<CatalogItem[]>();

export async function catalog(): Promise<CatalogItem[]> {
  if (!isTenant && !env.composioEnabled) return [];
  if (!isTenant) composio(); // Apply credential changes before consulting public metadata.
  const items = await catalogCache.get(isTenant ? tenantId : composioIdentity(), loadCatalog);
  // Every label (run log, approval card, connecting step, voice) uses the catalog's display name.
  rememberToolkits(items);
  return items;
}

async function loadCatalog(signal: AbortSignal): Promise<CatalogItem[]> {
  if (isTenant) {
    const items: CatalogItem[] = []; const seen = new Set<string>(); let cursor: string | undefined;
    do {
      const page = await gatewayRequest(tenantId, 'catalog', { cursor }, { signal });
      items.push(...(page.items ?? []).map((t: any) => ({ slug: t.slug, name: t.name, logo: t.meta?.logo, description: t.meta?.description, categories: (t.meta?.categories ?? []).map((c: any) => c.name ?? c.id), managedAuth: true, noAuth: !!t.noAuth })));
      cursor = page.nextCursor ?? undefined;
      if (cursor && (seen.has(cursor) || seen.size >= 100)) throw new Error('Invalid catalog pagination.');
      if (cursor) seen.add(cursor);
    } while (cursor);
    return items;
  }
  if (!env.composioEnabled) return [];
  composio(); // Apply key changes before consulting a cache.
  const key = composioIdentity();
  const headers = composioHeaders();
  const items: CatalogItem[] = [];
  let cursor: string | undefined;
  const cursors = new Set<string>();
  do {
    const r = await rest<any>(`/toolkits?sort_by=usage&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, headers, signal);
    for (const t of r.items ?? []) {
      items.push({
        slug: t.slug,
        name: t.name,
        logo: t.meta?.logo,
        description: t.meta?.description,
        categories: (t.meta?.categories ?? []).map((c: any) => c.name ?? c.id),
        managedAuth: (t.composio_managed_auth_schemes ?? []).length > 0,
        noAuth: !!t.no_auth,
      });
    }
    cursor = r.next_cursor;
    if (cursor && cursors.has(cursor)) throw new Error('Composio returned a repeated catalog page. Please retry.');
    if (cursor) cursors.add(cursor);
  } while (cursor);
  assertCurrentKey(key);
  return items;
}

export async function toolkitInfo(slug: string): Promise<CatalogItem | undefined> {
  return (await catalog()).find((t) => t.slug === slug);
}

// ---------- per-user connections ----------

const promptConnections = new Map<string, { expires: number; promise: Promise<Set<string>> }>();

/** Only prompt context may use a short cache; connection management always reads the provider. */
export async function connectedToolkits(userId: string, cached = false): Promise<Set<string>> {
  assertTenant(userId);
  if (cached && env.composioEnabled) {
    if (!isTenant) composio(); // Invalidate across credential/project changes before reading.
    let entry = promptConnections.get(userId);
    if (!entry || Date.now() >= entry.expires) {
      entry = { expires: Date.now() + 30_000, promise: connectedToolkits(userId) };
      promptConnections.set(userId, entry);
      const currentEntry = entry;
      entry.promise.catch(() => { if (promptConnections.get(userId) === currentEntry) promptConnections.delete(userId); });
    }
    return new Set(await entry.promise);
  }
  return new Set((await connectionsDetail(userId)).filter((c) => c.status === 'ACTIVE' && !c.isDisabled).map((c) => c.toolkit));
}

export interface AppConnection extends Partial<ConnectionDetails> {
  id: string; toolkit: string; status: string; revision?: number; isDefault?: boolean;
  isDisabled?: boolean; authorizationIncomplete?: boolean;
}

export async function connectionsDetail(userId: string, options: { signal?: AbortSignal; details?: boolean } = {}): Promise<AppConnection[]> {
  assertTenant(userId);
  if (isTenant) return gatewayRequest(userId, 'connections', options.details ? { details: true } : {}, options);
  if (!env.composioEnabled) return [];
  const client = composio();
  const key = composioIdentity();
  const items: AppConnection[] = [];
  let cursor: string | undefined;
  const cursors = new Set<string>();
  do {
    options.signal?.throwIfAborted();
    const r = await client.connectedAccounts.list({ userIds: [userId], accountType: 'PRIVATE', limit: 100, cursor }, options);
    items.push(...await Promise.all(r.items.map(async (i) => ({
      ...(options.details ? await accountDetailsCache.details(client, userId, i, options.signal) : {}), id: i.id, toolkit: i.toolkit.slug, status: i.status,
      ...(i.isDisabled ? { isDisabled: true } : {}),
      // Project only a known classification, never raw provider reasons or credential state.
      ...(unfinishedAuthorization(i)
        ? { authorizationIncomplete: true } : {}),
    }))));
    cursor = r.nextCursor ?? undefined;
    if (cursor && cursors.has(cursor)) throw new Error('Composio returned a repeated connections page. Please retry.');
    if (cursor) cursors.add(cursor);
  } while (cursor);
  assertCurrentKey(key);
  return items;
}

export async function disconnect(userId: string, toolkit: string) {
  if (isTenant) {
    const own = (await connectionsDetail(userId)).filter(c => c.toolkit === toolkit);
    if (own.length > 1) throw new Error('Select a specific connected account to disconnect.');
    if (own[0]) { await gatewayRequest(userId, 'disconnect', { connectionId: own[0].id }); invalidateComposioSession(userId); }
    return;
  }
  const client = composio();
  const key = composioIdentity();
  try {
    for (const c of await connectionsDetail(userId)) {
      assertCurrentKey(key);
      if (c.toolkit === toolkit) await client.connectedAccounts.delete(c.id);
    }
  } finally {
    invalidateComposioSession(userId);
  }
}

// ---------- sessions (tool router) ----------

type Session = Awaited<ReturnType<ReturnType<typeof makeClient>['create']>>;
const sessionCache = new Map<string, { at: number; promise: Promise<Session> }>();
const SESSION_RECHECK_MS = 5 * 60_000;

function assertCurrentKey(key: string) {
  if (composioIdentity() !== key) throw new Error('The Composio key changed. Please retry.');
}

/** A connection change must also drop the saved session, which may still select the old account. */
/** Drop cached toolkit metadata (tests and credential/project changes). Never affects execution checks, which always re-fetch by slug. */
export function resetAppDiscovery() { toolkitMetadata.clear(); }

export function invalidateComposioSession(userId: string) {
  accountDetailsCache.invalidate(userId);
  sessionCache.delete(userId);
  promptConnections.delete(userId);
  db.prepare('DELETE FROM composio_sessions WHERE user_id=?').run(userId);
}

export async function sessionFor(userId: string): Promise<Session> {
  if (!env.composioEnabled) throw new Error(APPS_OFF);
  const client = composio();
  const key = composioIdentity();
  const cached = sessionCache.get(userId);
  if (cached && Date.now() - cached.at < SESSION_RECHECK_MS) return cached.promise;
  const fingerprint = createHash('sha256').update(key).digest('hex');
  const entry = { at: Date.now(), promise: null! as Promise<Session> };
  entry.promise = (async () => {
    const row = db.prepare('SELECT session_id, key_fingerprint FROM composio_sessions WHERE user_id=?').get(userId) as { session_id: string; key_fingerprint: string | null } | undefined;
    let session: Session | undefined;
    if (row?.key_fingerprint === fingerprint) {
      try { session = await client.use(row.session_id); }
      catch (e: any) {
        // Only missing/expired sessions should be recreated. Auth and network failures must surface.
        if (![404, 410].includes(e?.status ?? e?.cause?.status)) throw e;
      }
    }
    session ??= await client.create(userId, { manageConnections: false });
    assertCurrentKey(key);
    if (sessionCache.get(userId) !== entry) throw new Error('App connections changed. Please retry.');
    db.prepare('INSERT OR REPLACE INTO composio_sessions(user_id, session_id, key_fingerprint) VALUES (?,?,?)').run(userId, session.sessionId, fingerprint);
    return session;
  })();
  sessionCache.set(userId, entry);
  try { return await entry.promise; }
  catch (e) {
    if (sessionCache.get(userId) === entry) sessionCache.delete(userId);
    throw e;
  }
}

// ---------- toolkits that need no sign-in ----------
// Composio has no connected account for a no-auth toolkit (for example hackernews). Enabling one is a
// per-user choice recorded only after the catalog flag or Composio itself said the toolkit needs no login.
db.exec(`CREATE TABLE IF NOT EXISTS noauth_toolkits (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  toolkit TEXT NOT NULL,
  enabled_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, toolkit)
)`);
const NOAUTH_ID = /^noauth_([a-z0-9_]{1,100})$/;
/** The synthetic connection ID the standalone adapter uses for an enabled no-auth toolkit. */
export const noAuthConnectionId = (toolkit: string) => `noauth_${toolkit}`;
/** The toolkit named by a synthetic no-auth connection ID, if it is one. */
export function noAuthToolkitOf(connectionId: unknown): string | undefined {
  return typeof connectionId === 'string' ? NOAUTH_ID.exec(connectionId)?.[1] : undefined;
}
export function enableNoAuthToolkit(userId: string, toolkit: string) {
  assertTenant(userId);
  if (!/^[a-z0-9_]{1,100}$/.test(toolkit)) throw new Error('Invalid toolkit.');
  db.prepare('INSERT OR IGNORE INTO noauth_toolkits(user_id, toolkit, enabled_at) VALUES (?,?,?)').run(userId, toolkit, Date.now());
}
export function enabledNoAuthToolkits(userId: string): Set<string> {
  return new Set((db.prepare('SELECT toolkit FROM noauth_toolkits WHERE user_id=?').all(userId) as { toolkit: string }[]).map(r => r.toolkit));
}

/** Composio's authorize answer for a toolkit that needs no login (slug ToolRouterV2_ToolkitsIsNoAuth, code 4326).
 * The SDK error body may be flat or nested under `error`, and its message embeds the raw body. */
export function isToolkitNoAuthError(error: unknown): boolean {
  const seen = new Set<unknown>();
  const visit = (value: any, depth: number): boolean => {
    if (!value || depth > 4 || seen.has(value)) return false;
    if (typeof value === 'string') return /ToolkitsIsNoAuth|does not require authentication/i.test(value);
    if (typeof value !== 'object') return false;
    seen.add(value);
    if (typeof value.slug === 'string' && /ToolkitsIsNoAuth$/i.test(value.slug)) return true;
    if (value.code === 4326 || value.code === '4326') return true;
    if (typeof value.message === 'string' && /ToolkitsIsNoAuth|does not require authentication/i.test(value.message)) return true;
    return [value.error, value.cause, value.body].some(next => visit(next, depth + 1));
  };
  return visit(error, 0);
}

/** HTTP status for a failed connect start. Provider bodies never reach the client. */
export function connectFailureStatus(error: unknown): 422 | 429 | 502 {
  const e = error as any;
  const status = Number(e?.status ?? e?.cause?.status);
  if (status === 429) return 429;
  if (status >= 400 && status < 500) return 422;
  return 502;
}

/** Start a connect flow; returns the hosted Connect Link URL. */
export async function startConnect(userId: string, toolkit: string, callbackUrl: string): Promise<{ redirectUrl: string; connectedAccountId?: string }> {
  if (isTenant) {
    const callback = new URL(callbackUrl);
    return gatewayRequest(userId, 'connect', { toolkit, native: callback.searchParams.get('native') === '1', botId: callback.searchParams.get('bot') });
  }
  const session = await sessionFor(userId);
  const req = await session.authorize(toolkit, { callbackUrl });
  if (!req.redirectUrl) throw new Error('Composio did not return a connection link. Please retry.');
  return { redirectUrl: req.redirectUrl, connectedAccountId: req.id };
}

/** Narrow app adapter. Models cannot acquire project administration or arbitrary proxy/workbench access. */
export async function composioTools(userId: string): Promise<any[]> {
  assertTenant(userId);
  if (!env.composioEnabled) return [];
  return [
    { type: 'function', name: 'SWARM_APPS_SEARCH', description: 'Discover tools for one of your private connected apps. Describe the action in a few words (for example "list my repositories" or "send a message"); results are ranked by relevance and mark provider-attested read-only tools. Specify an account when several are connected.', parameters: { type: 'object', properties: { toolkit: { type: 'string' }, query: { type: 'string' }, connectionId: { type: 'string' } }, required: ['toolkit', 'query'], additionalProperties: false } },
    { type: 'function', name: 'SWARM_APPS_EXECUTE', description: 'Execute a discovered app tool using its exact private connection and revision. Never retry an uncertain write automatically.', parameters: { type: 'object', properties: { connectionId: { type: 'string' }, revision: { type: 'integer' }, tool_slug: { type: 'string' }, arguments: { type: 'object', additionalProperties: true } }, required: ['connectionId', 'revision', 'tool_slug', 'arguments'], additionalProperties: false } },
  ];
}
export interface ComposioExecutionResult { data?: unknown; error?: unknown; successful?: boolean; resultType?: string; logId?: string }
export async function executeComposio(userId: string, name: string, args: Record<string, unknown>, options: { readOnly?: boolean } = {}): Promise<ComposioExecutionResult> {
  const signal = runSignal();
  assertTenant(userId);
  if (!['SWARM_APPS_SEARCH','SWARM_APPS_EXECUTE'].includes(name)) throw new Error('Unsupported connected-app operation.');
  if (options.readOnly !== undefined && typeof options.readOnly !== 'boolean') throw new Error('Invalid execution mode.');
  if (isTenant) {
    if (name === 'SWARM_APPS_SEARCH') return { data: await gatewayRequest(userId, 'search', { toolkit: args.toolkit, query: args.query, connectionId: args.connectionId, ...(options.readOnly !== undefined ? { readOnly: options.readOnly } : {}) }, { signal }) };
    return gatewayRequest<ComposioExecutionResult>(userId, 'execute', { connectionId: args.connectionId, revision: args.revision, slug: args.tool_slug, arguments: args.arguments, dispatchId: randomUUID(), ...(options.readOnly !== undefined ? { readOnly: options.readOnly } : {}) }, { signal });
  }
  // Development adapter still enforces private account selection and never executes Tool Router meta tools.
  const client = composio(), key = composioIdentity();
  const requestOptions = { signal: runSignal(30_000)!, maxRetries: 0 };
  const accounts = (await connectionsDetail(userId, requestOptions)).filter(c => c.status === 'ACTIVE' && !c.isDisabled);
  assertCurrentKey(key);
  if (name === 'SWARM_APPS_SEARCH') {
    const choices = accounts.filter(c => c.toolkit === args.toolkit && (!args.connectionId || c.id === args.connectionId));
    // An enabled no-auth toolkit has no account; it is addressed by its synthetic connection ID.
    const noAuth = typeof args.toolkit === 'string' && !choices.length
      && (!args.connectionId || args.connectionId === noAuthConnectionId(args.toolkit))
      && enabledNoAuthToolkits(userId).has(args.toolkit) ? args.toolkit : undefined;
    if (choices.length !== 1 && !noAuth) throw new Error('Choose a specific connected account.');
    const toolkit = noAuth ?? choices[0].toolkit;
    // Composio's server-side query filter returns alphabetical matches (GitHub alone has 900+ tools), so fetch the
    // toolkit's metadata once and rank locally. Ranking orders provider metadata only; it never grants access.
    const fingerprint = createHash('sha256').update(key).digest('hex').slice(0, 16);
    const all = await toolkitMetadata.get(`${fingerprint}:${toolkit}`, () => client.tools.getRawComposioTools({ toolkits: [toolkit], limit: 5000 }, undefined, requestOptions));
    assertCurrentKey(key);
    const tools = rankAppTools(all, String(args.query ?? ''), { limit: 20, preferReadOnly: options.readOnly === true });
    if (noAuth) {
      if (!enabledNoAuthToolkits(userId).has(noAuth)) throw new Error('Connection not found.');
      return { data: { connectionId: noAuthConnectionId(noAuth), revision: 1, tools: publicAppTools(tools, noAuth) } };
    }
    const current = (await connectionsDetail(userId, requestOptions)).find(c => c.id === choices[0].id && c.toolkit === choices[0].toolkit && c.status === 'ACTIVE' && !c.isDisabled);
    assertCurrentKey(key);
    if (!current) throw new Error('Connection not found.');
    return { data: { connectionId: choices[0].id, revision: 1, tools: publicAppTools(tools, choices[0].toolkit) } };
  }
  const noAuth = noAuthToolkitOf(args.connectionId);
  const account = noAuth ? undefined : accounts.find(c => c.id === args.connectionId);
  const toolkit = account?.toolkit ?? (noAuth && enabledNoAuthToolkits(userId).has(noAuth) ? noAuth : undefined);
  const slug = String(args.tool_slug ?? '');
  if (!toolkit || !/^[A-Z][A-Z0-9_]{2,199}$/.test(slug) || slug.startsWith('COMPOSIO_') || args.revision !== 1) throw new Error('Connection not found.');
  appArguments(args.arguments, slug);
  const tool = await client.tools.getRawComposioToolBySlug(slug, undefined, requestOptions);
  assertCurrentKey(key);
  if (tool.toolkit?.slug !== toolkit || !tool.version || tool.version === 'latest') throw new Error('Invalid tool selection.');
  if (tool.slug !== undefined && tool.slug !== slug) throw new Error('Invalid tool selection.');
  if (options.readOnly && !trustedReadOnly(tool)) throw new Error('Setup requires a provider-verified read-only app tool. Write or unknown tool metadata is refused.');
  if (!account) {
    if (!enabledNoAuthToolkits(userId).has(toolkit)) throw new Error('Connection not found.');
    requestOptions.signal.throwIfAborted();
    // No-auth toolkits execute for the user without a connected account.
    return client.tools.execute(slug, { userId, version: tool.version, arguments: args.arguments }, requestOptions);
  }
  const current = (await connectionsDetail(userId, requestOptions)).find(c => c.id === account.id && c.toolkit === account.toolkit && c.status === 'ACTIVE' && !c.isDisabled);
  assertCurrentKey(key);
  if (!current) throw new Error('Connection not found.');
  requestOptions.signal.throwIfAborted();
  return client.tools.execute(slug, { userId, connectedAccountId: account.id, version: tool.version, arguments: args.arguments }, requestOptions);
}

/** Which inner tool slugs a Composio meta-tool call would run (for approval checks). */
export function innerToolSlugs(name: string, args: any): string[] {
  if (name === 'SWARM_APPS_SEARCH') return [];
  if (name === 'SWARM_APPS_EXECUTE') return [String(args?.tool_slug ?? 'UNKNOWN_WRITE')];
  if (name === 'COMPOSIO_MULTI_EXECUTE_TOOL') {
    const list = args?.tools ?? args?.tool_calls ?? args?.actions ?? [];
    return (Array.isArray(list) ? list : []).map((t: any) => String(t.tool_slug ?? t.slug ?? t.name ?? t.tool ?? '')).filter(Boolean);
  }
  if (name.startsWith('COMPOSIO_')) return [];
  return [name];
}

const READ_RE = /_(GET|LIST|SEARCH|FETCH|FIND|READ|RETRIEVE|QUERY|LOOKUP|CHECK|DESCRIBE|VIEW|COUNT)(_|$)/;
export const isReadOnlySlug = (slug: string) => READ_RE.test(slug.toUpperCase());


/** Account-specific management never accepts a toolkit as an ownership proof. */
export async function manageConnection(userId: string, id: string, operation: 'disconnect' | 'default') {
  assertTenant(userId);
  if (isTenant) {
    const result = await gatewayRequest(userId, operation, { connectionId: id });
    invalidateComposioSession(userId);
    return result;
  }
  const own = (await connectionsDetail(userId)).find(c => c.id === id && c.status === 'ACTIVE');
  if (!own) throw new Error('Connection not found.');
  if (operation === 'default') throw new Error('Saved account defaults require a private tenant environment.');
  await composio().connectedAccounts.delete(id);
  invalidateComposioSession(userId);
}

/** Safe for HTTP responses: provider errors and account details never escape this boundary. */
export class ExpiredConnectionRemovalError extends Error {
  readonly status: 409 | 503;
  constructor(public readonly code: 'not_expired' | 'upstream_unavailable' | 'project_changed' | 'unsupported') {
    super({
      not_expired: 'Only expired connections can be removed. Refresh your connections and try again.',
      upstream_unavailable: 'The connection provider is unavailable. Refresh your connections before trying again.',
      project_changed: 'The connection provider configuration changed. Refresh your connections before trying again.',
      unsupported: 'Expired connection removal is unavailable in this environment.',
    }[code]);
    this.name = 'ExpiredConnectionRemovalError';
    this.status = code === 'not_expired' ? 409 : 503;
  }
}

const expiredConnectionRemovals = new Map<string, Promise<{ removed: boolean }>>();

/** Remove one freshly verified owned PRIVATE EXPIRED record; never disconnect a usable account. */
export async function removeExpiredConnection(userId: string, id: string): Promise<{ removed: boolean }> {
  assertTenant(userId);
  // The tenant gateway only lists active registered accounts, so it cannot attest expired ownership/state.
  if (isTenant) throw new ExpiredConnectionRemovalError('unsupported');
  let client: ReturnType<typeof composio>, key: string;
  try { client = composio(); key = composioIdentity(); }
  catch { throw new ExpiredConnectionRemovalError('upstream_unavailable'); }

  const assertProject = () => {
    let unchanged = false;
    try { unchanged = composioIdentity() === key && current?.client === client; } catch { /* invalid scope also fails closed */ }
    if (!unchanged) throw new ExpiredConnectionRemovalError('project_changed');
  };
  const lock = JSON.stringify([key, userId, id]);
  const pending = expiredConnectionRemovals.get(lock);
  if (pending) return pending;

  // Scoped lists are the SDK's ownership proof: get(id) does not return an owner.
  const owned = async () => {
    let cursor: string | undefined;
    const cursors = new Set<string>();
    do {
      assertProject();
      const page = await client.connectedAccounts.list({ userIds: [userId], accountType: 'PRIVATE', limit: 100, cursor }, { signal: AbortSignal.timeout(15_000) });
      assertProject();
      const account = page.items.find(account => account.id === id);
      if (account) return account.experimental?.accountType && account.experimental.accountType !== 'PRIVATE' ? undefined : account;
      cursor = page.nextCursor ?? undefined;
      if (cursor && (cursors.has(cursor) || cursors.size >= 100)) throw new ExpiredConnectionRemovalError('upstream_unavailable');
      if (cursor) cursors.add(cursor);
    } while (cursor);
  };
  const removal = (async () => {
    try {
      // Recheck both ownership and state immediately before dispatch, without a prompt/session cache.
      for (let check = 0; check < 2; check++) {
        const account = await owned();
        if (!account) return { removed: false };
        if (account.status !== 'EXPIRED') throw new ExpiredConnectionRemovalError('not_expired');
      }
      assertProject();
      // Core forwards this options object to @composio/client, whose DELETE otherwise retries.
      const options = { signal: AbortSignal.timeout(15_000), maxRetries: 0 };
      let removed = true;
      try { await client.connectedAccounts.delete(id, options); }
      catch (error: any) {
        assertProject();
        // A DELETE 404 is idempotent only after the scoped, fresh EXPIRED checks above succeeded.
        if (error?.status !== 404) throw error;
        removed = false;
      }
      assertProject();
      invalidateComposioSession(userId);
      return { removed };
    } catch (error) {
      assertProject();
      if (error instanceof ExpiredConnectionRemovalError) throw error;
      throw new ExpiredConnectionRemovalError('upstream_unavailable');
    }
  })();
  expiredConnectionRemovals.set(lock, removal);
  try { return await removal; }
  finally { if (expiredConnectionRemovals.get(lock) === removal) expiredConnectionRemovals.delete(lock); }
}

// ---------- Google sign-in through a Composio-managed Gmail authorization ----------
// Composio's Gmail authorization carries Google's openid/userinfo scopes, so the token yields Google's immutable
// account subject (the same `sub` OIDC returns). Identity is bound to that subject, never to an email address.

export async function startGoogleLogin(provisionalUserId: string, callbackUrl: string) {
  if (isTenant || !env.composioEnabled) throw new Error(APPS_OFF);
  const session = await composio().create(provisionalUserId, { manageConnections: false });
  const req = await session.authorize('gmail', { callbackUrl });
  if (!req.redirectUrl || !req.id) throw new Error('Google sign-in did not return a connection link.');
  return { redirectUrl: req.redirectUrl, connectedAccountId: req.id };
}

export class GoogleLoginError extends Error {
  constructor(public readonly code: 'google_denied' | 'google_pending' | 'google_permissions' | 'google_unavailable' | 'google_expired') { super(code); }
}

const accountMissing = (error: any) => [error?.status, error?.cause?.status].includes(404)
  || ['ComposioConnectedAccountNotFoundError', 'NotFoundError'].includes(error?.name) || /not found/i.test(String(error?.message ?? ''));

/**
 * Status of a sign-in authorization (for example INITIATED while Google consent is still open), or null when Composio
 * no longer has it. Any other lookup failure throws, so callers can fail safe.
 */
export async function googleLoginStatus(connectedAccountId: string): Promise<string | null> {
  if (isTenant) throw new Error(APPS_OFF);
  try { return String((await composio().connectedAccounts.get(connectedAccountId) as any)?.status ?? ''); }
  catch (error) { if (accountMissing(error)) return null; throw error; }
}

/** Google's verified identity for this exact authorization, read through the authorizing user only. */
export async function googleIdentityFor(connectedAccountId: string, userId: string): Promise<{ subject: string; email: string; name?: string }> {
  if (isTenant) throw new Error(APPS_OFF);
  let account: any;
  try { account = await composio().connectedAccounts.get(connectedAccountId); }
  catch (error) { if (accountMissing(error)) throw new GoogleLoginError('google_expired'); throw error; }
  if (account.status === 'FAILED' && /access_denied/i.test(account.statusReason ?? '')) throw new GoogleLoginError('google_denied');
  // A removed, failed or expired authorization means the sign-in timed out; start again.
  if (['FAILED', 'EXPIRED'].includes(account.status)) throw new GoogleLoginError('google_expired');
  if (account.status !== 'ACTIVE' || account.toolkit?.slug !== 'gmail') throw new GoogleLoginError('google_pending');
  const r = await composio().tools.proxyExecute({ endpoint: 'https://openidconnect.googleapis.com/v1/userinfo', method: 'GET', connectedAccountId, userId } as any) as any;
  if (r.status === 401 || r.status === 403) throw new GoogleLoginError('google_permissions');
  if (r.status < 200 || r.status >= 300) throw new GoogleLoginError('google_unavailable');
  const d = (r.data ?? {}) as { sub?: unknown; email?: unknown; email_verified?: unknown; name?: unknown };
  if (typeof d.sub !== 'string' || !/^[0-9]{1,255}$/.test(d.sub)) throw new GoogleLoginError('google_unavailable');
  if (d.email_verified !== true || typeof d.email !== 'string' || d.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(d.email)) throw new GoogleLoginError('google_permissions');
  return { subject: d.sub, email: d.email.trim().toLowerCase(), name: typeof d.name === 'string' ? d.name.slice(0, 80) : undefined };
}

async function gmailAccountsOf(userId: string, accountType: 'PRIVATE' | 'ALL'): Promise<any[]> {
  const items: any[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 5; page++) {
    const r = await composio().connectedAccounts.list({ userIds: [userId], toolkitSlugs: ['gmail'], accountType, limit: 100, ...(cursor ? { cursor } : {}) } as any) as any;
    items.push(...(r.items ?? []));
    cursor = r.nextCursor ?? undefined;
    if (!cursor) break;
  }
  return items;
}

/** Google subjects proven by this user's own ACTIVE Gmail authorizations (adopting a pre-binding Google account). */
export async function ownGoogleSubjects(userId: string): Promise<Set<string>> {
  const out = new Set<string>();
  for (const a of await gmailAccountsOf(userId, 'PRIVATE')) {
    if (a.status !== 'ACTIVE' || a.toolkit?.slug !== 'gmail' || a.isDisabled) continue;
    try { out.add((await googleIdentityFor(a.id, userId)).subject); } catch { /* an unusable authorization is not proof */ }
  }
  return out;
}

/** Requires a durable cleanup claim excluding promotion. Refuses real accounts; true when nothing remains. */
export async function deleteProvisionalAuthorizations(provisionalUserId: string): Promise<boolean> {
  if (db.prepare('SELECT 1 FROM users WHERE id=?').get(provisionalUserId)) return false;
  try {
    for (const a of await gmailAccountsOf(provisionalUserId, 'ALL')) {
      if (db.prepare('SELECT 1 FROM users WHERE id=?').get(provisionalUserId)) return false;
      await composio().connectedAccounts.delete(a.id);
    }
    return (await gmailAccountsOf(provisionalUserId, 'ALL')).length === 0;
  } catch { return false; }
}
