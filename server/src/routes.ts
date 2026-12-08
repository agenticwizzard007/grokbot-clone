import { resumeDurableJob } from './agent/loop.js';
import { agentFileApi } from './agent-file/routes.js';
import { visibleConnections, connectionSummary } from './connection-details.js';
import { isEffort } from './types.js';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { activityApi } from './routes-activity.js';
import { steerApi } from './routes-steer.js';
import { checkRoutineCreate } from './routine-limits.js';
import { stream } from 'hono/streaming';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { db, now } from './db.js';
import { env } from './env.js';
import { connectReturnLinks } from './connect-return.js';
import { newId } from './lib/ids.js';
import { hub } from './lib/hub.js';
import { activeSessionPredicate, activeSessionBounds, clearSessionCookies, createSession, destroySession, requireUser, requireRecentAuth, recentlyAuthenticated, userFromCookieHeader, revokeSession, sessionHash, sessionFromCookie, type AuthVars } from './lib/auth.js';
import { appendRow, clearConversation, emitBot, getBot, getBotRow, getLive, getRow, listBots, listRoutines, listRows, listRowChanges, listTasks, listAccountTasks, toRoutine, updateRow } from './store.js';
import { enqueue, interrupt, resolveApproval, runInBotQueue } from './agent/loop.js';
import { cloudComputerFor, computerKindFor, computers } from './computers/index.js';
import { catalog, connectedToolkits, connectionsDetail, manageConnection, removeExpiredConnection, ExpiredConnectionRemovalError, disconnect, invalidateComposioSession, connectFailureStatus, toolkitInfo, enabledNoAuthToolkits } from './composio.js';
import { ConnectionCardChanged, pendingConnectionCards, reconcileConnectionCards, startCardConnect } from './agent/connection-cards.js';
import { runRoutine, scheduleRoutine, testRunRoutine, unscheduleRoutine } from './routines.js';
import { stripOn, withRunStrips } from './routines/strip.js';
import { listRoutineRuns } from './deliverables/runs.js';
import { deleteEventTrigger, isEventSchedule } from './triggers.js';
import { flagMode } from './lib/flags.js';
import { dispatchRoomMessage } from './agent/rooms.js';
import { chatRetryState } from './agent/chat-retry.js';
import { acceptMessage, SubmissionConflict } from './agent/message-receipts.js';
import { JobCapacityError } from './agent/jobs.js';
import { transactionWithEffects } from './lib/commit-effects.js';
import { ModelAccessRequired, MODEL_ACCESS_NOTICE, NEEDS_MODEL_ACCESS } from './lib/model-access.js';
import { hasModelAccess } from './lib/llm.js';
import { voiceApi } from './voice.js';
import { createBot, assertPrimaryRemovalAllowed, transferPrimary, botPatchSchema, botCreateSchema, BRIEF_FIELDS } from './bots.js';
import { readJson, zodMessage } from './lib/json.js';
import { apiBodyLimit } from './security/body-limits.js';
import { UploadError, claimUploads, isUploadId } from './uploads/store.js';
import { MAX_ATTACHMENTS, TOO_MANY } from './uploads/policy.js';
import { renameSetupGreeting, skipSetup, SetupSkipError } from './bot-setup.js';
import { activateSetup, beginSetupInterview, briefSchema, emitSetup, getSetup, repairActiveSetup, removeSetupFiles, setupFiles, setupView, writeSetupFiles, coworkerSetups, coworkerSetup } from './bot-setup.js';
import { importTeammate, provisionTeammate } from './agent/teammates.js';
import type { ComputerState, ServerEvent, Toolkit } from './types.js';
import { compareAppPriority, matchesAppCategory } from './app-catalog.js';
import { planModelAllowed } from './cli/catalog.js';
import { textCallbackScope } from './messaging/actions.js';
import { deliver } from './messaging/bridge.js';
import { isChannel, lastUserChannel, signUser, verifyUserSig } from './messaging/store.js';
import { createAccount, deleteAccount, updateProfile, AccountAuthorizationChanged } from './accounts.js';
import { adoptAccountTimezone } from './proactive.js';
import { finishNativeLogin, nativeAuth } from './native-auth.js';
import { computersApi } from './computers/inventory-routes.js';
import { macControlApi } from './mac-control/routes.js';
import { appleAuth } from './auth/apple.js';
import { appleAvailableForAgent } from './auth/apple-provider.js';
import { openrouterAuth } from './auth/openrouter.js';
import { providerApi } from './providers/routes.js';
import { googleAuth, googleLinked, googleSignInAvailable } from './auth/google.js';
import { currentSessionHash } from './security/request-context.js';
import { onSessionRevoked } from './security/session-lifecycle.js';
import { isTenant } from './deployment.js';
import { appSuggestionsApi } from './routes-app-suggestions.js';
import { uiApi } from './ui/index.js';
import { handoffsApi } from './routes-handoffs.js';
import { flowApi } from './flow/routes.js';
import { configureFlowRefresh } from './flow/summary.js';
import { recordFlowConnections } from './flow/cache.js';
import { enqueueSystemRequest } from './coordination/requests.js';
import { handoffTasksApi } from './handoffs/tasks.js';
import { ownBot as ownHandoffBot, requireEnabled, missing, sha256 } from './handoffs/db.js';
import { HandoffError } from './handoffs/errors.js';
import { saveOutput } from './handoffs/outputs.js';
import { messageRefSchema } from './handoffs/handoff-service.js';
import { vaultApi } from './vault/routes.js';
import { limitApi } from './routes-limit.js';
import { waitsApi } from './routes-waits.js';
import { routineChecksApi } from './routes-routine-checks.js';
import { jobsNotifyApi } from './routes-jobs.js';

configureFlowRefresh(enqueueSystemRequest);

// Only public app facts enter the display cache. Account identities and credentials never do.
function snapshotFlowConnections(userId: string, accounts: Awaited<ReturnType<typeof connectionsDetail>>, names: { slug: string; name: string }[] = []) {
  const snapshot = connectionSummary(accounts);
  const ids = [...new Set(snapshot.connections.map(account => account.toolkit))];
  recordFlowConnections(userId, ids.map(id => ({ id, name: names.find(app => app.slug === id)?.name ?? id, attention: !snapshot.connected.includes(id) })));
}

export const api = new Hono<AuthVars>();
api.route('/ui', uiApi);

const findOrCreateUser = (email: string, name?: string, preferId?: string) => createAccount({ email, name, preferId, source: 'web', developmentEmailLookup: true });

// ---------- auth ----------

api.route('/auth/native', nativeAuth);
api.route('/auth/apple', appleAuth);
api.route('/auth/google', googleAuth);
api.route('/auth/openrouter', openrouterAuth);
api.route('/providers', providerApi);
api.route('/jobs', jobsNotifyApi); // S15: job token auth, so before the session middleware

api.get('/auth/me', (c) => {
  const session = userFromCookieHeader(c.req.header('cookie'));
  const user = session ? { ...session, timezone: ((db.prepare('SELECT timezone FROM users WHERE id=?').get(session.id) as { timezone?: string | null } | undefined)?.timezone ?? null) } : null;
  const appleLinked = !!user && !!db.prepare('SELECT 1 FROM apple_identities WHERE user_id=?').get(user.id);
  return c.json({ user, devLogin: env.devLogin, googleLogin: googleSignInAvailable(), googleLinked: !!user && googleLinked(user.id), appleLogin: appleAvailableForAgent(c.req.header('user-agent')), appleLinked });
});

/** Explicit account time zone changes also update schedules that used the account default. */
const validTimezone = (tz: string) => { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; } };
const mePatchSchema = z.object({ timezone: z.string().trim().min(1).max(100).refine(validTimezone, 'Use an IANA time zone such as Europe/London.') }).strict();
api.patch('/auth/me', requireUser, async (c) => {
  const body = await readJson(c, mePatchSchema); if (!body.ok) return body.response;
  const userId = c.get('user').id;
  const timezone = new Intl.DateTimeFormat('en-US', { timeZone: body.data.timezone }).resolvedOptions().timeZone;
  updateProfile(userId, { timezone });
  adoptAccountTimezone(userId, timezone);
  // R2F-017: synopsis lines and schedules that follow the account zone refresh without a manual Refresh.
  hub.emit(userId, { type: 'synopses', timezone });
  return c.json({ user: { ...c.get('user'), timezone } });
});

