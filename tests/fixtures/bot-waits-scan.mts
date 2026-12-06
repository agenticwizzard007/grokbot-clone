// One scanWaits pass in its own process, for tests/bot-waits.test.mts (concurrent processes and restarts).
// argv: <scan time ms> <wall clock ms to start at>. Prints the scan result as JSON.
const [time, startAt] = process.argv.slice(2).map(Number);
const { db } = await import('../../server/src/db.js');
await import('../../server/src/db-config.js');
const { scanWaits, registerWaitKind } = await import('../../server/src/agent/waits.js');
// A time wait whose check takes 300 ms: every overlapping process reads the row as due before any fires, so only
// the status guard in the fire transaction keeps it to one fire.
registerWaitKind<{ at: number }>('test_slow_time', {
  parse: (spec: any) => ({ at: Number(spec?.at) }),
  firstCheckAt: spec => spec.at,
  check: async (spec, ctx) => { await new Promise(resolve => setTimeout(resolve, 300)); return ctx.now >= spec.at ? { fire: true } : { fire: false, nextCheckAt: spec.at }; },
});
console.warn = () => {};
while (Date.now() < startAt) await new Promise(resolve => setTimeout(resolve, 2));
const result = await scanWaits(time);
process.stdout.write(JSON.stringify(result));
db.close();
