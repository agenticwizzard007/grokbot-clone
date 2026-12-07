import crypto from 'node:crypto';
import { db, now } from './db.js';
import { env, envSource, setEnvOverride } from './env.js';
import { composioHeaders } from './composio-auth.js';
import { mintVoiceSecret } from './lib/voice-provider.js';
import { isTenant } from './deployment.js';
import { initUiPreferences } from './ui/db.js';
import { uiMetric } from './ui/metrics.js';
import { uiEnabled } from './ui/flags.js';
import { needsYouNotificationsEnabled, notificationSettingsAvailable, saveNeedsYouNotifications } from './notification-preferences.js';

/**
 * Provider keys set from the app (Settings → API keys). Stored in SQLite encrypted with a key
 * derived from SESSION_SECRET, loaded into env overrides at startup, and applied live on save.
 */

export const SETTINGS = {
  voice: { env: 'XAI_API_KEY', secret: true },
  direct: { env: 'DIRECT_API_KEY', secret: true },
  composio: { env: 'COMPOSIO_API_KEY', secret: true },
  model: { env: 'DIRECT_MODEL', secret: false },
  openrouter: { env: 'OPENROUTER_API_KEY', secret: true },
  openrouter_model: { env: 'OPENROUTER_MODEL', secret: false },
  provider: { env: 'LLM_PROVIDER', secret: false },
  inkbox_admin_key: { env: 'INKBOX_ADMIN_API_KEY', secret: true },
  inkbox_handle: { env: 'INKBOX_HANDLE', secret: false },
  inkbox_identity_id: { env: 'INKBOX_IDENTITY_ID', secret: false },
  inkbox_identity_key: { env: 'INKBOX_API_KEY', secret: true },
  inkbox_signing_key: { env: 'INKBOX_SIGNING_KEY', secret: true },
  inkbox_phone_number_id: { env: 'INKBOX_PHONE_NUMBER_ID', secret: false },
  inkbox_subscription_id: { env: 'INKBOX_SUBSCRIPTION_ID', secret: false },
  messaging_signup_mode: { env: 'MESSAGING_SIGNUP_MODE', secret: false },
  messaging_signups_per_day: { env: 'MESSAGING_SIGNUPS_PER_DAY', secret: false },
  messaging_daily_messages: { env: 'MESSAGING_DAILY_MESSAGES', secret: false },
  messaging_member_invites: { env: 'MESSAGING_MEMBER_INVITES', secret: false },
} as const;
export type SettingName = keyof typeof SETTINGS;

const cryptoKey = crypto.createHash('sha256').update(`swarm-settings:${env.sessionSecret}`).digest();
/** Secrets saved before the Swarm rename; read with it, and re-saved under the current key when written again. */
const legacyCryptoKey = crypto.createHash('sha256').update(`grokbot-settings:${env.sessionSecret}`).digest();

export function sealSecret(plain: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', cryptoKey, iv);
  const body = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return `v1:${Buffer.concat([iv, c.getAuthTag(), body]).toString('base64')}`;
}

