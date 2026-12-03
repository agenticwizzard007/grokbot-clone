import { lstatSync } from 'node:fs';
import path from 'node:path';
import { db, now } from '../db.js';
import { deploymentRole } from '../deployment.js';
import { getAccount, isPlaceholderEmail } from '../accounts.js';
import { activeSessionBounds, activeSessionPredicate } from '../lib/auth.js';
import { legacyAccountHeld } from '../platform/legacy-database-fence.js';
import { connectionsDetail, invalidateComposioSession } from '../composio.js';
import { env } from '../env.js';
import { disconnectCli } from '../cli/bridge.js';
import { dropCompanion } from '../computers/local.js';
import { profilePath } from '../cli/hosted.js';
import { AccountMergeError, prepareAccountDataMerge } from './account-merge-data.js';
import { afterCommit, transactionWithEffects } from '../lib/commit-effects.js';
import { emitBot, getLive } from '../store.js';
import { hub } from '../lib/hub.js';
import { sessionRevoked } from '../security/session-lifecycle.js';
import { audit as vaultAudit } from '../vault/store.js';

db.exec(`CREATE TABLE IF NOT EXISTS messaging_account_merges (
  source_id TEXT PRIMARY KEY, target_id TEXT NOT NULL, proof TEXT NOT NULL,
  reconnect TEXT NOT NULL, created_at INTEGER NOT NULL, notices TEXT NOT NULL DEFAULT '[]'
)`);
if (!(db.pragma('table_info(messaging_account_merges)') as { name: string }[]).some(c => c.name === 'notices')) {
  db.exec("ALTER TABLE messaging_account_merges ADD COLUMN notices TEXT NOT NULL DEFAULT '[]'");
}

export type MergeProof = { kind: 'phone' | 'google'; subject: string; sessionHash: string };
export { AccountMergeError };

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

type MergeResultRow = { reconnect: string; notices: string };
const readMerge = (row?: MergeResultRow) => ({
  reconnect: row ? JSON.parse(row.reconnect) as string[] : [],
  notices: row ? JSON.parse(row.notices) as string[] : [],
});

export function recentMergeResult(userId: string) {
  const rows = db.prepare('SELECT reconnect,notices FROM messaging_account_merges WHERE target_id=? ORDER BY created_at DESC,rowid DESC').all(userId) as MergeResultRow[];
  return { ...readMerge(rows[0]), notices: [...new Set(rows.flatMap(row => readMerge(row).notices))] };
}

function mergeFileNotices(source: string) {
  const existsOrUnavailable = (filename: string) => {
    try { return !!lstatSync(filename, { throwIfNoEntry: false }); }
    catch { return true; }
  };
  const notices: string[] = [];
  // Application files use Bot IDs, which survive the merge. Flag any legacy
  // account-named path for manual recovery without following or moving it.
  if (path.basename(source) === source && source !== '.' && source !== '..' && !source.includes('\0') && existsOrUnavailable(path.join(env.filesDir, source))) {
    notices.push(`Account files remain under FILES_DIR/${source}. Ask your server administrator to review and move them.`);
  }
  if (existsOrUnavailable(profilePath(source))) {
    notices.push('The other account’s hosted CLI profile remains on disk. Reconnect its subscriptions in Settings > Models & access.');
  }
  return notices;
}

