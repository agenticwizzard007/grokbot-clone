// A freshly started server process for tests/wait-kinds.test.mts (downtime across a restart, fake clock).
// argv: <scan time ms> <wall clock ms to start at>. Loads follow-ups the way the server does (routes and tools
// import it), then runs the start-up wait scan at the fake time and prints its result as JSON.
const [time, startAt] = process.argv.slice(2).map(Number);
const { db } = await import('../../server/src/db.js');
await import('../../server/src/db-config.js');
await import('../../server/src/accounts.js');
await import('../../server/src/agent/follow-ups.js');
const { scanWaits, configureWaitRuntime } = await import('../../server/src/agent/waits.js');
// The scan is under test: a fired job stays queued (a real restart starts queued jobs through recoverJobs).
configureWaitRuntime(() => {});
console.warn = () => {};
while (Date.now() < startAt) await new Promise(resolve => setTimeout(resolve, 2));
const result = await scanWaits(time);
process.stdout.write(JSON.stringify(result));
db.close();