api.post('/auth/dev', async (c) => {
  if (!env.devLogin || process.env.NODE_ENV === 'production') return c.json({ error: 'disabled' }, 403);
  const body = await readJson(c); if (!body.ok) return body.response;
  const { email, name } = body.data as { email?: unknown; name?: unknown };
  if (typeof email !== 'string' || !email.includes('@') || (name !== undefined && typeof name !== 'string')) return c.json({ error: 'email required' }, 400);
  const { id } = findOrCreateUser(email, name);
  createSession(c, id);
  return c.json({ ok: true });
});

api.post('/auth/logout', requireUser, (c) => { destroySession(c); return c.json({ ok: true }); });

api.get('/auth/sessions', requireUser, c => {
  const current = currentSessionHash();
  const sessions = (db.prepare(`SELECT token,created_at,expires_at,last_seen_at FROM auth_sessions s WHERE user_id=? AND ${activeSessionPredicate}`).all(c.get('user').id, ...activeSessionBounds()) as any[]).map(({ token, ...row }) => ({ ...row, id: token, current: token === current }));
  return c.json({ sessions });
});
api.delete('/auth/sessions/:id', requireUser, c => {
  const row = db.prepare('SELECT token FROM auth_sessions WHERE user_id=? AND token=?').get(c.get('user').id, c.req.param('id')) as { token: string } | undefined;
  if (!row) return c.json({ error: 'Session not found.' }, 404);
  const revokedCurrent = row.token === currentSessionHash();
  revokeSession(row.token);
  if (revokedCurrent) clearSessionCookies(c);
  return c.json({ ok: true, revokedCurrent });
});

// everything below requires a session
api.use('/*', async (c, next) => {
  if (c.req.path.startsWith('/api/auth/') || c.req.path.startsWith('/api/apps/callback') || c.req.path.startsWith('/api/messaging/inkbox/webhook') || c.req.path.startsWith('/api/join/') || c.req.path === '/api/health') return next();
  // A phone not yet signed in exchanges a one-time Mac link code here (its own boundary, limits and checks).
  if (c.req.path === '/api/mac/link/exchange' && c.req.method === 'POST') return next();
  return requireUser(c, next);
});

// This API has no platform signup administration; the platform server owns those routes.
api.get('/platform/signup', c => c.json({ admin: false }));

// R2F-019: byte caps before any JSON is parsed on Bot, card answer and approval routes.
api.use('/bots', apiBodyLimit);
api.use('/bots/*', apiBodyLimit);
api.use('/approvals/*', apiBodyLimit);
api.route('/', agentFileApi);
// Password vault: session user scoped, behind requestBoundary (CSRF, nosniff, no-store) from requireUser.
api.route('/vault', vaultApi);
// Phone control of the user's Mac, relayed through this server (docs/phone-mac-control.md).
api.route('/mac', macControlApi);
api.route('/computers', computersApi);
api.route('/', appSuggestionsApi);
// Live tool activity: replay after a cursor and per Bot history (session required above).
api.route('/', activityApi);
// Capture a device suggestion once. Explicit account choices always win, including concurrent writes.
api.post('/account/timezone', apiBodyLimit, async c => {
  const parsed = await readJson(c, z.object({ timezone: mePatchSchema.shape.timezone, expectedUserId: z.string().min(1) }).strict());
  if (!parsed.ok) return parsed.response;
  const userId = c.get('user').id;
  if (parsed.data.expectedUserId !== userId) return c.json({ error: 'Your account changed. Reload before saving the time zone.' }, 409);
  const timezone = new Intl.DateTimeFormat('en-US', { timeZone: parsed.data.timezone }).resolvedOptions().timeZone;
  const changed = db.transaction(() => {
    if (!db.prepare('UPDATE users SET timezone=? WHERE id=? AND timezone IS NULL').run(timezone, userId).changes) return false;
    adoptAccountTimezone(userId, timezone);
    return true;
  })();
  if (changed) hub.emit(userId, { type: 'synopses', timezone });
  const saved = db.prepare('SELECT timezone FROM users WHERE id=?').get(userId) as { timezone: string | null };
  return c.json({ timezone: saved.timezone, captured: changed });
});
// Steering a running turn (flag turn_steer); hands every request on to the routes below when off.
api.route('/', steerApi);
// Plan limit notice actions (B5.1 to B5.5).
api.route('/', limitApi);
// Follow-ups (wait_until): the Bot settings list and Cancel (session required above).
api.route('/', waitsApi);
api.route('/', routineChecksApi);

// The standalone service routers return records. Add the UI envelopes here while
// retaining the record fields for existing API clients and the service tests.
for (const path of ['/outputs/*', '/handoffs', '/handoffs/*', '/handoff-settings', '/loops', '/loops/*']) {
  api.use(path, async (c, next) => {
    await next();
    if (!c.res.ok || !c.res.headers.get('Content-Type')?.includes('application/json')) return;
    const value = await c.res.clone().json();
    const route = c.req.path.replace(/^\/api/, '');
    let extra: Record<string, unknown> | undefined;
    // Job lookups already return their { output, terminal } envelope.
    if (/^\/outputs\/[^/]+$/.test(route)) extra = { output: value };
    else if (route === '/handoff-settings') extra = { settings: value };
    else if (route.startsWith('/handoffs') && value.id) {
      const { events, sourceOutput, resultOutput, ...handoff } = value;
      extra = { handoff };
    } else if (route.startsWith('/loops') && value.id) {
      const { steps, verdicts, iterations, bestOutput, events, resultText, usage, gate, ...loop } = value;
      extra = { loop };
      if (steps) {
        extra.usage = { tracked: !!usage?.tracked, ...(typeof usage?.costUsd === 'number' ? { costUsd: usage.costUsd } : {}), ...(typeof usage?.tokens === 'number' ? { tokens: usage.tokens } : {}) };
        extra.gate = gate?.kind ? { ...gate, kind: gate.kind === 'each' ? 'iteration' : gate.kind, iteration: value.iteration, expiresAt: gate.requestedAt + 86400_000 } : undefined;
        extra.canExtend = !gate?.extended && value.spec.limits.maxIterations <= 8 && (value.stopReason === 'max_iterations' || gate?.kind === 'cap');
      }
    } else if (/^\/loops\/[^/]+\/events$/.test(route)) {
      extra = { next: value.events.length < Number(c.req.query('limit') ?? 200) ? null : value.next };
    }
    if (extra) {
      const headers = new Headers(c.res.headers); headers.delete('Content-Length');
      c.res = new Response(JSON.stringify({ ...value, ...extra }), { status: c.res.status, headers });
    }
  });
}
// A room message belongs to its speaking member. Preserve that producer when
// snapshotting the message so the normal handoff membership checks still apply.
api.post('/outputs/from-message', apiBodyLimit, async (c, next) => {
  const parsed = await readJson(c, messageRefSchema); if (!parsed.ok) return parsed.response;
  const { botId, generation, seq } = parsed.data, userId = c.get('user').id;
  try {
    requireEnabled(userId);
    const bot = ownHandoffBot(userId, botId);
    if (bot.kind !== 'room') return next();
    const stored = db.prepare("SELECT body FROM rows WHERE bot_id=? AND generation=? AND seq=? AND kind='message'").get(botId, generation, seq) as { body: string } | undefined;
    if (!stored) missing();
    const message = JSON.parse(stored!.body);
    if (message.role !== 'assistant' || message.audience === 'internal' || message.streaming || message.from?.kind !== 'bot'
      || !JSON.parse(bot.members ?? '[]').includes(message.from.id)) missing();
    const producer = ownHandoffBot(userId, message.from.id);
    if (producer.kind === 'room') missing();
    const text = typeof message.text === 'string' ? message.text : '';
    c.header('Cache-Control', 'private, no-store');
    return c.json(saveOutput({ userId, botId: producer.id, body: text, source: 'message', final: true,
      sourceKey: `room-message:${botId}:${generation}:${seq}:${sha256(text)}` }));
  } catch (error) {
    if (error instanceof HandoffError) return c.json({ error: error.message, code: error.code }, error.status as 400 | 404 | 409 | 422 | 503);
    throw error;
  }
});
api.route('/', handoffsApi);
// The task router has a wildcard session guard. Keep it inside its endpoint so
// it cannot intercept later public routes, including app OAuth callbacks.
api.get('/handoff-task-links', c => {
  const url = new URL(c.req.url); url.pathname = '/handoff-task-links';
  return handoffTasksApi.fetch(new Request(url, c.req.raw), c.env);
});
api.route('/', flowApi);