/** Called only after the phone challenge or the OAuth callback proves the subject in the current session. */
export function mergeVerifiedAccount(target: string, source: string, proof: MergeProof, reconnect: string[]) {
  const revoked: string[] = [];
  return transactionWithEffects(() => {
    requireMergeSession(target, proof.sessionHash);
    const owner = mergeProofOwner(proof);
    const earlier = db.prepare('SELECT target_id,reconnect,notices FROM messaging_account_merges WHERE source_id=?').get(source) as (MergeResultRow & { target_id: string }) | undefined;
    if (earlier?.target_id === target && owner === target) return readMerge(earlier);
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
    const data = prepareAccountDataMerge(db, source, target);
    const notices = mergeFileNotices(source);
    if (hasTable('cli_pairings') && db.prepare('SELECT 1 FROM cli_pairings WHERE user_id=?').get(source)) {
      notices.push('Reconnect the other account’s CLI bridge in Settings > Models & access.');
    }
    if (db.prepare('SELECT 1 FROM companion_tokens WHERE user_id=?').get(source)) {
      notices.push('Reconnect the other account’s companion in Settings > Computer.');
    }
    for (const table of ['google_identities', 'apple_identities', 'openrouter_identities']) {
      if (!hasTable(table)) continue;
      const read = db.prepare(`SELECT 1 FROM ${table} WHERE user_id=?`);
      if (read.get(source) && read.get(target)) throw new AccountMergeError('Both accounts already have different sign-in identities from the same provider.');
    }

    if (hasTable('provision_jobs') && db.prepare(`SELECT 1 FROM provision_jobs p WHERE p.status='running'
      AND (p.user_id=? OR EXISTS (SELECT 1 FROM vms WHERE vms.vm_id=p.vm_id AND vms.user_id=?)) LIMIT 1`).get(source, source)) {
      throw new AccountMergeError('Wait for the other account’s computer setup to finish, then try again.');
    }

    const names = new Set((db.prepare('SELECT name FROM bots WHERE user_id=?').all(target) as { name: string }[]).map(b => b.name.toLowerCase()));
    const bots = db.prepare('SELECT id,name FROM bots WHERE user_id=? ORDER BY is_primary DESC,created_at,id').all(source) as { id: string; name: string }[];
    if (bots.some(bot => getLive(bot.id).isRunning)) throw new AccountMergeError('Wait for the other account’s Bots to finish their running tasks, then try again.');
    for (const bot of bots) {
      let name = bot.name;
      for (let n = 2; names.has(name.toLowerCase()); n++) name = `${bot.name} (${n})`;
      names.add(name.toLowerCase());
      db.prepare('UPDATE bots SET name=?,is_primary=0 WHERE id=?').run(name, bot.id);
    }

    // Transcript rows, memories and routines refer to the Bot ids, which do not change.
    data.move();
    // Record the ownership change with the vault's existing audit action.
    vaultAudit(target, null, 'Account merge', 'update');
    revoked.push(...(db.prepare('SELECT token FROM auth_sessions WHERE user_id=?').all(source) as { token: string }[]).map(s => s.token));
    data.discard();

    // Release the source's unique identities before assigning them to the destination.
    const email = isPlaceholderEmail(into.email) && !isPlaceholderEmail(from.email) ? from.email : into.email;
    if (email === from.email && email !== into.email) db.prepare('UPDATE users SET email=? WHERE id=?').run(`merged+${source}@phone.invalid`, source);
    db.prepare('UPDATE users SET phone=NULL WHERE id=?').run(source);
    db.prepare('UPDATE users SET phone=COALESCE(phone,?),email=?,timezone=COALESCE(timezone,?),onboarded_at=COALESCE(onboarded_at,?) WHERE id=?')
      .run(from.phone, email, from.timezone, from.onboardedAt, target);
    db.prepare('INSERT INTO messaging_account_merges(source_id,target_id,proof,reconnect,created_at,notices) VALUES (?,?,?,?,?,?)')
      .run(source, target, proof.kind, JSON.stringify(reconnect), now(), JSON.stringify(notices));
    data.assertNoSourceData();
    data.deleteSource();
    afterCommit(() => {
      for (const hash of revoked) sessionRevoked(hash);
      disconnectCli(source);
      dropCompanion(source, 'account merged');
      invalidateComposioSession(target);
      for (const bot of bots) emitBot(bot.id);
      hub.emit(target, { type: 'messaging' });
      hub.emit(target, { type: 'connections' });
    });
    return { reconnect, notices };
  });
}
