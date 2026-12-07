import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-teardown-'));
Object.assign(process.env, { DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'), SWARM_ROLE: 'standalone', NODE_ENV: 'test', SESSION_SECRET: 'flow-fixture', COMPUTER_PROVIDER: 'local', SWARM_NO_SCHEDULER: '1', INKBOX_TUNNEL: '0' });
const { db } = await import('../../server/src/db.js');
const { seedFlow } = await import('./seed.mjs');
const { userId } = seedFlow();
const { touchFlow, clearFlowTimers, recordFlowConnections } = await import('../../server/src/flow/cache.js');
const { hub } = await import('../../server/src/lib/hub.js');
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

test('cleared invalidations never fire', async () => {
  const events: unknown[] = []; const stop = hub.subscribe(userId, e => { if (e.type === 'flow') events.push(e); });
  recordFlowConnections(userId, [{ id: 'github', name: 'GitHub', attention: true }]); touchFlow('flow-rich');
  clearFlowTimers(); await wait(600); stop();
  assert.equal(events.length, 0);
});
// Regression: a debounced invalidation that outlived teardown threw "The database connection is not open".
test('a pending invalidation after the database closes is a no op, not an uncaught error', async () => {
  const errors: unknown[] = [], onError = (e: unknown) => errors.push(e);
  process.on('uncaughtException', onError);
  try {
    touchFlow('flow-rich'); db.close(); await wait(600);
    assert.deepEqual(errors, []);
  } finally { process.off('uncaughtException', onError); fs.rmSync(temp, { recursive: true, force: true }); }
});
