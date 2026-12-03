import { createHash } from 'node:crypto';
import type { Context } from 'hono';
import { getSignedCookie, setSignedCookie } from 'hono/cookie';

const COOKIE = 'swarm_text_hint';
export const TEXT_HINT_SECONDS = 90 * 24 * 60 * 60;
export const textHintHash = (id: string) => createHash('sha256').update(id).digest('hex');

export async function readTextHintCookie(c: Context, secret: string) {
  const id = await getSignedCookie(c, secret, COOKIE);
  return typeof id === 'string' && /^[A-Za-z0-9_-]{43}$/.test(id) ? textHintHash(id) : undefined;
}

export async function writeTextHintCookie(c: Context, secret: string, secure: boolean, id: string) {
  c.header('Cache-Control', 'no-store');
  await setSignedCookie(c, COOKIE, id, secret, { httpOnly: true, sameSite: 'Lax', path: '/api', maxAge: TEXT_HINT_SECONDS, secure });
}
