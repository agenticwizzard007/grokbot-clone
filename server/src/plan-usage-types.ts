/** Read-only GET /api/usage/summary contract. All money is integer USD cents. */
export interface UsageAmounts {
  usedCents: number;
  requests: number;
  estimatedCents: number;
  unpricedRequests: number;
  label: string;
}
export interface PlanUsageWindow {
  label: string;
  percentUsed: number | null;
  resetsAt: number | null;
  /** Subscription windows: a rolling session (Claude five_hour) or a weekly limit. */
  kind?: 'session' | 'weekly';
}
/**
 * Why a connection shows no current percentage:
 * checking: no reading yet; read-failed: the last read failed and there is no earlier reading; bridge-outdated: the
 * computer bridge predates Codex usage reads;
 * not-shared: the provider does not share its plan limits with Swarm; expired: the last reading is
 * older than currentUntil; reset: every reported window has reset since the last reading.
 */
export type PlanUsageReason = 'checking' | 'read-failed' | 'bridge-outdated' | 'not-shared' | 'expired' | 'reset';
export interface PlanUsageConnection {
  id: 'api-allowance' | 'free-allowance' | 'openrouter' | 'direct' | 'claude-cli' | 'codex-cli';
  provider: 'swarm' | 'openrouter' | 'direct' | 'claude-cli' | 'codex-cli';
  name: string;
  billing: 'api' | 'plan' | 'free';
  state: 'available' | 'unavailable' | 'stale';
  /** Epoch milliseconds of the provider's observation, when one exists. */
  checkedAt?: number | null;
  /** Latest unsuccessful probe. Does not redate the retained successful reading. */
  lastCheck?: { checkedAt: number; reason: 'not-shared' | 'read-failed' | 'bridge-outdated' | 'not-reported' };
  /** Epoch milliseconds after which this reading is no longer current. Older summaries omit it. */
  currentUntil?: number | null;
  /** Plans: until then the reading is fresh; afterwards its figures stay (until currentUntil) and the row shows its age. */
  freshUntil?: number | null;
  reason?: PlanUsageReason;
  windows: PlanUsageWindow[];
  usedCents?: number;
  limitCents?: number | null;
  softLimit?: boolean;
}
export interface PlanUsageSummary {
  /** An accepted manual refresh is still probing providers. */
  refreshing?: boolean;
  plan: {
    softLimit?: boolean;
    softLimitExceeded?: boolean;
    source?: 'tenant';
    reportedAt?: string | null;
    name: string;
    billing: 'api' | 'plan';
    provider: string | null;
    periodStart: number;
    periodEnd: number;
    usedCents: number;
    limitCents: number | null;
    percentUsed: number | null;
    unit: 'usd' | 'percent';
    resetsAt: number | null;
    estimatedCents: number;
    unpricedRequests: number;
  };
  ownKeys: UsageAmounts;
  connections?: PlanUsageConnection[];
  uncategorized: UsageAmounts;
  week: {
    start: number;
    end: number;
    planUsedCents: number;
    ownKeysUsedCents: number;
    uncategorizedCents: number;
    days: { day: string; planUsedCents: number; ownKeysUsedCents: number; uncategorizedCents: number }[];
  };
  computedAt: number;
}
