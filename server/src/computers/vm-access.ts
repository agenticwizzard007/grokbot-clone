import { db } from '../db.js';
import { env } from '../env.js';

/**
 * Cost guard for hosted cloud VMs (COMPUTER_PROVIDER=cloudvm): only accounts on VM_ALLOWED_USERS
 * (user ids or emails, comma-separated; "*" = everyone; empty, unset or "none" = nobody) get a VM. Everyone else keeps the local
 * PC companion (Settings, Computer, connect command), and no VM is created for them.
 */
export function vmAllowed(userId: string | null | undefined, list: readonly string[] = env.vmAllowedUsers): boolean {
  if (env.computerProvider !== 'cloudvm' || !userId || !list.length) return false;
  if (list.includes('*')) return true;
  if (list.includes(userId.toLowerCase())) return true;
  const email = (db.prepare('SELECT email FROM users WHERE id=?').get(userId) as { email: string } | undefined)?.email;
  return !!email && list.includes(email.trim().toLowerCase());
}