// ---------- events (SSE) ----------

api.delete('/account', requireRecentAuth, async (c) => {
  const origin = c.req.header('origin');
  if (origin && ![new URL(env.appUrl).origin, new URL(env.serverUrl).origin].includes(origin)) return c.json({ error: 'Invalid request origin.' }, 403);
  const body = await c.req.json().catch(() => null);
  if (body?.confirmation !== 'DELETE') return c.json({ error: 'Confirm account deletion first.' }, 400);
  const userId = c.get('user').id;
  if (typeof body.expectedUserId !== 'string' || !body.expectedUserId) return c.json({ error: 'Confirm the account for this request.' }, 400);
  if (body.expectedUserId !== userId) return c.json({ error: 'Your account changed. Reload before deleting your account.', code: 'account_changed' }, 409);
  try {
    if(isTenant)return c.json({error:'Account deletion must be authorized by the platform.'},403);
    await deleteAccount(userId,()=>{
      if(!recentlyAuthenticated(c)||userFromCookieHeader(c.req.header('cookie'))?.id!==userId)throw new AccountAuthorizationChanged();
    });
    destroySession(c);
    return c.json({ ok: true });
  } catch(error) {
    if(error instanceof AccountAuthorizationChanged)return c.json({error:'Sign in again to delete your account.',code:'reauth_required'},401);
    return c.json({ error: 'Could not finish account deletion. If you use Apple sign-in, Apple access must be revoked first. Please try again.' }, 502);
  }
});

/** Hard cap on undelivered events per subscriber; past it the stream is closed and the client resyncs on reconnect. */
export const SSE_QUEUE_CAP = 5000;
export const SSE_HEARTBEAT_MS = 10_000;
/** Snapshot style events replace an older undelivered copy for the same bot instead of piling up (MF-011). */
export function sseCoalesceKey(ev: ServerEvent): string | null {
  if (ev.type === 'live') return `live:${ev.state.botId}`;
  if (ev.type === 'bot') return `bot:${ev.bot.id}`;
  if (ev.type === 'roster') return 'roster';
  if (ev.type === 'computer') return 'computer';
  if (ev.type === 'synopses') return 'synopses';
  // Streaming updates rewrite one row many times; only its latest body matters.
  if (ev.type === 'rows' && ev.rows.length === 1) return `rows:${ev.botId}:${ev.generation}:${ev.rows[0].seq}`;
  return null;
}
export class SseQueue {
  private items: { key: string | null; data: string; type: ServerEvent['type']; botId?: string; runId?: string; running?: boolean }[] = [];
  get length() { return this.items.length; }
  /** Returns false when the subscriber is too far behind to keep. */
  push(ev: ServerEvent): boolean {
    const key = sseCoalesceKey(ev);
    const botId = ev.type === 'live' ? ev.state.botId : ev.type === 'rows' ? ev.botId : undefined;
    const runId = ev.type === 'live' ? ev.state.runId : ev.runId;
    if (key !== null) {
      const i = this.items.findLastIndex((item) => item.key === key);
      // A run's start must arrive before its rows, and its stop before the next
      // start. Coalescing across either boundary would make the client reject
      // the new reply or accept old text under the wrong live state.
      const boundary = i >= 0 && ev.type === 'live' && runId && (
        this.items[i].runId !== runId || this.items[i].running !== ev.state.isRunning ||
        this.items.slice(i + 1).some(item => item.botId === botId && item.type === 'rows')
      );
      if (i >= 0 && !boundary) this.items.splice(i, 1);
    }
    if (this.items.length >= SSE_QUEUE_CAP) return false;
    this.items.push({ key, data: JSON.stringify(ev), type: ev.type, botId, runId, running: ev.type === 'live' ? ev.state.isRunning : undefined });
    return true;
  }
  shift(): string | undefined { return this.items.shift()?.data; }
}

api.get('/events', (c) => {
  const user = c.get('user');
  // Set these before the first write. Leave protocol framing to the adapter:
  // streamSSE adds HTTP/1 hop-by-hop headers that are invalid on HTTP/2.
  c.header('Content-Type', 'text/event-stream; charset=utf-8');
  c.header('Cache-Control', 'no-cache, no-transform');
  c.header('X-Accel-Buffering', 'no');
  c.header('Content-Encoding', 'identity');
  return stream(c, async (stream) => {
    const queue = new SseQueue();
    let wake: (() => void) | null = null;
    const unsub = hub.subscribe(user.id, (ev) => { if (!queue.push(ev)) { stream.abort(); return; } wake?.(); });
    const off = onSessionRevoked(sessionHash(sessionFromCookie(c.req.header('cookie')) ?? ''), () => stream.abort());
    const expiry = setInterval(() => { if (!userFromCookieHeader(c.req.header('cookie'))) stream.abort(); }, 15_000).unref();
    const cleanup = () => { clearInterval(expiry); off(); unsub(); wake?.(); };
    stream.onAbort(cleanup);
    // Each write is a complete SSE frame. Data pings also reach the browser watchdog.
    const write = (data: string) => stream.write(`data: ${data}\n\n`);
    try {
      await write(JSON.stringify({ type: 'hello', serverTime: now() }));
      while (!stream.aborted) {
        if (!queue.length) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, SSE_HEARTBEAT_MS);
            wake = () => { clearTimeout(timer); resolve(); };
          });
          wake = null;
          if (stream.aborted) break;
          if (!queue.length) {
            // Comments keep intermediaries alive; data pings also feed the browser watchdog.
            await stream.write(': ping\ndata: {"type":"ping"}\n\n');
            continue;
          }
        }
        while (queue.length && !stream.aborted) await write(queue.shift()!);
      }
    } finally { cleanup(); }
  });
});

// ---------- bots ----------
api.get('/jobs', c => c.json({ jobs: db.prepare("SELECT id,bot_id,state,created_at,started_at,finished_at FROM agent_jobs WHERE user_id=? ORDER BY created_at DESC LIMIT 200").all(c.get('user').id) }));
api.get('/runtime/events', c => c.json({ failures: isTenant ? db.prepare('SELECT id,error_code,received_at FROM runtime_event_failures ORDER BY received_at DESC LIMIT 200').all() : [] }));

/** Longest user message, room message or card answer accepted (MF-009). */
export const MAX_MESSAGE_CHARS = 32_000;
const MESSAGE_TOO_LONG = 'Message is too long (max 32,000 characters).';
const approvalDecisionSchema = z.object({ decision: z.enum(['allow', 'always', 'deny']) }).strict();
const routinePatchSchema = z.object({ enabled: z.boolean() }).strict();

class PatchConflict extends Error { constructor(message: string, readonly status: 404 | 409) { super(message); } }

const ownBot = (userId: string, id: string) => {
  const b = getBotRow(id);
  return b && b.user_id === userId ? b : null;
};

api.get('/bots', (c) => {
  const started = performance.now();
  const userId = c.get('user').id;
  const bots = listBots(userId);
  for (const bot of bots) repairActiveSetup(bot.id);
  // Reuse the roster instead of hydrating every Bot and its preview a second time.
  const live = bots.map(bot => getLive(bot.id));
  c.header('Server-Timing', `bots;dur=${(performance.now() - started).toFixed(1)}`);
  return c.json({ bots, live });
});

api.post('/bots', async (c) => {
  const parsed = await readJson(c, botCreateSchema);
  if (!parsed.ok) return parsed.response;
  const { expectedUserId, ...body } = parsed.data;
  const userId = c.get('user').id;
  if (expectedUserId !== undefined && expectedUserId !== userId) {
    return c.json({ error: 'Your account changed. Reload before creating this Bot.', code: 'account_changed' }, 409);
  }
  const brief = body.brief === undefined ? undefined : briefSchema.safeParse(body.brief);
  if (brief && !brief.success) return c.json({ error: brief.error.message }, 400);
  const bot = createBot(userId, { ...body, name: body.name ?? '', isPrimary: false, brief: brief?.data, source: { messages: [] } });
  beginSetupInterview(bot.id);
  return c.json({ bot: getBot(bot.id) });
});