function unsealWith(key: Buffer, raw: Buffer): string | null {
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export function unsealSecret(stored: string): string | null {
  if (!stored.startsWith('v1:')) return null;
  const raw = Buffer.from(stored.slice(3), 'base64');
  return unsealWith(cryptoKey, raw) ?? unsealWith(legacyCryptoKey, raw);
}

/** Apply saved settings at startup. */
export function loadSettings() {
  if (isTenant) return;
  for (const row of db.prepare('SELECT key, value FROM server_settings').all() as { key: string; value: string }[]) {
    const def = (SETTINGS as Record<string, { env: string; secret: boolean }>)[row.key];
    if (!def) continue;
    const v = def.secret ? unsealSecret(row.value) : row.value;
    if (v === null) { console.warn(`[settings] could not decrypt ${row.key} (SESSION_SECRET changed?); re-enter it in Settings → API keys`); continue; }
    // Secrets saved before the Swarm rename: re-save them under the current key.
    if (def.secret && unsealWith(cryptoKey, Buffer.from(row.value.slice(3), 'base64')) === null) {
      db.prepare('UPDATE server_settings SET value=? WHERE key=?').run(sealSecret(v), row.key);
    }
    setEnvOverride(def.env, v);
  }
}

export function saveSetting(name: SettingName, value: string, userId: string | null) {
  if (isTenant) throw new Error('Shared platform settings are unavailable in private environments.');
  const def = SETTINGS[name];
  db.prepare('INSERT OR REPLACE INTO server_settings(key,value,updated_by,updated_at) VALUES (?,?,?,?)').run(name, def.secret ? sealSecret(value) : value, userId, now());
  setEnvOverride(def.env, value);
}

export function clearSetting(name: SettingName) {
  db.prepare('DELETE FROM server_settings WHERE key=?').run(name);
  setEnvOverride(SETTINGS[name].env, null);
}

const hint = (v: string) => (v.length > 8 ? `…${v.slice(-4)}` : 'set');

export function settingsStatus() {
  return {
    isolated: isTenant,
    voice: { set: !!env.voiceKey, source: envSource('XAI_API_KEY'), hint: null },
    direct: { set: !!env.directKey, source: envSource('DIRECT_API_KEY'), hint: env.directKey ? hint(env.directKey) : null },
    composio: { set: !!env.composioKey, source: envSource('COMPOSIO_API_KEY'), hint: env.composioKey ? hint(env.composioKey) : null },
    openrouter: { set: !!env.openrouterKey, source: envSource('OPENROUTER_API_KEY'), hint: env.openrouterKey ? hint(env.openrouterKey) : null },
    model: { value: env.directModel, source: envSource('DIRECT_MODEL') },
    openrouterModel: { value: env.openrouterModel, source: envSource('OPENROUTER_MODEL') },
    /** Which service runs the Bots' models, and whether it was chosen explicitly. */
    provider: { value: env.llmProvider, chosen: env.llmProviderChoice, source: envSource('LLM_PROVIDER') },
  };
}

/** Owner phone numbers (digits), for servers where the owner signs in by phone. */
export const adminPhones = () => (process.env.ADMIN_PHONES ?? '').split(',').map((p) => p.replace(/\D/g, '')).filter(Boolean);

/** Administrative authority is bound to immutable IDs, never contact details. */
/**
 * Who may change server-wide keys: accounts listed in ADMIN_USER_IDS or holding an account_roles admin entry. Authority is
 * bound to immutable account ids; phones and emails never grant it. A server upgraded from the ADMIN_PHONES rule maps
 * those owners to the role exactly once, on its first startup of this version (bootstrapAdministrators in accounts.ts).
 */
export function canManageServer(user: { id: string; email: string }): boolean {
  if (isTenant) return false;
  const ids = (process.env.ADMIN_USER_IDS ?? '').split(',').map(x => x.trim()).filter(Boolean);
  return ids.includes(user.id) || !!db.prepare("SELECT 1 FROM account_roles WHERE user_id=? AND role='admin'").get(user.id);
}

// ---------- validation: call the provider with the key before saving it ----------

export async function verifyVoiceKey(key: string): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await mintVoiceSecret(key, env.voiceBaseUrl);
    return { ok: true };
  } catch {
    return { ok: false, error: 'Could not verify xAI voice access. Check the key’s realtime permissions, account credits and provider availability.' };
  }
}

export async function verifyDirectKey(key: string, model: string, signal?: AbortSignal): Promise<{ ok: true; models: string[]; modelOk: boolean } | { ok: false; error: string }> {
  try {
    const r = await fetch(`${env.directBaseUrl}/models`, { headers: { Authorization: `Bearer ${key}` }, signal: signal ?? AbortSignal.timeout(15_000) });
    const body: any = await r.json().catch(() => ({}));
    if (!r.ok) return { ok: false, error: r.status === 400 || r.status === 401 || r.status === 403 ? 'direct provider rejected this key.' : `direct provider answered ${r.status}: ${String(body?.error?.message ?? body?.error ?? '').slice(0, 200)}` };
    const models: string[] = (body?.data ?? body?.models ?? []).map((m: any) => String(m.id ?? m)).filter(Boolean).sort();
    return { ok: true, models, modelOk: !models.length || models.includes(model) };
  } catch (e: any) {
    return { ok: false, error: `Couldn't reach direct provider: ${e?.message ?? e}` };
  }
}

