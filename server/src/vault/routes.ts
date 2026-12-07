import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { AuthVars } from '../lib/auth.js';
import { requireRecentAuth } from '../lib/auth.js';
import { canManageServer } from '../settings.js';
import { clientIp } from '../security/client-ip.js';
import { getBotRow, getRow, updateRow } from '../store.js';
import type { CardBody } from '../types.js';
import { VaultIntegrityError, VaultUnavailable, vaultConfigured } from './crypto.js';
import { createItem, deleteItem, getItem, listAudit, listItems, revealItem, updateItem, VaultInputError, ITEM_ID, type VaultItemView } from './store.js';
import { vaultRateLimit, type VaultAction } from './rate-limit.js';
import { installConsoleRedaction } from './redact.js';
import { originMatches, displayOrigin } from './origin.js';

installConsoleRedaction();

/** Re-authentication window for reveal: the existing "recent sign-in" check (lib/auth.ts, 10 minutes). */
export const VAULT_REAUTH_MINUTES = 10;
export const VAULT_BODY_LIMIT = 32 * 1024;

const approval = z.enum(['always', 'session', 'never']);
const str = (max: number) => z.string().max(max);
const secrets = z.object({
  username: str(320).optional(), password: str(1024).optional(), totp: str(512).optional(),
  name: str(120).optional(), number: str(23).optional(), expiry: str(7).optional(), cvc: str(4).optional(), note: str(10_000).optional(),
}).strict();
const request = z.object({ botId: z.string().min(1).max(64), seq: z.number().int().nonnegative(), requestId: z.string().regex(/^[a-f0-9]{32}$/) }).strict();
const createSchema = z.object({
  type: z.enum(['login', 'card', 'note']),
  label: str(120),
  site: str(300).nullable().optional(),
  approval: approval.optional(),
  secrets,
  request: request.optional(),
}).strict();
const patchSchema = z.object({ label: str(120).optional(), site: str(300).nullable().optional(), approval: approval.optional(), secrets: secrets.optional() }).strict();
const dismissSchema = request;

type Ctx = Context<AuthVars>;

/** Generic messages only: a validation or crypto error must never echo submitted values. */
function failure(c: Ctx, error: unknown) {
  if (error instanceof VaultUnavailable) return c.json({ error: error.message, code: 'vault_unavailable' }, 503);
  if (error instanceof VaultInputError) return c.json({ error: error.message }, 400);
  if (error instanceof VaultIntegrityError) { console.error('[vault] integrity check failed'); return c.json({ error: 'This item could not be decrypted.' }, 500); }
  console.error('[vault] request failed', error instanceof Error ? error.name : 'error');
  return c.json({ error: 'Vault request failed.' }, 500);
}

function limited(c: Ctx, action: VaultAction) {
  const wait = vaultRateLimit(action, c.get('user').id, clientIp(c));
  if (!wait) return null;
  c.header('Retry-After', String(wait));
  return c.json({ error: `Too many vault requests. Try again in ${wait} seconds.`, code: 'rate_limited' }, 429);
}

async function body<T>(c: Ctx, schema: z.ZodType<T>): Promise<{ ok: true; data: T } | { ok: false; response: Response }> {
  let raw: unknown;
  try { raw = await c.req.json(); } catch { return { ok: false, response: c.json({ error: 'Invalid JSON body' }, 400) }; }
  const parsed = schema.safeParse(raw);
  // Report the field, never the value.
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, response: c.json({ error: `Invalid ${issue?.path.map(String).join('.') || 'request'}.` }, 400) };
  }
  return { ok: true, data: parsed.data };
}

const notFound = (c: Ctx) => c.json({ error: 'Not found.' }, 404);

/** A pending secure-form card in one of the user's own conversations. */
function pendingCard(userId: string, ref: z.infer<typeof request>) {
  const bot = getBotRow(ref.botId);
  if (!bot || bot.user_id !== userId) return null;
  const row = getRow(ref.botId, ref.seq);
  const card = row?.body as CardBody | undefined;
  if (!row || row.kind !== 'card' || card?.type !== 'card' || card.card !== 'vault' || card.requestId !== ref.requestId || card.status !== 'pending') return null;
  return { row, card: card as Extract<CardBody, { card: 'vault' }> };
}

async function continueAgent(botId: string, text: string) {
  const { enqueue } = await import('../agent/loop.js');
  enqueue(botId, { type: 'system', text });
}

export const vaultApi = new Hono<AuthVars>();

vaultApi.use('*', async (c, next) => {
  if (!c.get('user')) return c.json({ error: 'unauthenticated' }, 401);
  c.header('Cache-Control', 'no-store, max-age=0');
  await next();
  c.header('Cache-Control', 'no-store, max-age=0');
  c.header('Pragma', 'no-cache');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
});
/**
 * The vault's route table. Anything under /api/vault that is not listed answers JSON 404, and a listed path with
 * another method answers JSON 405 with Allow, so no vault URL ever falls through to the web app's HTML. Keep this in
 * step with the handlers below (tests/vault.test.mts checks both).
 */
