import { db, now } from './db.js';
import { assertTenant } from './deployment.js';
import { flagMode } from './lib/flags.js';

// Separate from rollout flags: the account chooses whether its apps may alert.
db.exec(`CREATE TABLE IF NOT EXISTS notification_preferences (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  needs_you INTEGER NOT NULL DEFAULT 1 CHECK(needs_you IN (0,1)),
  updated_at INTEGER NOT NULL
)`);

export const notificationSettingsAvailable = (userId: string) =>
  flagMode('native_notifications', userId) !== 'off' || flagMode('remote_push', userId) !== 'off';

export function needsYouNotificationsEnabled(userId: string): boolean {
  assertTenant(userId);
  const row = db.prepare('SELECT needs_you FROM notification_preferences WHERE user_id=?').get(userId) as { needs_you: number } | undefined;
  return row?.needs_you !== 0;
}

export function saveNeedsYouNotifications(userId: string, enabled: boolean): void {
  assertTenant(userId);
  db.prepare(`INSERT INTO notification_preferences(user_id,needs_you,updated_at) VALUES (?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET needs_you=excluded.needs_you,updated_at=excluded.updated_at`)
    .run(userId, enabled ? 1 : 0, now());
}
