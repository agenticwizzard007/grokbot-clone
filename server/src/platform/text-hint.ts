import type { Context } from 'hono';
import { readTextHintCookie, textHintHash, TEXT_HINT_SECONDS, writeTextHintCookie } from '../auth/text-hint-cookie.js';
import { opaqueToken, type Directory } from './directory.js';

async function textHintOwner(c: Context, directory: Directory) {
  const hash = await readTextHintCookie(c, process.env.SESSION_SECRET!);
  if (!hash) return;
  const result = await directory.pool.query(`SELECT k.tenant_id FROM messaging_tokens k JOIN tenants t ON t.id=k.tenant_id
    WHERE k.hash=$1 AND k.purpose='text_hint' AND k.expires_at>now() AND t.state NOT IN ('deleting','deleted','failed')
    AND EXISTS (SELECT 1 FROM identities i WHERE i.tenant_id=k.tenant_id AND i.provider='phone')`, [hash]);
  return result.rows[0]?.tenant_id as string | undefined;
}

export async function hasPlatformTextHint(c: Context, directory: Directory) {
  return !!await textHintOwner(c, directory);
}

export async function rememberPlatformTextIdentity(c: Context, directory: Directory, tenant: string) {
  if (await textHintOwner(c, directory) === tenant) return;
  const id = opaqueToken();
  const saved = await directory.transaction(async client => {
    await client.query("DELETE FROM messaging_tokens WHERE purpose='text_hint' AND expires_at<=now()");
    return client.query(`INSERT INTO messaging_tokens(hash,tenant_id,purpose,expires_at)
      SELECT $1,t.id,'text_hint',now()+($3::int * interval '1 second') FROM tenants t
      WHERE t.id=$2 AND t.state NOT IN ('deleting','deleted','failed')
        AND EXISTS (SELECT 1 FROM identities i WHERE i.tenant_id=t.id AND i.provider='phone')`, [textHintHash(id), tenant, TEXT_HINT_SECONDS]);
  });
  if (saved.rowCount) await writeTextHintCookie(c, process.env.SESSION_SECRET!, true, id);
}
