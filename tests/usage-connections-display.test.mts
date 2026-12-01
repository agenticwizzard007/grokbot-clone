import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tsImport } from 'tsx/esm/api';
import type { PlanUsageConnection, PlanUsageSummary } from '../server/src/plan-usage-types.js';

const { connectionName, connectionSpend, connectionStatus, connectionWindows, limitingWindow, remainingUsage, remainingUsageDescription, usageConnections, usageResetLabel } =
  await tsImport('../web/src/lib/usageConnections.ts', { parentURL: import.meta.url, tsconfig: 'web/tsconfig.json' });

const now = Date.parse('2026-11-30T20:00:00Z');
const cli: PlanUsageConnection = {
  id: 'claude-cli', provider: 'claude-cli', name: 'Claude plan', billing: 'plan', state: 'available', checkedAt: now,
  windows: [
    { label: '5-hour session', percentUsed: 42, resetsAt: now + 3_600_000 },
    { label: 'Weekly limit', percentUsed: 82.5, resetsAt: now + 7 * 86_400_000 },
  ],
};

test('remaining usage preserves unknown values and clamps over-limit usage', () => {
  for (const unknown of [null, NaN, Infinity]) assert.equal(remainingUsage(unknown), null);
  assert.equal(remainingUsage(24.68), 75.3);
  assert.equal(remainingUsage(82.5), 17.5);
  assert.equal(remainingUsage(0), 100);
  assert.equal(remainingUsage(99.96), 0.04);
  assert.equal(remainingUsage(100), 0);
  assert.equal(remainingUsage(125), 0);
});

test('tenant allowances distinguish a soft threshold and a known unlimited plan', () => {
  const allowance: PlanUsageConnection = {
    id: 'api-allowance', provider: 'swarm', name: 'Monthly allowance', billing: 'api', state: 'available', softLimit: true,
    usedCents: 1200, limitCents: 1000, windows: [{ label: 'Monthly allowance', percentUsed: 120, resetsAt: null }],
  };
  assert.equal(remainingUsageDescription(remainingUsage(120)!, allowance.softLimit), '0% remaining, allowance used');
  assert.equal(remainingUsageDescription(0), '0% remaining, limit reached');
  assert.equal(connectionStatus({ ...allowance, state: 'unavailable', limitCents: null }), 'No limit');
  assert.equal(connectionStatus({ ...allowance, softLimit: false, state: 'unavailable', limitCents: null }), 'No quota reported');
});

test('the compact window uses the least known remaining quota and skips windows after reset', () => {
  assert.equal(limitingWindow(cli, now)?.label, 'Weekly limit');
  const windows = [
    { label: 'Unavailable', percentUsed: null, resetsAt: null },
    { label: 'Already reset', percentUsed: 99, resetsAt: now },
    ...cli.windows,
  ];
  assert.equal(limitingWindow({ ...cli, windows }, now)?.label, 'Weekly limit');
  assert.deepEqual(connectionWindows({ ...cli, windows }, now).map(window => window.percentUsed), [null, null, 42, 82.5]);
  assert.equal(windows[1].percentUsed, 99);
});

test('stale and expired observations retain their window labels without numeric quota', () => {
  const expected = cli.windows.map(window => ({ ...window, percentUsed: null }));
  assert.deepEqual(connectionWindows({ ...cli, state: 'stale' }, now), expected);
  assert.equal(connectionStatus({ ...cli, state: 'stale' }), 'Awaiting update');
  assert.deepEqual(connectionWindows(cli, now + 29_999), cli.windows);
  assert.deepEqual(connectionWindows(cli, now + 30_000), expected);

  const openRouter = { ...cli, id: 'openrouter', provider: 'openrouter', billing: 'api' } satisfies PlanUsageConnection;
  assert.deepEqual(connectionWindows(openRouter, now + 59_999), cli.windows);
  assert.deepEqual(connectionWindows(openRouter, now + 60_000), expected);
});

test('remaining dollar balances expire with their observation or allowance period', () => {
  const openRouter: PlanUsageConnection = {
    id: 'openrouter', provider: 'openrouter', name: 'OpenRouter', billing: 'api', state: 'available', checkedAt: now,
    usedCents: 250, limitCents: 1000,
    windows: [{ label: 'Monthly key limit', percentUsed: 25, resetsAt: null }],
  };
  assert.equal(connectionSpend(openRouter, now + 59_999), '$7.50 of $10.00 left');
  assert.equal(connectionSpend(openRouter, now + 60_000), null);
  assert.equal(connectionSpend({ ...openRouter, state: 'stale' }, now), null);

  const allowance: PlanUsageConnection = {
    ...openRouter, id: 'api-allowance', provider: 'swarm', checkedAt: undefined,
    windows: [{ label: 'Monthly allowance', percentUsed: 25, resetsAt: now + 60_000 }],
  };
  assert.equal(connectionSpend(allowance, now + 59_999), '$7.50 of $10.00 left');
  assert.equal(connectionSpend(allowance, now + 60_000), null);
  assert.equal(connectionSpend({ ...allowance, state: 'unavailable', limitCents: null }, now), '$2.50 used this month');
});

test('older summaries retain spend and distinguish an unreported API quota from an unavailable plan', () => {
  const amounts = { usedCents: 0, requests: 0, estimatedCents: 0, unpricedRequests: 0, label: '' };
  const legacy: PlanUsageSummary = {
    plan: { name: 'API credits', provider: null, billing: 'api', unit: 'usd', usedCents: 1234, limitCents: null,
      percentUsed: null, periodStart: now, periodEnd: now + 86_400_000, resetsAt: null, estimatedCents: 0, unpricedRequests: 0 },
    ownKeys: amounts,
    uncategorized: amounts,
    week: { start: now, end: now, planUsedCents: 1234, ownKeysUsedCents: 0, uncategorizedCents: 0, days: [] },
    computedAt: now,
  };

  const [allowance] = usageConnections(legacy);
  assert.equal(connectionName(allowance), 'API allowance');
  assert.equal(connectionSpend(allowance), '$12.34 used this month');
  assert.equal(connectionStatus(allowance), 'No quota reported');
  assert.equal(limitingWindow(allowance, now)?.percentUsed, null);

  const [subscription] = usageConnections({ ...legacy, plan: { ...legacy.plan, provider: 'codex-cli', billing: 'plan', unit: 'percent' } });
  assert.equal(connectionName(subscription), 'Codex · ChatGPT');
  assert.equal(connectionSpend(subscription), null);
  assert.equal(connectionStatus(subscription), 'Usage unavailable');
  assert.equal(limitingWindow(subscription, now)?.percentUsed, null);
  assert.deepEqual(usageConnections({ ...legacy, connections: [] }), []);
});

test('reset labels follow the account time zone and update at the reset boundary', () => {
  assert.equal(usageResetLabel(now, 'UTC', now), 'Updating after reset');
  assert.equal(usageResetLabel(now + 90_000, 'UTC', now), 'Resets in 2m');
  assert.equal(usageResetLabel(now + 5_400_000, 'UTC', now), 'Resets in 1h 30m');
  assert.equal(usageResetLabel(now + 86_400_000, 'UTC', now), 'Resets Dec 1');
  assert.equal(usageResetLabel(now + 86_400_000, 'Asia/Dubai', now), 'Resets Dec 2');
});