api.post('/bots/import', async (c) => {
  // R2F-037: malformed, empty or non-object bodies are a plain 400 from readJson, like every other handler.
  const body = await readJson(c); if (!body.ok) return body.response;
  const { manifest, name, expectedUserId } = body.data;
  const userId = c.get('user').id;
  if (expectedUserId !== undefined) {
    if (typeof expectedUserId !== 'string' || !expectedUserId) return c.json({ error: 'Confirm the account for this import.' }, 400);
    if (expectedUserId !== userId) return c.json({ error: 'Your account changed. Reload before importing this setup.', code: 'account_changed' }, 409);
  }
  try { return c.json(await importTeammate(userId, manifest, name)); }
  catch (e: any) { return c.json({ error: e instanceof z.ZodError ? zodMessage(e) : String(e?.message ?? e) }, 400); }
});

api.get('/bots/:id/setup', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  const view = b && setupView(b.id);
  if (!view) return c.json({ error: 'No saved setup for this Bot.' }, 404);
  return c.json(view);
});

api.get('/bots/:id/coworker-setups', (c) => {
  try { return c.json({ setups: coworkerSetups(c.get('user').id, c.req.param('id')) }); }
  catch { return c.json({ error: 'Coordinator not found.' }, 404); }
});

api.post('/bots/:id/setup/interview', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b || b.kind === 'room' || b.hidden) return c.json({ error: 'not found' }, 404);
  await runInBotQueue(b.id, async () => { beginSetupInterview(b.id); });
  return c.json(setupView(b.id));
});

api.post('/bots/:id/setup/activate', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const body = await readJson(c); if (!body.ok) return body.response;
  const { revision, coordinatorId } = body.data;
  if (!Number.isInteger(revision)) return c.json({ error: 'A configuration revision is required.' }, 400);
  try {
    await runInBotQueue(b.id, async () => {
      if (coordinatorId !== undefined) coworkerSetup(c.get('user').id, coordinatorId, b.id);
      return activateSetup(b.id, revision);
    });
    return c.json(setupView(b.id));
  } catch (e: any) { return c.json({ error: String(e?.message ?? e) }, 409); }
});

// MF-010 (WS2): "Skip setup" activates the current brief with safe defaults.
api.post('/bots/:id/setup/skip', async (c) => {
  const userId = c.get('user').id;
  const botId = c.req.param('id');
  const bot = ownBot(userId, botId);
  if (!bot || bot.kind === 'room' || bot.hidden) return c.json({ error: 'not found' }, 404);
  const setup = getSetup(botId);
  if (!setup || setup.onboarding.status === 'active') return c.json({ error: 'This Bot is already active.' }, 409);
  // Stop the interview before joining its queue so a slow setup turn cannot block Skip.
  interrupt(botId, undefined, 'setup');
  try {
    return c.json(await runInBotQueue(botId, async () => ({ ...skipSetup(userId, botId), bot: getBot(botId)! })));
  }
  catch (e: any) { return c.json({ error: String(e?.message ?? e) }, e instanceof SetupSkipError ? e.status : 409); }
});

api.get('/bots/:id/setup/:file', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const name = c.req.param('file');
  const files = setupFiles(b.id);
  if (!Object.hasOwn(files, name)) return c.json({ error: 'not found' }, 404);
  return c.body(files[name], 200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${name}"`, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
});

api.post('/bots/:id/setup/retry', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b || !getSetup(b.id)) return c.json({ error: 'not found' }, 404);
  return c.json({ computer: await provisionTeammate(c.get('user').id, b.id) });
});

api.patch('/bots/:id', async (c) => {
  const userId = c.get('user').id;
  const b = ownBot(userId, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const body = await readJson(c);
  if (!body.ok) return body.response;
  const parsed = botPatchSchema.safeParse(body.data);
  if (!parsed.success) {
    // Keep the established short messages for fields older clients already handle.
    const field = String(parsed.error.issues[0]?.path[0] ?? '');
    if (body.data.expectedInstructions !== undefined && (field === 'instructions' || field === 'expectedInstructions')) return c.json({ error: 'bad instructions' }, 400);
    if (field === 'model' || field === 'effort' || field === 'fast') return c.json({ error: `bad ${field}` }, 400);
    return c.json({ error: zodMessage(parsed.error) }, 400);
  }
  const p = parsed.data;
  // A plan model must be one the connected CLI reports (when its catalog is known here).
  if (p.model && !(await planModelAllowed(userId, p.model))) return c.json({ error: 'bad model' }, 400);
  const cols: Record<string, string> = { name: 'name', label: 'label', description: 'description', instructions: 'instructions', avatarShape: 'avatar_shape', avatarColor: 'avatar_color', mode: 'mode', effort: 'effort', pinned: 'pinned', voice: 'voice', voiceSpeed: 'voice_speed', voiceLanguage: 'voice_language', model: 'model', fast: 'fast' };
  const manifestCols = new Set(['name', 'label', 'description', 'instructions', 'avatarShape', 'avatarColor', 'mode', 'effort', 'model', 'voice', 'voiceSpeed', 'voiceLanguage']);
  const sqlValue = (v: unknown) => typeof v === 'boolean' ? (v ? 1 : 0) : v;
  let result: { briefChanged: boolean; manifestChanged: boolean };
  try {
    // One transaction: every field, the instructions compare-and-set and the setup revision land together or not at all.
    result = db.transaction(() => {
      const current = db.prepare('SELECT * FROM bots WHERE id=? AND user_id=?').get(b.id, userId) as Record<string, unknown> | undefined;
      if (!current) throw new PatchConflict('not found', 404);
      // The inline configuration editor supplies its original text so a delayed or
      // missed roster event cannot let one browser overwrite another browser's edit.
      if (p.expectedInstructions !== undefined && current.instructions !== p.expectedInstructions)
        throw new PatchConflict('Instructions changed elsewhere. Reload the current instructions before saving.', 409);
      const changed: string[] = [];
      for (const [k, col] of Object.entries(cols)) {
        const v = (p as Record<string, unknown>)[k];
        if (v === undefined) continue;
        const next = sqlValue(v);
        if (current[col] === next) continue;
        db.prepare(`UPDATE bots SET ${col}=?, updated_at=? WHERE id=?`).run(next, now(), b.id);
        changed.push(k);
      }
      // MF-013: only a brief relevant edit is a new setup revision; model, effort, voice or pin changes are not.
      const briefChanged = changed.some((k) => (BRIEF_FIELDS as readonly string[]).includes(k));
      if (briefChanged && getSetup(b.id)) db.prepare('UPDATE bot_setups SET revision=revision+1, updated_at=? WHERE bot_id=?').run(now(), b.id);
      return { briefChanged, manifestChanged: changed.some((k) => manifestCols.has(k)) };
    })();
  } catch (e) {
    if (e instanceof PatchConflict) return c.json({ error: e.message }, e.status);
    throw e;
  }
  if (typeof p.name === 'string' && p.name !== b.name) renameSetupGreeting(b.id, b.name, p.name); // MF-035 (WS2)
  if (result.manifestChanged && getSetup(b.id)) writeSetupFiles(b.id);
  if (result.briefChanged && getSetup(b.id)) emitSetup(b.id);
  emitBot(b.id);
  return c.json({ bot: getBot(b.id) });
});

api.delete('/bots/:id', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const routines=listRoutines(b.id);
  const { uiConfigService } = await import('./ui/index.js');
  try { uiConfigService.removeBotReferences(c.get('user').id, b.id, ()=>{
    assertPrimaryRemovalAllowed(c.get('user').id,b.id);
    interrupt(b.id);
    db.prepare('DELETE FROM screens WHERE bot_id=?').run(b.id);
    db.prepare('DELETE FROM bots WHERE id=?').run(b.id);
  }); } catch(e) { return c.json({error:(e as Error).message},409); }
  for(const r of routines) unscheduleRoutine(r.id);
  void computers.resetScreen(c.get('user').id,b.id).catch(()=>{});
  removeSetupFiles(b.id);
  hub.emit(c.get('user').id, { type: 'roster' });
  return c.json({ ok: true });
});

