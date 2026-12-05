import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { macApi, newSubmissionId } from '../web/src/lib/macApi.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

/** Stub fetch with a scripted list of responses (Error = network failure) and record each POST /runs body. */
function script(responses: (Response | Error)[]) {
  const bodies: any[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    const next = responses.shift();
    if (!next || next instanceof Error) throw next ?? new Error('no more responses');
    return next;
  }) as typeof fetch;
  return bodies;
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('submission IDs match the server format and differ per tap', () => {
  const a = newSubmissionId(), b = newSubmissionId();
  assert.match(a, /^[A-Za-z0-9_-]{1,128}$/);
  assert.notEqual(a, b);
});

test('one Start tap sends one submission ID and reuses it on every retry', async () => {
  const bodies = script([new TypeError('Failed to fetch'), json(503, { error: 'busy' }), json(200, { ok: true, replayed: true })]);
  const result = await macApi.startRun('bot-a', 'Open Notes');
  assert.equal(result.replayed, true);
  assert.equal(bodies.length, 3);
  assert.ok(bodies.every(b => b.submissionId === bodies[0].submissionId && b.botId === 'bot-a' && b.text === 'Open Notes'));

  const next = script([json(200, { ok: true, replayed: false })]);
  await macApi.startRun('bot-a', 'Open Notes');
  assert.notEqual(next[0].submissionId, bodies[0].submissionId, 'a new tap is a new task');
});

test('client errors are not retried', async () => {
  for (const [status, code] of [[409, 'submission_conflict'], [403, 'device_revoked'], [400, 'invalid_submission']] as const) {
    const bodies = script([json(status, { error: 'no', code })]);
    await assert.rejects(macApi.startRun('bot-a', 'x'), (e: any) => e.macCode === code);
    assert.equal(bodies.length, 1, code);
  }
});
