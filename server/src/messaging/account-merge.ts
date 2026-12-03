import { db, now } from '../db.js';
import { deploymentRole } from '../deployment.js';
import { getAccount, isPlaceholderEmail } from '../accounts.js';
import { activeSessionBounds, activeSessionPredicate } from '../lib/auth.js';
import { legacyAccountHeld } from '../platform/legacy-database-fence.js';
import { connectionsDetail, invalidateComposioSession } from '../composio.js';
import { openPrivate, sealPrivate } from '../security/secrets.js';
import { afterCommit, transactionWithEffects } from '../lib/commit-effects.js';
import { emitBot, getLive } from '../store.js';
import { hub } from '../lib/hub.js';
import { sessionRevoked } from '../security/session-lifecycle.js';

db.exec(`CREATE TABLE IF NOT EXISTS messaging_account_merges (
  source_id TEXT PRIMARY KEY, target_id TEXT NOT NULL, proof TEXT NOT NULL,
  reconnect TEXT NOT NULL, created_at INTEGER NOT NULL
)`);

export type MergeProof = { kind: 'phone' | 'google'; subject: string; sessionHash: string };
export class AccountMergeError extends Error {}

export function requireMergeSession(target: string, hash: string) {
  if (deploymentRole !== 'standalone' || legacyAccountHeld(db, target)) throw new AccountMergeError('Account merges are only available on standalone servers.');
  if (!db.prepare(`SELECT 1 FROM auth_sessions s WHERE token=? AND user_id=? AND authenticated_at>? AND ${activeSessionPredicate}`)
    .get(hash, target, now() - 10 * 60_000, ...activeSessionBounds())) throw new AccountMergeError('Sign in again before merging accounts.');
}

const hasTable = (table: string) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);

export function mergeProofOwner(proof: MergeProof): string | undefined {
  if (proof.kind === 'phone') return (db.prepare('SELECT id FROM users WHERE phone=?').get(proof.subject) as { id: string } | undefined)?.id;
  return (db.prepare('SELECT user_id FROM google_identities WHERE subject=?').get(proof.subject) as { user_id: string } | undefined)?.user_id;
}

export async function mergeReconnectList(target: string, source: string, hash: string) {
  requireMergeSession(target, hash);
  if (legacyAccountHeld(db, source)) throw new AccountMergeError('This account is managed by the platform.');
  const accounts = await connectionsDetail(source, { signal: AbortSignal.timeout(10_000) }).catch(() => {
    throw new AccountMergeError('Could not check apps on the other account. Try again.');
  });
  return [...new Set(accounts.filter(a => a.status === 'ACTIVE' || a.status === 'EXPIRED').map(a => a.toolkit))].sort();
}

export function recentMergeApps(userId: string) {
  const row = db.prepare('SELECT reconnect FROM messaging_account_merges WHERE target_id=? ORDER BY created_at DESC LIMIT 1').get(userId) as { reconnect: string } | undefined;
  return row ? JSON.parse(row.reconnect) as string[] : [];
}

