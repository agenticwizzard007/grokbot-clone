/**
 * PAR-56: whether the iPhone and Mac apps show their native "Connect a plan to start" prompt.
 *
 * The apps read GET /api/native/connect-prompt with the page's own Swarm session. The answer
 * uses the same access checks as the web connect prompt: the account default and each Bot
 * choice. A connected account that no plan selection uses does not dismiss this prompt.
 *
 * Behind the native_connect_prompt flag (lib/flags.ts):
 *   off  answers { show: false } without reading access: the apps stay exactly as before.
 *   log  records what it would have decided (a gate observation) and still answers show: false.
 *   on   answers show: true while the account has no connected plan and no key.
 * Read only: nothing here changes plans, keys, sign-in or sessions.
 */
import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';
import { flagMode, observe, type FlagMode } from './lib/flags.js';
import { db } from './db.js';
import { routeBot } from './lib/user-routes.js';
import { hasModelAccess } from './lib/llm.js';

export const CONNECT_PROMPT_PATH = '/native/connect-prompt';
/** While the prompt is visible the apps check again this often (and on every return to the foreground). */
export const CONNECT_PROMPT_RECHECK_SECONDS = 30;

export type ModelAccess = 'ready' | 'none';
export type ConnectPromptDecision = { show: boolean; access: ModelAccess | null; record: boolean };

/** The visibility rule, without the request: off never reads access, log never shows. */
export function connectPromptDecision(mode: FlagMode, hasAccess: () => boolean): ConnectPromptDecision {
  if (mode === 'off') return { show: false, access: null, record: false };
  const access: ModelAccess = hasAccess() ? 'ready' : 'none';
  return { show: mode === 'on' && access === 'none', access, record: mode === 'log' };
}

const PLATFORMS = new Set(['ios', 'mac']);

export const connectPromptApi = new Hono<AuthVars>();
// Scoped to this path, so mounting at /api adds no middleware to any other route.
connectPromptApi.use(CONNECT_PROMPT_PATH, requireUser);
connectPromptApi.get(CONNECT_PROMPT_PATH, (c) => {
  const userId = c.get('user').id;
  const mode = flagMode('native_connect_prompt', userId);
  const reference = c.req.query('bot');
  const bots = reference && mode !== 'off' ? db.prepare('SELECT id,name FROM bots WHERE user_id=?').all(userId) as { id: string; name: string }[] : [];
  const selected = reference ? routeBot(reference, bots) : undefined;
  if (reference && mode !== 'off' && !selected) return c.json({ error: 'Bot not found.' }, 404);
  const decision = connectPromptDecision(mode, () => hasModelAccess(userId, selected?.id ?? null));
  const platform = PLATFORMS.has(c.req.query('platform') ?? '') ? c.req.query('platform')! : 'unknown';
  if (decision.record) {
    observe({ flag: 'native_connect_prompt', kind: 'visibility', decision: decision.access === 'none' ? 'would_show' : 'hide', userId, detail: { platform } });
  }
  c.header('Cache-Control', 'no-store');
  return c.json({
    show: decision.show,
    mode,
    ...(decision.access ? { access: decision.access } : {}),
    recheckSeconds: CONNECT_PROMPT_RECHECK_SECONDS,
  });
});
