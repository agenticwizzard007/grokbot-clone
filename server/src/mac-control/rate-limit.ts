/**
 * Fixed-window, in-memory limits for phone control of a Mac, per device and per account,
 * plus brute-force protection (with lockout) for short link codes.
 */
export type MacLimitKind = 'input' | 'open' | 'session' | 'run' | 'link' | 'wake';

export const MAC_LIMITS: Record<MacLimitKind, { device: number; account: number; windowMs: number }> = {
  // Pointer moves are batched by the viewer; 40 events per second per device is generous for a person.
  input: { device: 400, account: 800, windowMs: 10_000 },
  open: { device: 10, account: 20, windowMs: 60_000 },
  session: { device: 20, account: 40, windowMs: 60_000 },
  run: { device: 10, account: 20, windowMs: 60_000 },
  wake: { device: 3, account: 3, windowMs: 60_000 },
  link: { device: 10, account: 10, windowMs: 60_000 },
};

/** Wrong short codes: per source (IP or account) and in total, with a lockout once exceeded. */
export const CODE_ATTEMPTS = { perSource: 10, global: 300, windowMs: 10 * 60_000, lockoutMs: 15 * 60_000 };

const buckets = new Map<string, { count: number; resetAt: number }>();
const lockouts = new Map<string, number>();

function hit(key: string, limit: number, windowMs: number, at: number, count = true): number {
  let bucket = buckets.get(key);
  if (!bucket || bucket.resetAt <= at) { bucket = { count: 0, resetAt: at + windowMs }; buckets.set(key, bucket); }
  if (count) bucket.count++;
  return bucket.count > limit ? Math.max(1, Math.ceil((bucket.resetAt - at) / 1000)) : 0;
}

function sweep(at: number) {
  if (buckets.size > 50_000) for (const [key, b] of buckets) if (b.resetAt <= at) buckets.delete(key);
  if (lockouts.size > 10_000) for (const [key, until] of lockouts) if (until <= at) lockouts.delete(key);
}

/** Count one event. Returns 0 when allowed, otherwise the seconds to wait. */
export function macRateLimit(kind: MacLimitKind, userId: string, deviceId: string | null, at = Date.now()): number {
  sweep(at);
  const limit = MAC_LIMITS[kind];
  const device = deviceId ? hit(`${kind}:d:${deviceId}`, limit.device, limit.windowMs, at) : 0;
  const account = hit(`${kind}:u:${userId}`, limit.account, limit.windowMs, at);
  return Math.max(device, account);
}

/** Seconds a source must wait before trying another code (0 = may try). */
export function codeLockout(sources: string[], at = Date.now()): number {
  let wait = 0;
  for (const key of [...sources.map(s => `code:${s}`), 'code:*']) {
    const until = lockouts.get(key);
    if (until && until > at) wait = Math.max(wait, Math.ceil((until - at) / 1000));
  }
  return wait;
}

/** Record a wrong code. The attempt that spends a source's budget locks it out (or everyone, for the global budget). */
export function codeFailed(sources: string[], at = Date.now()) {
  sweep(at);
  for (const source of sources) {
    if (hit(`codefail:${source}`, CODE_ATTEMPTS.perSource - 1, CODE_ATTEMPTS.windowMs, at)) lockouts.set(`code:${source}`, at + CODE_ATTEMPTS.lockoutMs);
  }
  if (hit('codefail:*', CODE_ATTEMPTS.global - 1, CODE_ATTEMPTS.windowMs, at)) lockouts.set('code:*', at + CODE_ATTEMPTS.lockoutMs);
}

/** For tests. */
export function resetMacRateLimits() { buckets.clear(); lockouts.clear(); }
