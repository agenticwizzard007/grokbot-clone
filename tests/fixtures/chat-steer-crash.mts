// Deliberately exit during the second tool, after the first tool consumed a steer.
import assert from 'node:assert/strict';
import { startFakeModel, call } from '../parity/fixtures/fake-model.mts';
const model = await startFakeModel();
process.env.DIRECT_BASE_URL = model.url;
const realFetch = globalThis.fetch;
globalThis.fetch = ((input: any, init: any) => {
  assert.equal(new URL(String(input?.url ?? input)).hostname, '127.0.0.1');
  return realFetch(input, init);
}) as typeof fetch;
const { db } = await import('../../server/src/db.js');
(await import('../../server/src/agent/subagents.js')).initSubagents();
(await import('../../server/src/agent/rooms.js')).initRooms();
await import('../../server/src/routes.js');
const { enqueue, settleAgentJobs } = await import('../../server/src/agent/loop.js');
const { toolMap } = await import('../../server/src/agent/tools.js');
const { insertSteer } = await import('../../server/src/agent/steer.js');
const { appendRow } = await import('../../server/src/store.js');
const botId = process.argv[2];
let calls = 0;
toolMap.get('save_file')!.impl = async (_args, ctx) => {
  if (++calls === 2) {
    assert.equal((db.prepare('SELECT status FROM turn_steers WHERE bot_id=?').get(botId) as any).status, 'applied');
    process.exit(73);
  }
  const text = 'Use the revised title after the crash.';
  const steerId = insertSteer(ctx.userId, botId, ctx.jobId!, text);
  appendRow(botId, 'message', { type: 'message', role: 'user', text, steerId });
  return { output: 'First result is durable.', summary: 'First result' };
};
model.use(() => ({ output: [call('save_file', { filename: 'first.txt', content: 'one' }, 'crash_first'),
  call('save_file', { filename: 'second.txt', content: 'two' }, 'crash_second')] }));
enqueue(botId, { type: 'user', text: 'Make two local files.' });
await settleAgentJobs();
throw new Error('The fixture did not reach the crash boundary.');
