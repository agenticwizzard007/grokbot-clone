// Both real drain processes read the same pending snapshot before either can admit it.
import fs from 'node:fs';
import path from 'node:path';
const [barrier, index, time, kind] = process.argv.slice(2);
const { db } = await import('../../server/src/db.js');
const { acceptJob } = await import('../../server/src/agent/jobs.js');
const notify = await import('../../server/src/computers/job-notify.js');
notify.configureJobNotify({ enqueue: (botId, trigger) => acceptJob(botId, trigger).id });
const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
const waitFor = (file: string) => {
  const deadline = Date.now() + 15_000;
  while (!fs.existsSync(file)) {
    if (Date.now() >= deadline) throw new Error('Drain barrier timed out');
    pause();
  }
};
fs.writeFileSync(path.join(barrier, `ready-${index}`), 'ready');
waitFor(path.join(barrier, `ready-${1 - Number(index)}`));
const prepare = db.prepare.bind(db);
let gated = false;
db.prepare = ((sql: string) => {
  const statement = prepare(sql);
  const target = kind === 'wake' ? sql.startsWith('SELECT job_id FROM computer_job_notify') : sql.startsWith('SELECT delivery_id, text FROM job_note_events');
  if (target && !gated) {
    const all = statement.all.bind(statement);
    statement.all = ((...args: unknown[]) => {
      const rows = all(...args);
      gated = true;
      fs.writeFileSync(path.join(barrier, `read-${index}`), 'read');
      waitFor(path.join(barrier, `read-${1 - Number(index)}`));
      return rows;
    }) as typeof statement.all;
  }
  return statement;
}) as typeof db.prepare;
await notify.drainJobNotes(Number(time));
if (!gated) throw new Error('No pending snapshot was read');
db.close();

process.exit(0);
