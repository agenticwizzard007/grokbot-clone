// Display numbers for Bot screens. A shared host's session manager owns the low numbers (its seats :2, :10 to :20
// and so on) and ends any X server it finds on a seat's number when that seat comes back, so Bot screens use 100
// to 299, starting at a random number, and never a number that already has an X socket or lock file.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pickDisplay, DISPLAY_RANGE } from '../swarm-companion.mjs';

test('the default range is 100 to 299, clear of the numbers desktops and seats use', () => {
  assert.deepEqual(DISPLAY_RANGE, { from: 100, to: 299 });
});

test('a picked number is always in the range and never one that is taken, from any random start', () => {
  const taken = new Set([100, 101, 150, 151, 152, 298, 299]);
  for (let i = 0; i <= 200; i++) {
    const n = pickDisplay({ random: () => i / 201, isTaken: (d) => taken.has(d) });
    assert.ok(n >= 100 && n <= 299, `picked ${n}`);
    assert.ok(!taken.has(n), `picked taken ${n}`);
  }
});

test('the start is random and the search wraps around the end of the range', () => {
  const picks = new Set(Array.from({ length: 50 }, (_, i) => pickDisplay({ random: () => i / 50, isTaken: () => false })));
  assert.ok(picks.size > 40, `starts spread over the range (${picks.size} distinct)`);
  // Starting at 299, which is taken, the next free number is 100.
  assert.equal(pickDisplay({ random: () => 0.9999, isTaken: (d) => d === 299 }), 100);
  assert.equal(pickDisplay({ from: 100, to: 102, random: () => 0.5, isTaken: (d) => d !== 100 }), 100);
});

test('every number taken: no display, so the caller fails clearly', () => {
  assert.equal(pickDisplay({ from: 100, to: 104, random: () => 0.3, isTaken: () => true }), null);
});