api.post('/bots/:id/primary', (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  if (!b.is_primary) {
    const primary=db.prepare('SELECT id FROM bots WHERE user_id=? AND is_primary=1 LIMIT 1').get(user.id) as {id:string}|undefined;
    try { if(primary) transferPrimary(user.id,primary.id,b.id);
      else {
        const eligible=db.prepare("SELECT 1 FROM bots b JOIN bot_setups s ON s.bot_id=b.id WHERE b.id=? AND b.user_id=? AND COALESCE(b.hidden,0)=0 AND b.parent_bot_id IS NULL AND COALESCE(b.kind,'agent')!='room' AND s.onboarding_status='active'").get(b.id,user.id);
        if(!eligible) return c.json({error:'Activate a permanent teammate before choosing a primary.'},409);
        db.prepare('UPDATE bots SET is_primary=1 WHERE id=? AND user_id=?').run(b.id,user.id);
      }
    } catch(e) { return c.json({error:(e as Error).message},409); }
  }
  hub.emit(user.id, { type: 'roster' });
  return c.json({ ok: true });
});

api.post('/bots/:id/read', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  db.prepare('UPDATE bots SET unread=0 WHERE id=?').run(b.id);
  emitBot(b.id);
  return c.json({ ok: true });
});

// ---------- conversation ----------

api.get('/bots/:id/rows', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const rawBefore = c.req.query('beforeSeq');
  const rawLimit = c.req.query('limit');
  if (rawBefore !== undefined && rawBefore !== '' && !/^-?\d+$/.test(rawBefore)) return c.json({ error: 'beforeSeq must be an integer.' }, 400);
  if (rawLimit !== undefined && !/^-?\d+$/.test(rawLimit)) return c.json({ error: 'limit must be an integer.' }, 400);
  const beforeSeq = rawBefore ? Number(rawBefore) : undefined;
  const limit = rawLimit === undefined ? 24 : Math.max(1, Math.min(500, Number(rawLimit)));
  // Activation and roster/setup reads repair legacy setup cards. History reads
  // stay read-only and bounded, including the first conversation page.
  const rows = listRows(b.id, { beforeSeq, limit });
  return c.json({ generation: b.generation, revision: b.rev, rows, olderCursor: rows.length === limit ? rows[0].seq : null });
});

// Only changed rows in the already opened range are reconciled after reconnect.
api.get('/bots/:id/row-changes', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const values = ['afterRev', 'throughRev', 'minSeq'].map(key => c.req.query(key));
  if (values.some(value => value === undefined || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))) {
    return c.json({ error: 'Revision and sequence cursors must be nonnegative integers.' }, 400);
  }
  const [afterRev, throughRev, minSeq] = values.map(Number);
  const rows = listRowChanges(b.id, b.generation, afterRev, Math.min(throughRev, b.rev), minSeq);
  return c.json({ generation: b.generation, rows, nextRev: rows.length === 200 ? rows[rows.length - 1].updatedSeq : null });
});

class ConversationChanged extends Error {}
/** Upload ids on a message body: absent means none; anything malformed is rejected. */
function messageAttachmentIds(value: unknown): string[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_ATTACHMENTS * 2 || !value.every(isUploadId)) return null;
  return value;
}

api.post('/bots/:id/messages', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const body = await readJson(c); if (!body.ok) return body.response;
  const { text: rawText, submissionId, expectedGeneration, attachments: rawAttachments } = body.data;
  // Attachments are upload ids from /api/uploads; a message may be only attachments.
  const attachmentIds = messageAttachmentIds(rawAttachments);
  if (!attachmentIds) return c.json({ error: 'Invalid attachments.' }, 400);
  const text = rawText === undefined && attachmentIds.length ? '' : rawText;
  if (typeof text !== 'string' || (!text.trim() && !attachmentIds.length)) return c.json({ error: 'empty' }, 400);
  if (attachmentIds.length > MAX_ATTACHMENTS) return c.json({ error: TOO_MANY }, 400);
  if (text.length > MAX_MESSAGE_CHARS) return c.json({ error: MESSAGE_TOO_LONG }, 413);
  if (submissionId !== undefined && (typeof submissionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(submissionId)))
    return c.json({ error: 'Invalid submission ID.' }, 400);
  if (expectedGeneration !== undefined && (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 1))
    return c.json({ error: 'Invalid conversation generation.' }, 400);
  try {
    const userId = c.get('user').id;
    // The receipt fingerprint covers the attachment ids, so a replay cannot swap files.
    const receiptContent = attachmentIds.length ? JSON.stringify([text, attachmentIds]) : text;
    const receipt = acceptMessage(userId, b.id, submissionId, receiptContent, () => {
      // Admission runs after receipt lookup and inside the transaction that writes the row and jobs.
      if (expectedGeneration !== undefined && expectedGeneration !== getBotRow(b.id)?.generation) {
        throw new ConversationChanged('This conversation has changed. Open the current conversation to send your message.');
      }
      const attachments = attachmentIds.length ? claimUploads(userId, b.id, attachmentIds, () => getBotRow(b.id)!.next_seq) : [];
      const steerStatus = c.get('messageSteerStatus');
      const row = appendRow(b.id, 'message', { type: 'message', role: 'user', text: text.trim(), ...(attachments.length ? { attachments } : {}), ...(steerStatus ? { steerStatus } : {}) });
      const jobIds: string[] = [];
      const ids = attachmentIds.length ? { attachments: attachmentIds } : {};
      // Reserve every responder inside the receipt transaction. Events, live state and
      // execution are deferred until commit and discarded if any reservation fails.
      if (b.kind === 'room') dispatchRoomMessage(b.id, text.trim(), (id, trigger) => { jobIds.push(enqueue(id, { ...trigger, ...ids })); }, attachments);
      else jobIds.push(enqueue(b.id, { type: 'user', text: text.trim(), ...ids }));
      return { row, jobIds, ...(steerStatus ? { status: steerStatus } : {}) };
    });
    emitBot(b.id);
    return c.json(receipt);
  } catch (error) {
    if (error instanceof SubmissionConflict) return c.json({ error: error.message }, 409);
    if (error instanceof UploadError) return c.json({ error: error.message, code: 'attachment_unavailable' }, error.status === 404 ? 404 : error.status === 409 ? 409 : 400);
    if (error instanceof ConversationChanged) return c.json({ error: error.message, code: 'conversation_changed' }, 409);
    if (error instanceof JobCapacityError) {
      c.header('Retry-After', '5');
      return c.json({ error: error.message, code: 'chat_capacity', retryable: true }, 429);
    }
    throw error;
  }
});

class NotRetryable extends Error {}
/**
 * Retry of a failed request runs it again on its original message: no second message row.
 * Keyed by the failure notice, so double taps and replays return the same job.
 */
api.post('/bots/:id/checkpoints/:jobId/resume', (c) => {
  const userId = c.get('user').id;
  const bot = ownBot(userId, c.req.param('id'));
  if (!bot) return c.json({ error: 'not found' }, 404);
  try { return c.json({ jobId: resumeDurableJob(userId, bot.id, c.req.param('jobId')) }); }
  catch (error) { return c.json({ error: (error as Error).message }, 409); }
});

api.post('/bots/:id/rows/:seq/retry', (c) => {
  const userId = c.get('user').id;
  const b = ownBot(userId, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const seq = Number(c.req.param('seq'));
  if (!Number.isSafeInteger(seq) || seq < 0) return c.json({ error: 'not found' }, 404);
  try {
    const result = transactionWithEffects(() => {
      const row = getRow(b.id, seq);
      if (row?.body.type !== 'notice' || !row.body.retry || row.body.code) throw new NotRetryable('This request can no longer be retried.');
      if (row.body.retriedJobId) return { jobIds: [row.body.retriedJobId], replayed: true };
      // A run that resumed after an app update is still the same request: no second copy while it is queued or running,
      // whatever the recovery flags say. Retry is for a resumed run that ended without finishing.
      if (row.body.resumed && row.body.jobId && db.prepare(`SELECT 1 FROM agent_jobs WHERE bot_id=? AND user_id=? AND state IN ('queued','running')
        AND (id=? OR json_extract(trigger,'$.parentJobId')=?) LIMIT 1`).get(b.id, userId, row.body.jobId, row.body.jobId))
        throw new NotRetryable('This request resumed after the app update and is still running. Wait for it to finish.');
      // Checked inside the admission, after replay but before ledger refusals: older
      // notices without a job must show the connect prompt when access is missing.
      if (!hasModelAccess(userId, b.id)) throw new ModelAccessRequired();
      const retryState = chatRetryState(userId, b.id, row.body.recovery?.jobId ?? row.body.jobId);
      if (retryState?.safe === false) throw new NotRetryable(retryState.text);
      const text = row.body.retry.text, jobIds: string[] = [];
      if (b.kind === 'room') dispatchRoomMessage(b.id, text, (id, trigger) => { jobIds.push(enqueue(id, { ...trigger, retryOf: seq })); });
      else jobIds.push(enqueue(b.id, { type: 'user', text, retryOf: seq,
        ...(retryState ? { parentJobId: row.body.recovery?.jobId ?? row.body.jobId } : {}) }));
      updateRow(b.id, seq, { ...row.body, retriedJobId: jobIds[0] });
      return { jobIds, replayed: false };
    });
    emitBot(b.id);
    return c.json(result);
  } catch (error) {
    if (error instanceof NotRetryable) return c.json({ error: error.message, code: 'not_retryable' }, 409);
    if (error instanceof ModelAccessRequired) return c.json({ error: MODEL_ACCESS_NOTICE, code: NEEDS_MODEL_ACCESS }, 409);
    if (error instanceof JobCapacityError) {
      c.header('Retry-After', '5');
      return c.json({ error: error.message, code: 'chat_capacity', retryable: true }, 429);
    }
    throw error;
  }
});

api.post('/bots/:id/interrupt', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  interrupt(b.id, undefined, 'user');
  return c.json({ ok: true });
});

