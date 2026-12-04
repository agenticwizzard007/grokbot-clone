import { randomBytes } from 'node:crypto';
import type { Context } from 'hono';
import { readTextHintCookie, textHintHash, TEXT_HINT_SECONDS, writeTextHintCookie } from '../auth/text-hint-cookie.js';
import { db, now } from '../db.js';
import { deploymentRole } from '../deployment.js';
import { env } from '../env.js';
import { legacyAccountHeld, legacyWritableRows } from '../platform/legacy-database-fence.js';

db.exec(`CREATE TABLE IF NOT EXISTS messaging_text_hints (
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL
)`);

async function textHintOwner(c: Context) {
  if (deploymentRole !== 'standalone') return;
  const hash = await readTextHintCookie(c, env.sessionSecret);
  if (!hash) return;
  const row = db.prepare(`SELECT h.user_id FROM messaging_text_hints h JOIN users u ON u.id=h.user_id
    WHERE h.token_hash=? AND h.expires_at>? AND u.phone IS NOT NULL`).get(hash, now()) as { user_id: string } | undefined;
  return row && !legacyAccountHeld(db, row.user_id) ? row.user_id : undefined;
}

/** The hint only selects a sign-in screen. It cannot sign in or link a phone. */
export async function hasTextHint(c: Context) {
  return !!await textHintOwner(c);
}

/** Call after the request proves the phone or presents a valid signed link from its text thread. */
export async function rememberTextIdentity(c: Context, userId: string) {
  if (deploymentRole !== 'standalone' || await textHintOwner(c) === userId) return;
  const id = randomBytes(32).toString('base64url');
  const saved = db.transaction(() => {
    if (!db.prepare('SELECT 1 FROM users WHERE id=? AND phone IS NOT NULL').get(userId) || legacyAccountHeld(db, userId)) return false;
    db.prepare(`DELETE FROM messaging_text_hints WHERE expires_at<=? AND ${legacyWritableRows(db, 'messaging_text_hints')}`).run(now());
    db.prepare('INSERT INTO messaging_text_hints VALUES (?,?,?)').run(textHintHash(id), userId, now() + TEXT_HINT_SECONDS * 1000);
    return true;
  }).immediate();
  if (saved) await writeTextHintCookie(c, env.sessionSecret, new URL(env.serverUrl).protocol === 'https:', id);
}
