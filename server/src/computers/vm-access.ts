import { db } from '../db.js';
import { env } from '../env.js';

/**
 * Who gets a hosted cloud VM (COMPUTER_PROVIDER=cloudvm). Everyone by default (VM_ALLOWED_USERS unset, empty or "*").
 * VM_ALLOWED_USERS can optionally restrict VMs to a comma-separated list of user ids or emails ("none" = nobody);
 * accounts left out keep the local PC companion (Settings, Computer, connect command) and never get a VM.
 */
export function vmAllowed(userId: string | null | undefined, list: readonly string[] = env.vmAllowedUsers): boolean {
  if (env.computerProvider !== 'cloudvm' || !userId) return false;
  if (!list.length || list.includes('*')) return true;
  if (list.length === 1 && list[0] === 'none') return false;
  if (list.includes(userId.toLowerCase())) return true;
  const email = (db.prepare('SELECT email FROM users WHERE id=?').get(userId) as { email: string } | undefined)?.email;
  return !!email && list.includes(email.trim().toLowerCase());
}
