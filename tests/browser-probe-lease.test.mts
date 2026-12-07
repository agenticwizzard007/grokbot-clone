// node --import tsx --test tests/browser-probe-lease.test.mts
// Probe leases keep a test VM awake only when well formed, and never for more than an hour per run.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { browserProbeActive, probeLease, PROBE_LEASE_MS, PROBE_MAX_MS } from '../server/src/computers/browser-probe-lease.js';

test('only a well-formed, private, bounded lease keeps a VM awake', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-probe-lease-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dbPath = path.join(root, 'app.db'), dir = path.join(root, 'browser-latency-probes'), file = path.join(dir, 'probe-user.json');
  fs.mkdirSync(dir, { mode: 0o700 });
  const at = Date.now();
  const write = (lease: unknown, mode = 0o600) => { fs.rmSync(file, { force: true }); fs.writeFileSync(file, JSON.stringify(lease), { mode }); fs.chmodSync(file, mode); };
  const good = { runId: randomUUID(), mode: 'isolated', startedAt: at - 5 * 60_000, expiresAt: at + PROBE_LEASE_MS };

  write(good);
  assert.deepEqual(probeLease(dbPath, 'probe-user', at), good);
  assert.equal(browserProbeActive(dbPath, 'probe-user', at), true);
  assert.equal(browserProbeActive(dbPath, 'probe-user', at, 'isolated'), true);
  assert.equal(browserProbeActive(dbPath, 'probe-user', at, 'live'), false, 'the mode filter is applied');
  assert.equal(browserProbeActive(dbPath, 'another-user', at), false);

  const rejected: [string, unknown, number?][] = [
    ['an unknown mode', { ...good, mode: 'debug' }],
    ['a missing mode', { ...good, mode: undefined }],
    ['a run id that is not a UUID', { ...good, runId: 'anything' }],
    ['an expiry further ahead than one lease period', { ...good, expiresAt: at + PROBE_LEASE_MS + 2 * 60_000 }],
    ['an expired lease', { ...good, expiresAt: at - 1 }],
    ['a lease without a fixed start time', { ...good, startedAt: undefined }],
    ['a run older than the total cap, even when just renewed', { ...good, startedAt: at - PROBE_MAX_MS - 1 }],
    ['a start time in the future', { ...good, startedAt: at + 10 * 60_000 }],
    ['a lease readable by other users', good, 0o644],
  ];
  for (const [why, lease, mode] of rejected) {
    write(lease, mode);
    assert.equal(browserProbeActive(dbPath, 'probe-user', at), false, why);
  }

  // A symlink planted in the lease directory is not a lease, even when its target is well formed.
  fs.rmSync(file, { force: true });
  const target = path.join(root, 'elsewhere.json');
  fs.writeFileSync(target, JSON.stringify(good), { mode: 0o600 });
  fs.symlinkSync(target, file);
  assert.equal(browserProbeActive(dbPath, 'probe-user', at), false, 'a symlink');
});
