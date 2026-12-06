import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parentScreen, parseScreen, resolveScreen, screenHash } from '../web/src/lib/navigation.ts';
import { routineHistoryTime } from '../web/src/lib/time.ts';

test('rout-11: routines resolves deterministically after the roster, with empty and deleted Bot fallbacks', () => {
  const route = parseScreen('#routines')!;
  assert.deepEqual(route, { kind: 'routines' });
  assert.equal(screenHash(route), '#routines');
  assert.equal(resolveScreen(route, [], false), null);
  assert.deepEqual(resolveScreen(route, [], true), { kind: 'bots' });
  const bots = [{ id: 'a', name: 'Helper' }, { id: 'z', name: 'Primary', isPrimary: true }, { id: 'room', name: 'Room', kind: 'room', isPrimary: true }];
  const resolved = resolveScreen(route, bots, true)!;
  assert.deepEqual(resolved, resolveScreen(route, [...bots].reverse(), true));
  assert.match(screenHash(resolved), /primary.*\/settings\/routines$/);
  assert.equal(parentScreen(resolved)?.kind, 'chat');
  assert.deepEqual(resolveScreen(resolved, [], true), { kind: 'bots' });
  assert.deepEqual(resolveScreen(route, [{ id: 'room', name: 'Room', kind: 'room' }], true), { kind: 'bots' });
});

test('rout-12: history uses elapsed ages for 24 hours then a calendar date and local clock', () => {
  process.env.TZ = 'UTC';
  const now = Date.parse('2026-12-07T15:30:00Z'), hour = 3600_000;
  assert.equal(routineHistoryTime(now, now), 'Just now');
  assert.equal(routineHistoryTime(now - 60_000, now), '1m ago');
  assert.equal(routineHistoryTime(now - 19 * hour, now), '19h ago');
  assert.equal(routineHistoryTime(now - 24 * hour, now), 'Yesterday 15:30');
  assert.equal(routineHistoryTime(now - 25 * hour, now), 'Yesterday 14:30');
  assert.equal(routineHistoryTime(now - 48 * hour, now), 'Dec 5, 2026 15:30');
  assert.equal(routineHistoryTime(Date.parse('2025-12-07T00:00:00Z'), now), 'Dec 7, 2025 00:00');
  assert.equal(routineHistoryTime(now + hour, now), 'Dec 7, 2026 16:30');
  // Calendar yesterday across a 25-hour DST day must not become two days ago.
  process.env.TZ = 'America/New_York';
  assert.equal(routineHistoryTime(Date.parse('2026-11-01T04:30:00Z'), Date.parse('2026-11-02T05:15:00Z')), 'Yesterday 00:30');
});