export async function verifyComposioKey(key: string): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const r = await fetch('https://backend.composio.dev/api/v3.1/toolkits?limit=1', { headers: composioHeaders(key), signal: AbortSignal.timeout(15_000) });
    if (r.ok) return { ok: true };
    return { ok: false, error: r.status === 401 || r.status === 403 ? 'Composio rejected this key.' : `Composio answered ${r.status}.` };
  } catch (e: any) {
    return { ok: false, error: `Couldn't reach Composio: ${e?.message ?? e}` };
  }
}

export async function verifyOpenRouterKey(key: string): Promise<{ ok: true; label?: string } | { ok: false; error: string }> {
  try {
    const r = await fetch(`${env.openrouterBaseUrl}/key`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
    const body: any = await r.json().catch(() => ({}));
    if (r.ok) return { ok: true, label: body?.data?.label };
    return { ok: false, error: r.status === 401 || r.status === 403 ? 'OpenRouter rejected this key.' : `OpenRouter answered ${r.status}.` };
  } catch (e: any) {
    return { ok: false, error: `Couldn't reach OpenRouter: ${e?.message ?? e}` };
  }
}

// ---------- per-account preferences ----------

db.exec(`CREATE TABLE IF NOT EXISTS account_preferences (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  ask_before_computer INTEGER NOT NULL DEFAULT 0,
  show_full_tool_details INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
)`);

if (!(db.pragma('table_info(account_preferences)') as { name: string }[]).some(c => c.name === 'api_approval_level')) {
  db.exec("ALTER TABLE account_preferences ADD COLUMN api_approval_level TEXT NOT NULL DEFAULT 'standard'");
}

initUiPreferences(db);

export interface AccountPreferences { askBeforeComputer: boolean; showFullToolDetails: boolean; apiApprovalLevel: 'standard' | 'every_action'; uiAgentApply?: 'ask' | 'auto'; needsYouNotifications?: boolean }

/** Defaults apply until the account saves a preference. */
export function accountPreferences(userId: string): AccountPreferences {
  const row = db.prepare('SELECT ask_before_computer,show_full_tool_details,api_approval_level,ui_agent_apply FROM account_preferences WHERE user_id=?').get(userId) as { ask_before_computer: number; show_full_tool_details: number; api_approval_level: string; ui_agent_apply: string } | undefined;
  return { showFullToolDetails: row?.show_full_tool_details === 1, askBeforeComputer: row?.ask_before_computer === 1, apiApprovalLevel: row?.api_approval_level === 'every_action' ? 'every_action' : 'standard', ...(uiEnabled(db, userId) ? { uiAgentApply: row?.ui_agent_apply === 'auto' ? 'auto' as const : 'ask' as const } : {}),
    ...(notificationSettingsAvailable(userId) ? { needsYouNotifications: needsYouNotificationsEnabled(userId) } : {}) };
}

export function saveAccountPreferences(userId: string, patch: Partial<AccountPreferences>): AccountPreferences {
  return db.transaction(() => {
    const currentMode = (db.prepare('SELECT ui_agent_apply FROM account_preferences WHERE user_id=?').get(userId) as { ui_agent_apply: string } | undefined)?.ui_agent_apply;
    const next = { ...accountPreferences(userId), ...patch };
    db.prepare(`INSERT INTO account_preferences(user_id,ask_before_computer,show_full_tool_details,api_approval_level,ui_agent_apply,updated_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(user_id) DO UPDATE SET ask_before_computer=excluded.ask_before_computer, show_full_tool_details=excluded.show_full_tool_details, api_approval_level=excluded.api_approval_level, ui_agent_apply=excluded.ui_agent_apply, updated_at=excluded.updated_at`)
      .run(userId, next.askBeforeComputer ? 1 : 0, next.showFullToolDetails ? 1 : 0, next.apiApprovalLevel, next.uiAgentApply ?? (currentMode === 'auto' ? 'auto' : 'ask'), now());
    if (patch.uiAgentApply !== undefined) uiMetric('ui_agent_apply_mode', 1, next.uiAgentApply);
    if (patch.needsYouNotifications !== undefined && notificationSettingsAvailable(userId)) saveNeedsYouNotifications(userId, patch.needsYouNotifications);
    return next;
  })();
}
