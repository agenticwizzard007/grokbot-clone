import fs from 'node:fs';
import { call, msg, startFakeModel } from '../parity/fixtures/fake-model.mts';
const model = await startFakeModel();
const fixture = JSON.parse(fs.readFileSync(process.env.PHONE_QA_FIXTURE_FILE!, 'utf8'));
Object.assign(process.env, { LLM_PROVIDER: 'direct', DIRECT_BASE_URL: model.url, DIRECT_API_KEY: 'fixture', DIRECT_MODEL: 'fixture',
  ROUTINE_MIN_INTERVAL_MIN: '0', ROUTINE_MAX_RUNS_PER_DAY: '0', ROUTINE_PAUSE_IF_USER_IDLE_DAYS: '0' });
model.use(body => ({ output: body.input?.at(-1)?.type === 'function_call_output'
  ? [msg('The helper request is ready for review.')]
  : [call('send_to_bot', { bot_id: fixture.helper.id, message: 'Review the local fixture.' })], delayMs: 300 }));
await import('../../server/src/index.js');
const { initRoutines } = await import('../../server/src/routines.js');
const { enqueue } = await import('../../server/src/agent/loop.js');
initRoutines(enqueue);