api.post('/bots/:id/fresh', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  interrupt(b.id, undefined, 'conversation');
  clearConversation(b.id);
  emitBot(b.id);
  return c.json({ ok: true });
});

api.post('/approvals/:id', async (c) => {
  const body = await readJson(c, approvalDecisionSchema); if (!body.ok) return body.response;
  const { decision } = body.data;
  try {
    const status = resolveApproval(c.get('user').id, c.req.param('id'), decision);
    return c.json({ ok: true, status });
  } catch { return c.json({ error: 'not found' }, 404); }
});

api.post('/bots/:id/cards/:seq/answer', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const row = getRow(b.id, Number(c.req.param('seq')));
  const body = await readJson(c); if (!body.ok) return body.response;
  const { answer } = body.data;
  if (!row || row.body.type !== 'card' || row.body.card !== 'question') return c.json({ error: 'not a question' }, 400);
  if(typeof answer!=='string'||!answer.trim())return c.json({error:'Invalid answer'},400);
  if(answer.length>MAX_MESSAGE_CHARS)return c.json({error:MESSAGE_TOO_LONG},413);
  if(row.body.answerJobId) {
    if(row.body.answer!==answer)return c.json({error:'This question already has an admitted answer.'},409);
    return c.json({ok:true,jobId:row.body.answerJobId});
  }
  if(!['pending','answered'].includes(row.body.status))return c.json({error:'This question is no longer pending.'},409);
  try {
    const jobId=db.transaction(()=>{
      const current=getRow(b.id,row.seq);
      if(!current||current.body.type!=='card'||current.body.card!=='question')throw new Error('Question changed. Reload before answering.');
      const questionBody=current.body;
      if(questionBody.answerJobId){
        if(questionBody.answer!==answer)throw new Error('This question already has an admitted answer.');
        return questionBody.answerJobId;
      }
      if(!['pending','answered'].includes(questionBody.status))throw new Error('This question is no longer pending.');
      updateRow(b.id,row.seq,{...questionBody,status:'answered',answer});
      const id=enqueue(b.id,{type:'user',text:`[Answer to "${questionBody.question}"] ${answer}`});
      appendRow(b.id,'message',{type:'message',role:'user',text:answer});
      return id;
    })();
    // Needs-you lists pending question cards; this one is no longer waiting.
    hub.emit(c.get('user').id, { type: 'tasks', botId: b.id });
    return c.json({ok:true,jobId});
  }catch(e){return c.json({error:(e as Error).message},409);}

});

// Chat fixes v2 (t208u): "I'm done" on a takeover card or in the viewer. The user's own Bot only; idempotent.
api.post('/bots/:id/takeover/done', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  let input: any = {};
  try { const text = await c.req.text(); input = text ? JSON.parse(text) : {}; } catch { return c.json({ error: 'Invalid JSON body' }, 400); }
  if (input?.seq !== undefined && !(Number.isSafeInteger(input.seq) && input.seq >= 0)) return c.json({ error: 'Invalid card.' }, 400);
  if (input?.computer !== undefined && !['mac', 'cloud'].includes(input.computer)) return c.json({ error: 'Invalid computer.' }, 400);
  const { finishTakeover } = await import('./agent/takeover.js');
  return c.json({ ok: true, ...await finishTakeover(b.id, input?.seq, input?.computer) });
});

// MCP from chat (t205u): Allow / Don't allow on the add_mcp_server card, or Try again after a failed test.
api.post('/bots/:id/cards/:seq/mcp', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  let input: any;
  try { input = await c.req.json(); } catch { return c.json({ error: 'Invalid JSON body' }, 400); }
  const decision = input?.decision;
  if (typeof input?.requestId !== 'string' || !/^[a-f0-9]{32}$/.test(input.requestId) || !['allow', 'deny', 'retry'].includes(decision)) return c.json({ error: 'Invalid request.' }, 400);
  const { decideMcpCard } = await import('./agent/mcp-chat.js');
  const result = await decideMcpCard(c.get('user').id, b.id, Number(c.req.param('seq')), input.requestId, decision);
  return result.status === 200 ? c.json({ ok: true, card: result.card }) : c.json({ error: result.error }, result.status);
});

api.post('/bots/:id/cards/:seq/dismiss', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const row = getRow(b.id, Number(c.req.param('seq')));
  if (!row || row.body.type !== 'card') return c.json({ error: 'not a card' }, 400);
  if(row.body.status!=='pending')return c.json({ok:true});
  // A draft card (R2F-006) is discarded on the client's Discard; it never sends anything.
  const body: any = { ...row.body, status: row.body.card === 'connect' ? 'skipped' : row.body.card === 'draft' ? 'discarded' : row.body.card === 'mcp' ? 'denied' : 'dismissed' };
  updateRow(b.id, row.seq, body);
  if (row.body.card === 'connect') enqueue(b.id, { type: 'system', connectionCardSeq:row.seq,text: `The user skipped connecting ${row.body.toolkitName}. Continue without it.` });
  if (row.body.card === 'vault') enqueue(b.id, { type: 'system', text: 'The user closed the secure login form without saving anything. Do not ask for the password in chat.' });
  if (row.body.card === 'mcp') enqueue(b.id, { type: 'system', text: `The user did not allow adding the MCP server "${row.body.name}". Nothing was saved. Do not retry unless they ask.` });
  return c.json({ ok: true });
});

// ---------- routines / tasks / memories ----------

api.get('/bots/:id/routines', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  // S7 (routine_strip): withRunStrips adds strip, week, nextAt, nextLabel and checkedAt; off returns the list unchanged.
  return b ? c.json({ routines: withRunStrips(c.get('user').id, listRoutines(b.id)) }) : c.json({ error: 'not found' }, 404);
});

