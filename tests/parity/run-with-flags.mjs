// Run the existing npm suite in a clean flag environment; no imports that initialize the product/database.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const [mode, output] = process.argv.slice(2);
assert.ok(['all-flags', 'defaults', 'all-off', 'log'].includes(mode), 'Usage: node tests/parity/run-with-flags.mjs <defaults|all-flags|all-off|log> [results.json]');
const inventory = JSON.parse(fs.readFileSync(new URL('../../server/src/lib/flag-metadata.json', import.meta.url), 'utf8'));
const flags = [...inventory.productFlags, ...inventory.stopGateKinds, inventory.boot].map(row => row.feature);
assert.equal(new Set(flags).size, flags.length, 'flag inventory must be unique');
const env = { ...process.env };
// A forcing preload would make defaults silently mean all-on in fixture children.
if (env.NODE_OPTIONS?.includes('with-all-flags.cjs')) delete env.NODE_OPTIONS;
for (const key of Object.keys(env)) if (key.startsWith('SWARM_FLAG_')) delete env[key];
if (mode !== 'defaults') for (const flag of flags) env[`SWARM_FLAG_${flag.toUpperCase()}`] = mode === 'all-flags' ? 'on' : mode === 'all-off' ? 'off' : 'log';
if (output) env.PARITY_RESULTS = output;
console.log(JSON.stringify({ mode, flags: mode !== 'defaults' ? flags : 'coded defaults', output: env.PARITY_RESULTS ?? 'tests/parity/results/swarm.json' }));
const result = spawnSync('npm', ['run', 'test:parity'], { env, stdio: 'inherit' });
if (result.error) throw result.error;
if (result.status === 0 && ['defaults', 'all-flags'].includes(mode)) {
  const scored = JSON.parse(fs.readFileSync(env.PARITY_RESULTS ?? 'tests/parity/results/swarm.json', 'utf8'));
  assert.equal(scored.scenarios.length, 36, 'activation requires the unchanged 36-scenario cohort');
  assert.ok(scored.mean >= 0.99, 'activation must retain the previous 0.99 mean');
  assert.ok(scored.scenarios.every(row => row.no_duplicate === null || row.no_duplicate === 1), 'activation forbids duplicate external effects');
}
process.exit(result.status ?? 1);