/** Called only after the phone challenge or the OAuth callback proves the subject in the current session. */
export function mergeVerifiedAccount(target: string, source: string, proof: MergeProof, reconnect: string[]) {
  const revoked: string[] = [];
  return transactionWithEffects(() => {
    requireMergeSession(target, proof.sessionHash);
    const owner = mergeProofOwner(proof);
    const earlier = db.prepare('SELECT target_id,reconnect FROM messaging_account_merges WHERE source_id=?').get(source) as { target_id: string; reconnect: string } | undefined;
    if (earlier?.target_id === target && owner === target) return { reconnect: JSON.parse(earlier.reconnect) as string[] };
    if (!source || source === target || owner !== source) throw new AccountMergeError('Verify the other account before merging.');
    if (legacyAccountHeld(db, source)) throw new AccountMergeError('This account is managed by the platform.');
    const from = getAccount(source);
    const into = getAccount(target);
    if (!from || !into) throw new AccountMergeError('Could not find both accounts.');
    if (from.phone && into.phone && from.phone !== into.phone) throw new AccountMergeError('Both accounts already have different phone numbers.');

    // The destination keeps its authority, session, and credentials. Swapping an administrator into a
    // member's account would leave the service without that administrator.
    if (db.prepare("SELECT 1 FROM account_roles WHERE user_id=? AND role='admin'").get(source) ||
        (process.env.ADMIN_USER_IDS ?? '').split(',').map(s => s.trim()).includes(source)) {
      throw new AccountMergeError('Sign in to the administrator account and merge into it.');
    }
    for (const table of ['google_identities', 'apple_identities']) {
      if (!hasTable(table)) continue;
      const read = db.prepare(`SELECT 1 FROM ${table} WHERE user_id=?`);
      if (read.get(source) && read.get(target)) throw new AccountMergeError('Both accounts already have different sign-in identities from the same provider.');
      db.prepare(`UPDATE ${table} SET user_id=? WHERE user_id=?`).run(target, source);
    }

    if (hasTable('apple_refresh_tokens')) {
      const tokens = db.prepare('SELECT client_id,token FROM apple_refresh_tokens WHERE user_id=?').all(source) as { client_id: string; token: string }[];
      for (const row of tokens) {
        const purpose = `apple:${row.client_id}`;
        const token = row.token.startsWith('private1:') ? sealPrivate(target, purpose, openPrivate(source, purpose, row.token)) : row.token;
        db.prepare('UPDATE apple_refresh_tokens SET user_id=?,token=? WHERE user_id=? AND client_id=?').run(target, token, source, row.client_id);
      }
    }

    const names = new Set((db.prepare('SELECT name FROM bots WHERE user_id=?').all(target) as { name: string }[]).map(b => b.name.toLowerCase()));
    const bots = db.prepare('SELECT id,name FROM bots WHERE user_id=? ORDER BY is_primary DESC,created_at,id').all(source) as { id: string; name: string }[];
    if (bots.some(bot => getLive(bot.id).isRunning)) throw new AccountMergeError('Wait for the other account’s Bots to finish their running tasks, then try again.');
    for (const bot of bots) {
      let name = bot.name;
      for (let n = 2; names.has(name.toLowerCase()); n++) name = `${bot.name} (${n})`;
      names.add(name.toLowerCase());
      db.prepare('UPDATE bots SET user_id=?,name=?,is_primary=0 WHERE id=?').run(target, name, bot.id);
    }

    // Transcript rows, memories, routines and their approval/history rows retain the same Bot ids.
    for (const table of ['usage_events', 'vm_usage', 'agent_jobs', 'message_receipts', 'screens',
      'messaging_messages', 'messaging_waitlist', 'code_runs', 'native_goals', 'native_workflows',
      'knowledge_learning_reviews', 'knowledge_learning_turns', 'knowledge_memory_changes', 'knowledge_use_receipts',
      'knowledge_learning_settings', 'knowledge_grants', 'run_outputs', 'loops', 'handoffs', 'handoff_links', 'loop_steps', 'loop_verdicts', 'handoff_events',
      'coordination_requests', 'coordination_admissions', 'routine_executions', 'output_artifacts']) {
      if (hasTable(table) && (db.pragma(`table_info(${table})`) as { name: string }[]).some(c => c.name === 'user_id')) {
        db.prepare(`UPDATE ${table} SET user_id=? WHERE user_id=?`).run(target, source);
      }
    }

    if (hasTable('mcp_servers')) {
      const servers = db.prepare('SELECT id,config FROM mcp_servers WHERE user_id=?').all(source) as { id: string; config: string }[];
      for (const server of servers) {
        const purpose = `mcp:${server.id}`;
        const config = sealPrivate(target, purpose, openPrivate(source, purpose, server.config));
        db.prepare('UPDATE mcp_servers SET user_id=?,config=? WHERE id=?').run(target, config, server.id);
      }
    }
    if (hasTable('mcp_oauth')) {
      const auth = db.prepare('SELECT connection_id,revision,secret FROM mcp_oauth WHERE user_id=?').all(source) as { connection_id: string; revision: number; secret: string }[];
      for (const row of auth) {
        const purpose = `mcp-oauth:${row.connection_id}:${row.revision}`;
        const secret = sealPrivate(target, purpose, openPrivate(source, purpose, row.secret));
        db.prepare('UPDATE mcp_oauth SET user_id=?,secret=? WHERE connection_id=?').run(target, secret, row.connection_id);
      }
    }
    db.prepare(`DELETE FROM messaging_links WHERE user_id=? AND channel IN
      (SELECT channel FROM messaging_links WHERE user_id=?) AND EXISTS
      (SELECT 1 FROM messaging_links incoming WHERE incoming.user_id=? AND incoming.channel=messaging_links.channel
        AND (messaging_links.status!='connected' OR COALESCE(incoming.last_inbound_at,0)>COALESCE(messaging_links.last_inbound_at,0)))`).run(target, source, source);
    db.prepare(`UPDATE messaging_links SET user_id=? WHERE user_id=? AND channel NOT IN
      (SELECT channel FROM messaging_links WHERE user_id=?)`).run(target, source, target);
    db.prepare('UPDATE messaging_invites SET created_by=? WHERE created_by=?').run(target, source);
    for (const table of ['cli_provider_runs', 'messaging_prefs', 'account_preferences', 'handoff_user_settings', 'proactivity']) {
      if (hasTable(table)) db.prepare(`UPDATE OR IGNORE ${table} SET user_id=? WHERE user_id=?`).run(target, source);
    }
    db.prepare('UPDATE users SET invited_by=? WHERE invited_by=? AND id<>?').run(target, source, target);
    // Release the source's unique identities before assigning them to the destination.
    const email = isPlaceholderEmail(into.email) && !isPlaceholderEmail(from.email) ? from.email : into.email;
    if (email === from.email && email !== into.email) db.prepare('UPDATE users SET email=? WHERE id=?').run(`merged+${source}@phone.invalid`, source);
    db.prepare('UPDATE users SET phone=NULL WHERE id=?').run(source);
    db.prepare('UPDATE users SET phone=COALESCE(phone,?),email=?,timezone=COALESCE(timezone,?),onboarded_at=COALESCE(onboarded_at,?) WHERE id=?')
      .run(from.phone, email, from.timezone, from.onboardedAt, target);
    db.prepare('DELETE FROM phone_logins WHERE attach_user_id=?').run(source);
    revoked.push(...(db.prepare('SELECT token FROM auth_sessions WHERE user_id=?').all(source) as { token: string }[]).map(s => s.token));
    db.prepare('INSERT INTO messaging_account_merges VALUES (?,?,?,?,?)').run(source, target, proof.kind, JSON.stringify(reconnect), now());
    db.prepare('DELETE FROM users WHERE id=?').run(source);
    afterCommit(() => {
      for (const hash of revoked) sessionRevoked(hash);
      invalidateComposioSession(target);
      for (const bot of bots) emitBot(bot.id);
      hub.emit(target, { type: 'messaging' });
      hub.emit(target, { type: 'connections' });
    });
    return { reconnect };
  });
}