// S7 (routine_strip): one routine's run rows merged with its skipped and missed occurrences. Off: not found, as on main.
api.get('/routines/:id/runs', (c) => {
  const userId = c.get('user').id;
  const r = db.prepare('SELECT r.id,r.bot_id FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(c.req.param('id'), userId) as { id: string; bot_id: string } | undefined;
  if (!r || !stripOn(userId)) return c.json({ error: 'not found' }, 404);
  return c.json({ runs: listRoutineRuns(userId, r.bot_id, r.id) });
});

api.patch('/routines/:id', async (c) => {
  const r = db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(c.req.param('id'), c.get('user').id) as any;
  if (!r) return c.json({ error: 'not found' }, 404);
  const body = await readJson(c, routinePatchSchema); if (!body.ok) return body.response;
  const { enabled } = body.data;
  if (enabled && !r.enabled) {
    const limit = checkRoutineCreate(r.bot_id, r.schedule, { timezone: r.timezone, excludeRoutineId: r.id });
    if (limit) return c.json({ error: limit }, 429);
  }
  try {
    if (enabled) await scheduleRoutine(toRoutine(r));
    else await unscheduleRoutine(r.id);
  } catch (e) { return c.json({ error: (e as Error).message }, 502); }
  if (!isEventSchedule(r.schedule)) db.prepare('UPDATE routines SET enabled=? WHERE id=?').run(enabled ? 1 : 0, r.id);
  const next = toRoutine(db.prepare('SELECT * FROM routines WHERE id=?').get(r.id));
  hub.emit(c.get('user').id, { type: 'routines', botId: r.bot_id });
  return c.json({ routine: next });
});

api.post('/routines/:id/run', (c) => {
  const r = db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(c.req.param('id'), c.get('user').id) as any;
  if (!r) return c.json({ error: 'not found' }, 404);
  const run = runRoutine(r.id, 'manual');
  if (!run.ok) return c.json({ error: `Not run: ${run.reason}.` }, 429);
  return c.json({ ok: true });
});

// S6 B14.1: a test run turns every outbound action into a draft. Only exists while routine_test_run is on.
api.post('/routines/:id/test-run', (c) => {
  const user = c.get('user').id;
  if (flagMode('routine_test_run', user) !== 'on') return c.json({ error: 'not found' }, 404);
  const r = db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(c.req.param('id'), user) as any;
  if (!r || isEventSchedule(r.schedule)) return c.json({ error: 'not found' }, 404);
  const run = testRunRoutine(r.id);
  if (!run.ok) return c.json({ error: `Not run: ${run.reason}.` }, 429);
  return c.json({ ok: true, runId: run.runId });
});

api.delete('/routines/:id', async (c) => {
  const r = db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(c.req.param('id'), c.get('user').id) as any;
  if (!r) return c.json({ error: 'not found' }, 404);
  try { await unscheduleRoutine(r.id); }
  catch (e) { return c.json({ error: (e as Error).message }, 502); }
  await deleteEventTrigger(r.id);
  db.prepare('DELETE FROM routines WHERE id=?').run(r.id);
  hub.emit(c.get('user').id, { type: 'routines', botId: r.bot_id });
  return c.json({ ok: true });
});

api.get('/bots/:id/tasks', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  return b ? c.json({ tasks: listTasks(b.id) }) : c.json({ error: 'not found' }, 404);
});

api.get('/tasks', (c) => {
  return c.json({ tasks: listAccountTasks(c.get('user').id) });
});

// Memory routes live in routes-knowledge.ts, which mounts before this router.

// ---------- computer ----------

// The last failed wake per account, so the viewer and Settings show the error instead of "Waking..." forever
// (MF-019). R2F-018: it survives a restart, the client only ever sees generic copy (the provider's raw
// text is logged on the server), and a successful wake clears it. Additive table; rows are never deleted.
db.exec(`CREATE TABLE IF NOT EXISTS computer_wake_errors (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  message TEXT NOT NULL, failed_at INTEGER NOT NULL, cleared_at INTEGER
)`);
export const WAKE_ERROR_MESSAGE = 'The computer could not start. Try again in a minute.';
function lastWakeError(userId: string): { message: string; failedAt: number } | undefined {
  const row = db.prepare('SELECT message, failed_at FROM computer_wake_errors WHERE user_id=? AND cleared_at IS NULL').get(userId) as { message: string; failed_at: number } | undefined;
  return row ? { message: row.message, failedAt: row.failed_at } : undefined;
}
const clearWakeError = (userId: string) => db.prepare('UPDATE computer_wake_errors SET cleared_at=? WHERE user_id=? AND cleared_at IS NULL').run(now(), userId);
export function computerView(userId: string, state: ComputerState = computers.state(userId)): ComputerState {
  const error = lastWakeError(userId);
  if (!error || state.error || state.status === 'running') return state;
  return { ...state, status: 'error', error: error.message };
}
export async function wakeComputer(userId: string): Promise<void> {
  try {
    await computers.ensure(userId);
    clearWakeError(userId);
  } catch (e) {
    // Provider text can carry internals (hosts, regions, request ids). Keep it in the server log only.
    console.warn('[computer] ensure failed', String((e as Error)?.message ?? e).slice(0, 300));
    db.prepare(`INSERT INTO computer_wake_errors(user_id,message,failed_at,cleared_at) VALUES (?,?,?,NULL)
      ON CONFLICT(user_id) DO UPDATE SET message=excluded.message, failed_at=excluded.failed_at, cleared_at=NULL`).run(userId, WAKE_ERROR_MESSAGE, now());
  }
  try { hub.emit(userId, { type: 'computer', state: computerView(userId) }); } catch { /* state unavailable */ }
}

api.get('/computer', async (c) => c.json({ computer: computerView(c.get('user').id, await computers.refresh(c.get('user').id)) }));

// Hosted cloud VMs are only woken by agents (a computer tool call or a background job): this route returns
// their current state without starting, resuming or creating anything. Other providers keep the explicit wake.
api.post('/computer/ensure', (c) => {
  const userId = c.get('user').id;
  if (computerKindFor(userId) !== 'cloudvm') void wakeComputer(userId);
  return c.json({ computer: computerView(userId) });
});

api.post('/computer/suspend', async (c) => {
  await computers.suspend(c.get('user').id);
  return c.json({ computer: computers.state(c.get('user').id) });
});

api.get('/bots/:id/screenshot', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  try {
    const explicitCloud = c.req.query('computer') === 'cloud';
    const provider = explicitCloud ? cloudComputerFor(user.id) : computers;
    if (!provider) return c.json({ error: 'Cloud computer unavailable' }, 403);
    const s = await provider.peek(user.id, b.id);
    if (!s) return c.body(null, 204);
    return c.body(Buffer.from(s.image, 'base64'), 200, { 'Content-Type': s.mime, 'Cache-Control': 'no-store' });
  } catch {
    return c.body(null, 204);
  }
});

// ---------- apps (Composio marketplace) ----------

api.get('/apps', async (c) => {
  const user = c.get('user');
  if (!env.composioEnabled) return c.json({ apps: [], connected: [], connectedApps: [], categories: [], total: 0, notConfigured: true });
  const search = (c.req.query('search') ?? '').toLowerCase();
  const category = c.req.query('category') ?? '';
  const [all, rawAccounts] = await Promise.all([catalog(), connectionsDetail(user.id, { details: true })]);
  snapshotFlowConnections(user.id, rawAccounts, all);
  const snapshot = connectionSummary(rawAccounts);
  const accounts = snapshot.connections;
  const connected = new Set(snapshot.connected);
  const withAccounts = (t: Omit<Toolkit, 'connected'>): Toolkit => ({ ...t, connected: connected.has(t.slug), accounts: accounts.filter(a => a.toolkit === t.slug) });
  let items: Toolkit[] = all.map(withAccounts);
  if (search) items = items.filter((t) => t.name.toLowerCase().includes(search) || t.slug.includes(search) || t.description?.toLowerCase().includes(search));
  if (category) items = items.filter((t) => matchesAppCategory(t, category));
  items.sort(compareAppPriority);
  const categories = [...new Set(all.flatMap((t) => t.categories))].sort();
  const connectedApps = all.filter((t) => connected.has(t.slug)).map(withAccounts);
  const pageNumber = (value: string | undefined, fallback: number) => value !== undefined && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : fallback;
  const offset = pageNumber(c.req.query('offset'), 0);
  const limit = Math.max(1, Math.min(200, pageNumber(c.req.query('limit'), 60)));
  const apps = items.slice(offset, offset + limit);
  const nextOffset = offset + apps.length < items.length ? offset + apps.length : null;
  return c.json({ apps, connected: [...connected], connectedApps, categories, total: items.length, nextOffset });
});

api.get('/apps/connections', async c => {
  const userId = c.get('user').id;
  const pending = pendingConnectionCards(userId);
  const connections = await connectionsDetail(userId, { details: true });
  snapshotFlowConnections(userId, connections);
  reconcileConnectionCards(userId, pending, connections);
  // Apps that need no sign-in have no account; list the enabled ones so every connect card for them reads Connected.
  // A tenant cannot run them without an account (see activeAppAccount), so it lists none.
  const noAuthConnected = isTenant ? [] : [...enabledNoAuthToolkits(userId)].sort();
  return c.json({ ...connectionSummary(connections), ...(noAuthConnected.length ? { noAuthConnected } : {}) });
});
api.delete('/apps/connections/:id/expired', async c => {
  try {
    const result = await removeExpiredConnection(c.get('user').id, c.req.param('id'));
    hub.emit(c.get('user').id, { type: 'connections' });
    return c.json({ ok: true, ...result });
  } catch (e) {
    if (e instanceof ExpiredConnectionRemovalError) return c.json({ error: e.message, code: e.code }, e.status);
    return c.json({ error: 'Could not verify or remove this expired connection. Try again later.' }, 503);
  }
});
api.post('/apps/connections/:id/default', async c => {
  await manageConnection(c.get('user').id, c.req.param('id'), 'default');
  hub.emit(c.get('user').id, { type: 'connections' });
  return c.json({ ok: true });
});
api.delete('/apps/connections/:id', async c => {
  await manageConnection(c.get('user').id, c.req.param('id'), 'disconnect');
  hub.emit(c.get('user').id, { type: 'connections' });
  return c.json({ ok: true });
});

