/** Fixed window, in-memory rate limits for vault operations, keyed per user and per client IP. */
export type VaultAction = 'list' | 'create' | 'write' | 'reveal' | 'fill' | 'audit';

export const VAULT_LIMITS: Record<VaultAction, { user: number; ip: number; windowMs: number }> = {
  list: { user: 120, ip: 300, windowMs: 60_000 },
  audit: { user: 60, ip: 200, windowMs: 60_000 },
  create: { user: 30, ip: 60, windowMs: 60_000 },
  write: { user: 60, ip: 120, windowMs: 60_000 },
  reveal: { user: 10, ip: 20, windowMs: 5 * 60_000 },
  fill: { user: 30, ip: 60, windowMs: 60_000 },
};

const buckets = new Map<string, { count: number; resetAt: number }>();

function hit(key: string, limit: number, windowMs: number, at: number): number {
  let bucket = buckets.get(key);
  if (!bucket || bucket.resetAt <= at) { bucket = { count: 0, resetAt: at + windowMs }; buckets.set(key, bucket); }
  bucket.count++;
  return bucket.count > limit ? Math.ceil((bucket.resetAt - at) / 1000) : 0;
}

/** Count one attempt. Returns 0 when allowed, otherwise the seconds until the window resets. */
export function vaultRateLimit(action: VaultAction, userId: string, ip?: string | null): number {
  const at = Date.now(), limit = VAULT_LIMITS[action];
  if (buckets.size > 50_000) for (const [key, bucket] of buckets) if (bucket.resetAt <= at) buckets.delete(key);
  const userWait = hit(`${action}:u:${userId}`, limit.user, limit.windowMs, at);
  const ipWait = ip ? hit(`${action}:ip:${ip}`, limit.ip, limit.windowMs, at) : 0;
  return Math.max(userWait, ipWait);
}

/** For tests. */
export function resetVaultRateLimits() { buckets.clear(); }
