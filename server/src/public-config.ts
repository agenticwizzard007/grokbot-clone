import fs from 'node:fs';
import type { Context } from 'hono';

/** Only owner-approved public URLs belong here. Unset or unsafe values expose nothing. */
export function publicConfig(value = process.env.PRIVACY_POLICY_URL): { privacyPolicyUrl?: string } {
  if (!value?.trim()) return {};
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return {};
    return { privacyPolicyUrl: url.href };
  } catch { return {}; }
}

/** Public deployment metadata is also available before sign-in on platform deployments. */
export function publicVersion(c: Context) {
  c.header('Cache-Control', 'no-store');
  const manifest = new URL('./release-manifest.json', import.meta.url);
  if (!fs.existsSync(manifest)) return c.json({ revision: null, ...publicConfig() }, 503);
  const { revision, builtAt, frontendSha256, serverSha256 } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  return c.json({ revision, builtAt, frontendSha256, serverSha256, ...publicConfig() });
}