api.post('/apps/:slug/connect', async (c) => {
  const user = c.get('user');
  const slug = c.req.param('slug');
  const { botId, seq } = await c.req.json<{ botId?: string; seq?: number }>().catch(() => ({} as any));
  const cb = new URL(`${env.serverUrl}/api/apps/callback`);
  cb.searchParams.set('slug', slug);
  if (botId) cb.searchParams.set('bot', botId);
  if (seq) cb.searchParams.set('seq', String(seq));
  // Native apps authorize in the system browser, which has a separate cookie jar.
  // Bind the callback to this account and exact operation for fifteen minutes.
  if (c.req.header('user-agent')?.includes('SwarmNative/')) {
    const expires = String(now() + 15 * 60_000);
    cb.searchParams.set('native', '1');
    cb.searchParams.set('u', user.id);
    cb.searchParams.set('expires', expires);
    cb.searchParams.set('sig', signUser(user.id, `native-apps:${slug}:${cb.searchParams.get('bot') ?? ''}:${cb.searchParams.get('seq') ?? ''}:${expires}`));
  }
  try { return c.json(await startCardConnect(user.id, slug, cb, botId, seq)); }
  catch (e) {
    if (e instanceof ConnectionCardChanged) return c.json({ error: e.message }, 409);
    // Provider errors carry raw payloads; return only a status class and a plain message.
    const status = connectFailureStatus(e);
    console.warn('[apps-connect]', { toolkit: /^[a-z0-9_]{1,100}$/.test(slug) ? slug : 'invalid', status });
    const name = /^[a-z0-9_]{1,100}$/.test(slug) ? await toolkitInfo(slug).then(t => t?.name).catch(() => undefined) : undefined;
    return c.json({ error: `Could not start connecting ${name || 'this app'}. Try again.` }, status);
  }
});

api.get('/apps/callback', async (c) => {
  // Opened in the app (session cookie), or from a link sent by text (signed user id; the phone has no session).
  const native = c.req.query('native') === '1';
  const expires = c.req.query('expires') ?? '';
  const nativeScope = `native-apps:${c.req.query('slug') ?? ''}:${c.req.query('bot') ?? ''}:${c.req.query('seq') ?? ''}:${expires}`;
  const textChannel = c.req.query('textChannel');
  const textScope = isChannel(textChannel) ? textCallbackScope({ slug: c.req.query('slug') ?? '', bot: c.req.query('bot'), seq: c.req.query('seq'), channel: textChannel, expires }) : null;
  const scope = native ? nativeScope : textScope;
  const signed = scope && c.req.query('u') && Number(expires) > now() && Number(expires) <= now() + 15 * 60_000 && verifyUserSig(c.req.query('u')!, scope, c.req.query('sig') ?? '') ? c.req.query('u')! : '';
  const userId = (native || textChannel ? signed : userFromCookieHeader(c.req.header('cookie'))?.id) || '';
  const slug = c.req.query('slug') ?? '';
  const botId = c.req.query('bot');
  const seq = Number(c.req.query('seq') ?? 0);
  let ok = false;
  const userExists = db.prepare('SELECT 1 FROM users WHERE id=?').get(userId);
  if (userExists && c.req.query('status') !== 'failed') {
    invalidateComposioSession(userId);
    const connected = await connectedToolkits(userId).catch(() => new Set<string>());
    if (connected.has(slug)) {
      ok = !botId && !seq;
      if (ok) await connectionsDetail(userId, { details: true }).then(accounts => snapshotFlowConnections(userId, accounts)).catch(() => {});
      hub.emit(userId, { type: 'connections' });
      if (botId && ownBot(userId, botId)) {
        const bot = ownBot(userId, botId);
        if (seq && bot && bot.generation === Number(c.req.query('generation'))) {
          const row = getRow(botId, seq);
          if (row?.body.type === 'card' && row.body.card === 'connect' && row.body.toolkit === slug &&
              row.body.connectionAttempt && row.body.connectionAttempt === c.req.query('attempt') &&
              ['pending', 'connected'].includes(row.body.status)) {
            const connectedAccountId = row.body.connectedAccountId;
            const accounts = await connectionsDetail(userId, { details: true }).then(accounts => { snapshotFlowConnections(userId, accounts); return accounts; }).catch(() => []);
            // The user's other ACTIVE account must not confirm this sign-in attempt.
            const verified = accounts.find(a => a.id === connectedAccountId && a.toolkit === slug && a.status === 'ACTIVE' && !a.isDisabled);
            const currentBot = ownBot(userId, botId);
            const current = currentBot?.generation === row.generation ? getRow(botId, seq) : null;
            if (verified && current && JSON.stringify(current.body) === JSON.stringify(row.body)) {
              ok = true;
              if (!row.body.answerJobId) {
                if (isChannel(textChannel)) {
                  const last = lastUserChannel(botId);
                  void deliver(userId, { text: `Connected ${row.body.toolkitName}. Your Bot will continue the task.` }, { kind: 'system', channel: isChannel(last) ? last : textChannel });
                }
                updateRow(botId, seq, { ...row.body, status: 'connected', accountDetails: verified.accountLabel ? { accountLabel: verified.accountLabel, connectedAt: verified.connectedAt ?? null, displayStatus: verified.displayStatus! } : undefined });
                const answerJobId = enqueue(botId, { type: 'system', connectionCardSeq: seq, text: `The user connected ${row.body.toolkitName}. Continue with what you were doing.` });
                const resolved = getRow(botId, seq);
                if (resolved?.body.type === 'card' && resolved.body.card === 'connect') updateRow(botId, seq, { ...resolved.body, answerJobId });
              }
            }
          }
        }
      }
    }
  }
  if (textChannel) {
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    return c.html(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>${ok ? 'Connected' : 'Connection not confirmed'}</title><h1>${ok ? 'App connected' : 'Connection not confirmed'}</h1><p>Return to your Swarm text thread.</p>`);
  }
  const message = JSON.stringify({ type: 'swarm-connected', slug, ok }).replace(/</g, '\\u003c');
  if (native) {
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    return c.html(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Swarm</title><body style="font-family:system-ui;padding:40px;text-align:center"><h1>${ok ? 'App connected' : 'Connection not confirmed'}</h1><p>${ok ? 'Return to Swarm to continue.' : 'Return to Swarm and try connecting again.'}</p>${connectReturnLinks(env.appUrl, signed && botId && ownBot(userId, botId) ? botId : undefined)}</body>`);
  }
  return c.html(`<!doctype html><meta charset="utf-8"><title>${ok ? 'Connected' : 'Connection not confirmed'}</title><body style="font-family:system-ui;padding:40px;text-align:center">${ok ? 'Connected. You can close this window.' : 'Connection could not be confirmed. Return to the app and try again.'}<script>try{window.opener&&window.opener.postMessage(${message},${JSON.stringify(new URL(env.appUrl).origin)})}catch(e){};${ok ? 'setTimeout(()=>window.close(),800)' : ''}</script></body>`);
});

api.delete('/apps/:slug', async (c) => {
  await disconnect(c.get('user').id, c.req.param('slug'));
  hub.emit(c.get('user').id, { type: 'connections' });
  return c.json({ ok: true });
});

api.get('/policies', (c) => c.json({ policies: db.prepare('SELECT tool, mode FROM policies WHERE user_id=?').all(c.get('user').id) }));
api.delete('/policies/:tool', (c) => {
  db.prepare('DELETE FROM policies WHERE user_id=? AND tool=?').run(c.get('user').id, c.req.param('tool'));
  return c.json({ ok: true });
});

api.route('/voice', voiceApi);
api.route('/', (await import('./push/routes.js')).pushApi); // S28: remote push device registration (flag remote_push)
