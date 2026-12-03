import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { PoolClient } from 'pg';
import type { GoogleIdentity } from '../auth/google-provider.js';
import { platformSecrets } from './crypto.js';
import { hashToken, opaqueToken, type Directory } from './directory.js';

const COOKIE = 'swarm_platform_google_phone';
type Choice = { identity: GoogleIdentity; invite?: string };

export function googlePhoneChoiceId(c: Context) {
  const raw = getCookie(c, COOKIE);
  return raw && /^[\w-]{43}$/.test(raw) ? hashToken(raw) : undefined;
}

export async function offerPlatformGooglePhone(c: Context, directory: Directory, choice: Choice) {
  const subject = choice.identity.subject;
  const eligible = await directory.pool.query(`SELECT 1 WHERE
    EXISTS (SELECT 1 FROM identities WHERE provider='phone') AND NOT EXISTS (
      SELECT 1 FROM identities WHERE provider='google' AND subject=$1
      UNION ALL SELECT 1 FROM legacy_identity_claims WHERE provider='google' AND subject=$1
    )`, [subject]);
  if (!eligible.rowCount) return false;
  const raw = opaqueToken(), id = hashToken(raw);
  await directory.pool.query(`INSERT INTO auth_attempts(hash,provider,browser_hash,payload,expires_at)
    VALUES ($1,'google-phone',$1,$2,now()+interval '10 minutes')`, [id, { encrypted: platformSecrets().seal(`google-phone:${id}`, choice) }]);
  setCookie(c, COOKIE, raw, { secure: true, httpOnly: true, sameSite: 'Lax', path: '/api/auth', maxAge: 600 });
  return true;
}

export async function takePlatformGooglePhone(client: PoolClient, id: string) {
  const { rows } = await client.query("DELETE FROM auth_attempts WHERE hash=$1 AND provider='google-phone' AND expires_at>now() RETURNING payload", [id]);
  return rows[0] ? platformSecrets().open<Choice>(`google-phone:${id}`, rows[0].payload.encrypted) : undefined;
}

export async function bindPlatformGoogleToPhone(client: PoolClient, tenant: string, identity: GoogleIdentity) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`google:${identity.subject}`]);
  if (!(await client.query("SELECT 1 FROM tenants WHERE id=$1 AND state NOT IN ('deleting','deleted') FOR UPDATE", [tenant])).rowCount) return false;
  if ((await client.query(`SELECT 1 FROM legacy_identity_claims WHERE provider='google' AND (subject=$1 OR tenant_id=$2)`,
    [identity.subject, tenant])).rowCount) return false;
  const existing = (await client.query("SELECT subject,tenant_id FROM identities WHERE provider='google' AND (subject=$1 OR tenant_id=$2)", [identity.subject, tenant])).rows;
  if (existing.length) return existing.length === 1 && existing[0].subject === identity.subject && existing[0].tenant_id === tenant;
  await client.query("INSERT INTO identities(provider,subject,tenant_id) VALUES ('google',$1,$2)", [identity.subject, tenant]);
  await client.query('UPDATE tenants SET verified_email=COALESCE(verified_email,$2) WHERE id=$1', [tenant, identity.email]);
  return true;
}

export const clearPlatformGooglePhone = (c: Context) => deleteCookie(c, COOKIE, { path: '/api/auth' });
