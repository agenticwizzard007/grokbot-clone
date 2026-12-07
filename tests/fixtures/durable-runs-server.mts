// Local fixture: a file stands in for the VM, surviving death of the app process.
import fs from 'node:fs';
import { mock } from 'node:test';
const realFetch = globalThis.fetch;
mock.method(globalThis, 'fetch', async (input: any, init: any) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (['127.0.0.1', 'localhost'].includes(url.hostname)) return realFetch(input, init);
  if (url.hostname === 'backend.composio.dev') return Response.json({ items: [], next_cursor: null });
  if (url.hostname === 'openrouter.ai' && url.pathname.endsWith('/models')) return Response.json({ data: [] });
  throw new Error('Fixture refused external request.');
});
const { llmClient } = await import('../../server/src/lib/llm.js');
const { toolMap } = await import('../../server/src/agent/tools.js');
const { initDurableJobs, enqueue } = await import('../../server/src/agent/loop.js');
const { nativeToolHandler } = await import('../../server/src/cli/native-tools.js');
const { db } = await import('../../server/src/db.js');
const { computers } = await import('../../server/src/computers/index.js');
mock.getter(computers, 'capabilities', () => ({ browser: true, screenshot: true, keyboard: true, mouse: true, shell: true, jobs: true }));
const root = process.env.FIXTURE_DIR!;
const record = (text: string) => fs.appendFileSync(`${root}/dispatches`, `${text}\n`);
const call = (id: string, name: string, args: unknown) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) });
const message = (text: string) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] });
mock.method(llmClient(360_000).responses, 'create', async (body: any) => {
  const input = JSON.stringify(body.input);
  fs.appendFileSync(`${root}/model-inputs`, `${JSON.stringify(body.input)}\n`);
  const lastUser = JSON.stringify(body.input.findLast((i: any) => i.role === 'user' && !String(i.content).startsWith('[The person added while you worked:'))?.content);
  const resumed = lastUser.includes('You were paused by an app update');
  record('model');
  if (resumed && Array.isArray(body.input.at(-1)?.content) && body.input.at(-1).content.some((item: any) => item.type === 'input_image')) record('image-context');
  let output: any[];
  const longRun = input.includes('long-fixture');
  if (longRun && resumed) output = input.includes('long-final completed') ? [message('Long run finished once.')] : [call('l-final', 'browser_navigate', { url: 'https://fixture.test/long-final' })];
  else if (longRun) output = input.includes('long-22') ? [message('Long run finished early.')] : [
    call('l-1', 'tool_describe', { tool_name: 'shell' }), call('l-2', 'tool_search', { query: 'build tools' }),
    call('l-3', 'shell', { command: 'make build' }), call('l-4', 'tool_describe', { tool_name: 'computer_job_start' }),
    call('l-5', 'computer_job_start', { name: 'Build', command: 'npm run build' }),
    ...Array.from({ length: 16 }, (_, n) => call(`l-${n + 6}`, 'browser_navigate', { url: `https://fixture.test/long-${n + 6}` })),
    call('l-22', 'browser_click', { element: 'Record receipt', target: 'e1' }),
    call('l-23', 'browser_navigate', { url: 'https://fixture.test/long-23' })];
  else if (input.includes('wait-fixture')) output = resumed ? [message('Started the access wait again.')] : [call('w-1', 'wait_for_browser_access', { reason: 'Sign in to the fixture site.', checkpoint: 'Open the dashboard next.' })];
  else if (input.includes('repeat-fixture')) {
    const typed = (input.match(/Typed fixture text/g) ?? []).length;
    output = !resumed ? [call('r-1', 'browser_type', { element: 'Message', target: 'e2', text: 'Hello' }), call('r-2', 'browser_click', { element: 'Record receipt', target: 'e1' })]
      : typed >= 2 ? [message('Repeat confirmed.')] : [call(`r-again-${typed}`, 'browser_type', { element: 'Message', target: 'e2', text: 'Hello' })];
  }
  else if (lastUser.includes('queued-message')) output = [message('Queued message completed.')];
  else if (lastUser.includes('cap-fixture')) return (async function* () { record('generation'); await new Promise(() => {}); })();
  else if (resumed && input.includes('steer-final-fixture')) output = [message('The final summary includes the garden report.')];
  else if (resumed && input.includes('write-fixture')) output = [message('Please confirm whether the message was sent. I have not sent it again.')];
  else if (resumed && lastUser.includes('VERIFICATION PHASE') && !input.includes('Checkpoint action verified as')) {
    const unknown = (db.prepare("SELECT call_id FROM job_checkpoint_steps WHERE status='uncertain' AND tool='browser_click'").get() as any)?.call_id;
    output = unknown ? [call('verify-1', 'resolve_checkpoint', { call_id: unknown, outcome: 'completed', evidence: 'Fresh page snapshot shows the click receipt, action completed exactly once.' })] : [call('final-nav', 'browser_navigate', { url: 'https://fixture.test/step3' })];
  } else if (resumed && !input.includes('step3 completed')) output = [call('final-nav', 'browser_navigate', { url: 'https://fixture.test/step3' })];
  else if (input.includes('step3 completed')) output = [message('All three steps completed.')];
  else if (input.includes('write-fixture')) output = [call('write-nav', 'browser_navigate', { url: 'https://fixture.test/step1' }), call('write-1', 'send_to_bot', { bot_name: 'Fixture recipient', message: 'Fixture send' })];
  else output = [call('step-1', 'browser_navigate', { url: 'https://fixture.test/step1' }), call('step-2', 'browser_click', { element: 'Record receipt', target: 'e1' }), call('step-3', 'browser_navigate', { url: 'https://fixture.test/step3' })];
  return (async function* () {
    if (lastUser.includes('native-fixture') && !resumed && !input.includes('step3 completed')) {
      const owner = db.prepare("SELECT user_id FROM agent_jobs WHERE state='running' LIMIT 1").get() as any;
      const handler = nativeToolHandler(owner.user_id)!;
      await handler({ id: 'native-1', name: 'browser_navigate', arguments: { url: 'https://fixture.test/step1' } });
      await handler({ id: 'native-2', name: 'browser_click', arguments: { element: 'Record receipt', target: 'e1' } });
      await handler({ id: 'native-3', name: 'browser_navigate', arguments: { url: 'https://fixture.test/step3' } });
      output = [message('All three steps completed.')];
    }
    for (const item of output) yield { type: 'response.output_item.done', item };
    yield { type: 'response.completed', response: { output } };
  })();
});
mock.method(toolMap.get('browser_navigate')!, 'impl', async (args: any) => {
  const step = args.url.split('/').at(-1);
  record(step);
  if (step === 'step1' && fs.existsSync(`${root}/pause-first`)) {
    record('first-inflight');
    while (!fs.existsSync(`${root}/release-first`)) await new Promise(resolve => setTimeout(resolve, 20));
  }
  return { output: [{ type: 'input_text', text: `Page URL: ${args.url}\nPage title: Fixture ${step}\n${step} completed` }, { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=' }], summary: `${step} completed` };
});
mock.method(toolMap.get('browser_click')!, 'impl', async () => {
  record('click');
  fs.writeFileSync(`${root}/vm-state`, 'click receipt: completed exactly once');
  record('inflight');
  while (!fs.existsSync(`${root}/release`)) await new Promise(r => setTimeout(r, 20));
  return { output: 'Page URL: https://fixture.test/receipt\nPage title: Receipt\nClick completed', summary: 'Click completed' };
});
mock.method(toolMap.get('browser_snapshot')!, 'impl', async () => {
  record('capture');
  if (fs.existsSync(`${root}/capture-screen`)) throw new Error('Browser snapshot unavailable');
  return { output: `Page URL: https://fixture.test/receipt\nPage title: Receipt\nSnapshot: ${fs.readFileSync(`${root}/vm-state`, 'utf8')}`, summary: 'Current state captured' };
});
mock.method(toolMap.get('send_to_bot')!, 'impl', async () => {
  record('external-write'); record('inflight');
  await new Promise(() => {});
  return { output: 'Message sent' };
});
mock.method(toolMap.get('browser_type')!, 'impl', async () => {
  record('type');
  return { output: 'Typed fixture text', summary: 'Typed text' };
});
mock.method(toolMap.get('shell')!, 'impl', async (args: any) => {
  record(`shell:${args.command}`);
  return { output: 'make: not found\nexit code 127', isError: true, summary: 'make: not found (exit 127)' };
});
mock.method(toolMap.get('computer_job_start')!, 'impl', async (args: any, ctx: any) => {
  record('job-start');
  const time = Date.now();
  db.prepare("INSERT INTO computer_jobs(id,user_id,bot_id,agent_job_id,name,command,status,created_at,updated_at) VALUES ('job_longBuild',?,?,?,?,?,'running',?,?)")
    .run(ctx.userId, ctx.botId, ctx.jobId, args.name, args.command, time, time);
  // The follow-up the Bot set for this job (wait_until computer_job_done).
  db.prepare(`INSERT INTO bot_waits(id,user_id,bot_id,kind,spec,reason,origin_job_id,status,next_check_at,expires_at,created_at)
    VALUES ('wait_longBuild',?,?,'computer_job_done',?,'Report the build',?,'waiting',?,?,?)`).run(ctx.userId, ctx.botId, JSON.stringify({ jobId: 'job_longBuild' }), ctx.jobId, time + 3_600_000, time + 86_400_000, time);
  return { output: 'Started Build (job_id job_longBuild).', summary: 'Started Build' };
});
mock.method(toolMap.get('computer_job_poll')!, 'impl', async (args: any) => {
  record(`job-poll:${args.job_id}`);
  return { output: JSON.stringify({ job_id: args.job_id, status: 'succeeded', exit_code: 0, output_excerpt: 'build ok' }), summary: 'Build: succeeded' };
});
mock.method(toolMap.get('wait_for_browser_access')!, 'impl', async () => {
  record('access-wait');
  await new Promise(() => {});
  return { output: 'unreachable' };
});
mock.method(toolMap.get('computer_screenshot')!, 'impl', async () => {
  record('screenshot-capture');
  return { output: [{ type: 'input_text', text: 'Current screen: receipt visible' }, { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=' }], summary: 'Screen captured' };
});

await import('../../server/src/index.js');
initDurableJobs();

(await import('../../server/src/routines.js')).initRoutines(enqueue);
// Opt-in: the production proactive tick (routine occurrences), compressed from 60 s so a test can watch a slot come due.
if (process.env.FIXTURE_PROACTIVE_MS) {
  const { initProactive, tickProactive } = await import('../../server/src/proactive.js');
  initProactive(enqueue);
  setInterval(() => tickProactive(), Number(process.env.FIXTURE_PROACTIVE_MS)).unref();
}
