// Optional offline evidence reproduction, never part of npm run test:parity.
// Supply a local checkout at the baseline pin, with that checkout's pinned Croner installed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const baseline = JSON.parse(fs.readFileSync(new URL('./duskbot-baseline.json', import.meta.url), 'utf8'));
assert.ok(process.argv[2], 'Usage: node --import tsx tests/parity/probe-duskbot.mts <pinned-duskbot-checkout>');
const root = path.resolve(process.argv[2]);
assert.equal(execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), baseline.revision);
const require = createRequire(path.join(root, 'package.json'));
assert.equal(require('croner/package.json').version, '10.0.1', 'use DuskBot\'s lockfile dependency, not Swarm\'s Croner');
const source = (file: string) => import(pathToFileURL(path.join(root, file)).href);
const { nextCronRuns } = await source('shared/routine-schedule.ts');
const actual: Record<string, string[]> = {};
for (const [id, start, end, expected] of [
  ['P33', '2026-03-08T06:14:00Z', '2026-03-08T07:16:00Z', ['2026-03-08T06:15:00.000Z', '2026-03-08T07:15:00.000Z']],
  ['P34', '2026-11-01T05:14:00Z', '2026-11-01T08:16:00Z', ['2026-11-01T05:15:00.000Z', '2026-11-01T07:15:00.000Z', '2026-11-01T08:15:00.000Z']],
] as const) {
  let cursor = Date.parse(start);
  const seen: string[] = [];
  for (let n = 0; n < 10; n++) {
    const [at] = nextCronRuns({ type: 'cron', expression: '15 1,2,3 * * *', timeZone: 'America/New_York' }, cursor, 1);
    if (at > Date.parse(end)) break;
    assert.ok(at > cursor);
    seen.push(new Date(at).toISOString()); cursor = at;
  }
  assert.deepEqual(seen, expected);
  actual[id] = seen;
}
const { TurnGates } = await source('server/turn-stop-gates.ts');
const { announcesStep } = await source('server/announce.ts');
const gate = (reply: string) => {
  const turn = new TurnGates(); turn.mount(['trigger', 'wait_until', 'background_job']);
  return { note: turn.gate(reply), announced: announcesStep(reply) };
};
// These exact entries are in the shared 60-reply corpus. One counterexample suffices to disprove each binary dimension.
const miss = "I'll compare against the page directly once my browser is available.";
const benign = "> I'll check back tomorrow\nThat line in your draft sounds friendly. I would keep it.";
assert.deepEqual(gate(miss), { note: null, announced: false });
assert.match(gate(benign).note, /promises to do something later/);
console.log(JSON.stringify({ revision: baseline.revision, croner: '10.0.1', ...actual,
  P36: { missedPromise: miss, falseAlarm: benign, note: gate(benign).note } }, null, 2));
