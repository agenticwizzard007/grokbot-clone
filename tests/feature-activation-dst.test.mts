import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scheduleSlotsBetween, validateRoutineSchedule, normalizeSchedule, isElapsedSchedule } from '../server/src/lib/schedule-time.js';
const t = (s: string) => Date.parse(s);
for (const schedule of ['30 2 * * *', '0 30 2 * * *', '2026-03-29T02:30:00']) test(`spring gap maps to first valid instant: ${schedule}`, () => {
  const slots = scheduleSlotsBetween(schedule, 'Europe/Prague', t('2026-03-29T00:00:00Z'), t('2026-03-29T04:00:00Z'));
  assert.equal(slots?.count, 1); assert.equal(slots?.first, t('2026-03-29T01:00:00Z'));
});
for (const schedule of ['30 2 * * *', '0 30 2 * * *', '2026-10-25T02:30:00']) test(`autumn fold chooses the first instance once: ${schedule}`, () => {
  const slots = scheduleSlotsBetween(schedule, 'Europe/Prague', t('2026-10-24T23:00:00Z'), t('2026-10-25T04:00:00Z'));
  assert.equal(slots?.count, 1); assert.equal(slots?.first, t('2026-10-25T00:30:00Z'));
});
test('explicit ISO offsets retain the requested instant, including the second fold', () => {
  for (const schedule of ['2026-10-25T02:30:00+01:00', '2026-10-25T01:30:00Z']) {
    const slots = scheduleSlotsBetween(schedule, 'Europe/Prague', t('2026-10-24T23:00:00Z'), t('2026-10-25T04:00:00Z'));
    assert.equal(slots?.count, 1); assert.equal(slots?.first, t('2026-10-25T01:30:00Z'));
  }
});
for (const macro of ['@hourly', '@daily', '@midnight', '@weekly', '@monthly', '@yearly', '@annually']) test(`macro matches its accepted cron form across both transitions: ${macro}`, () => {
  for (const day of ['2026-03-29', '2026-10-25']) {
    const from = t(day + 'T00:00:00Z') - 86400000, to = from + 3 * 86400000;
    assert.deepEqual(scheduleSlotsBetween(macro, 'Europe/Prague', from, to), scheduleSlotsBetween(normalizeSchedule(macro), 'Europe/Prague', from, to));
  }
  assert.equal(isElapsedSchedule(macro), macro === '@hourly');
});
for (const schedule of ['@reboot', '@sometimes', '2026-03-29', '2026-03-29Tinvalid', '* * * * * * *']) test(`unsupported schedule rejected before save: ${schedule}`, () => {
  assert.throws(() => validateRoutineSchedule(schedule, 'Europe/Prague'));
});