export const VAULT_ROUTES: { pattern: RegExp; methods: string[] }[] = [
  { pattern: /^\/status$/, methods: ['GET'] },
  { pattern: /^\/items$/, methods: ['GET', 'POST'] },
  { pattern: /^\/items\/[^/]+$/, methods: ['GET', 'PATCH', 'DELETE'] },
  { pattern: /^\/items\/[^/]+\/reveal$/, methods: ['POST'] },
  { pattern: /^\/audit$/, methods: ['GET'] },
  { pattern: /^\/requests\/dismiss$/, methods: ['POST'] },
];
/** The path below the vault mount, e.g. "/items/abc" for "/api/vault/items/abc". */
const vaultPath = (path: string) => { const at = path.indexOf('/vault'); const rest = at < 0 ? path : path.slice(at + 6); return rest || '/'; };
vaultApi.use('*', async (c, next) => {
  const route = VAULT_ROUTES.find(entry => entry.pattern.test(vaultPath(c.req.path)));
  if (!route) return c.json({ error: 'Not found.' }, 404);
  const method = c.req.method === 'HEAD' ? 'GET' : c.req.method;
  if (!route.methods.includes(method)) {
    c.header('Allow', route.methods.join(', '));
    return c.json({ error: 'Method not allowed.' }, 405);
  }
  await next();
});
vaultApi.use('*', bodyLimit({ maxSize: VAULT_BODY_LIMIT, onError: c => c.json({ error: 'Request body is too large.' }, 413) }));
// Status is readable without a key so Settings can explain the 503 state; everything else needs a key.
vaultApi.get('/status', c => c.json({ configured: vaultConfigured(), reauthMinutes: VAULT_REAUTH_MINUTES, canConfigure: canManageServer(c.get('user')) }));
vaultApi.use('*', async (c, next) => {
  if (!vaultConfigured()) return c.json({ error: 'Vault is not configured', code: 'vault_unavailable' }, 503);
  await next();
});

vaultApi.get('/items', c => {
  const stop = limited(c, 'list'); if (stop) return stop;
  try { return c.json({ items: listItems(c.get('user').id) }); } catch (error) { return failure(c, error); }
});

vaultApi.post('/items', async c => {
  const stop = limited(c, 'create'); if (stop) return stop;
  const parsed = await body(c, createSchema); if (!parsed.ok) return parsed.response;
  const userId = c.get('user').id;
  const { request: ref, ...input } = parsed.data;
  const pending = ref ? pendingCard(userId, ref) : null;
  if (ref && !pending) return c.json({ error: 'This request is no longer open.' }, 409);
  let item: VaultItemView;
  try { item = createItem(userId, input); } catch (error) { return failure(c, error); }
  if (pending && ref) {
    updateRow(ref.botId, ref.seq, { ...pending.card, status: 'saved', itemId: item.id, label: item.label });
    const refs = [item.usernameHint ? `vault_${item.id}_username` : null, item.hasPassword ? `vault_${item.id}_password` : null, item.hasTotp ? `vault_${item.id}_totp` : null].filter(Boolean).join(', ');
    const mismatch = item.site && !originMatches(pending.card.site, item.site) ? ` Note: it was saved for ${displayOrigin(item.site)}, not ${displayOrigin(pending.card.site)}.` : '';
    await continueAgent(ref.botId, `The user saved the login "${item.label}" to the vault through the secure form. Fill it by reference only: ${refs}.${mismatch} Continue the task.`);
  }
  return c.json({ item }, 201);
});

vaultApi.get('/items/:id', c => {
  const stop = limited(c, 'list'); if (stop) return stop;
  const item = getItem(c.get('user').id, c.req.param('id'));
  return item ? c.json({ item }) : notFound(c);
});

vaultApi.patch('/items/:id', async c => {
  const stop = limited(c, 'write'); if (stop) return stop;
  const id = c.req.param('id');
  if (!ITEM_ID.test(id)) return notFound(c);
  const parsed = await body(c, patchSchema); if (!parsed.ok) return parsed.response;
  try {
    const item = updateItem(c.get('user').id, id, parsed.data);
    return item ? c.json({ item }) : notFound(c);
  } catch (error) { return failure(c, error); }
});

vaultApi.delete('/items/:id', c => {
  const stop = limited(c, 'write'); if (stop) return stop;
  const id = c.req.param('id');
  try { return deleteItem(c.get('user').id, id) ? c.json({ ok: true }) : notFound(c); } catch (error) { return failure(c, error); }
});

/** The only route that returns secrets: POST, no-store, recent sign-in required. */
vaultApi.post('/items/:id/reveal', async (c, next) => {
  const stop = limited(c, 'reveal'); if (stop) return stop;
  // Ownership first so another user's id is a 404 whether or not the caller signed in recently.
  if (!getItem(c.get('user').id, c.req.param('id'))) return notFound(c);
  return requireRecentAuth(c, next);
}, c => {
  try {
    const secrets = revealItem(c.get('user').id, c.req.param('id'));
    return secrets ? c.json({ secrets }) : notFound(c);
  } catch (error) { return failure(c, error); }
});

vaultApi.get('/audit', c => {
  const stop = limited(c, 'audit'); if (stop) return stop;
  return c.json({ entries: listAudit(c.get('user').id, 100) });
});

/** Close a secure-form card without saving. */
vaultApi.post('/requests/dismiss', async c => {
  const parsed = await body(c, dismissSchema); if (!parsed.ok) return parsed.response;
  const pending = pendingCard(c.get('user').id, parsed.data);
  if (!pending) return c.json({ error: 'This request is no longer open.' }, 409);
  updateRow(parsed.data.botId, parsed.data.seq, { ...pending.card, status: 'dismissed' });
  await continueAgent(parsed.data.botId, `The user dismissed the secure login form for ${displayOrigin(pending.card.site)} without saving anything. Do not ask for the password in chat.`);
  return c.json({ ok: true });
});

export { ITEM_ID };
