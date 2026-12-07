import { db, now } from '../db.js';

// Account choice is independent of the server's provider and survives app/server restarts.
db.exec(`CREATE TABLE IF NOT EXISTS local_computer_access (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
)`);

// Consent survives target changes. Only the existing Mac pairing/revoke flow changes the grant.
try { db.exec('ALTER TABLE local_computer_access ADD COLUMN granted INTEGER NOT NULL DEFAULT 0'); db.exec('UPDATE local_computer_access SET granted=enabled'); } catch { /* migrated */ }
try { db.exec('ALTER TABLE local_computer_access ADD COLUMN connected_once INTEGER NOT NULL DEFAULT 0'); } catch { /* migrated */ }
try { db.exec('ALTER TABLE local_computer_access ADD COLUMN device_name TEXT'); } catch { /* migrated */ }
export function localGrant(userId: string) {
  const row = db.prepare('SELECT granted, connected_once, device_name FROM local_computer_access WHERE user_id=?').get(userId) as { granted: number; connected_once: number; device_name: string | null } | undefined;
  return { granted: row?.granted === 1, connected: row?.connected_once === 1, name: row?.device_name ?? null };
}
export function confirmLocalConnection(userId: string, name: string) {
  db.prepare('UPDATE local_computer_access SET connected_once=1,device_name=? WHERE user_id=? AND granted=1').run(name.slice(0, 120), userId);
}
export function selectLocalComputer(userId: string, enabled: boolean) {
  db.prepare(`INSERT INTO local_computer_access(user_id,enabled,revision,updated_at) VALUES (?,?,1,?)
    ON CONFLICT(user_id) DO UPDATE SET enabled=excluded.enabled,revision=revision+1,updated_at=excluded.updated_at`).run(userId, Number(enabled), now());
}

export function localAccess(userId: string) {
  const row = db.prepare('SELECT enabled, revision FROM local_computer_access WHERE user_id=?').get(userId) as { enabled: number; revision: number } | undefined;
  return { enabled: row?.enabled === 1, revision: row?.revision ?? 0 };
}

export function setLocalAccess(userId: string, enabled: boolean) {
  db.prepare(`INSERT INTO local_computer_access(user_id,enabled,granted,revision,updated_at) VALUES (?,?,?,1,?)
    ON CONFLICT(user_id) DO UPDATE SET enabled=excluded.enabled,granted=excluded.granted,connected_once=CASE WHEN excluded.granted=0 THEN 0 ELSE connected_once END,revision=revision+1,updated_at=excluded.updated_at`)
    .run(userId, Number(enabled), Number(enabled), now());
}
