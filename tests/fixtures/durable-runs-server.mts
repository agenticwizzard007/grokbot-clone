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
mock.getter(computers, 'capabilities', () => ({ browser: true, screenshot: true, keyboard: true, mouse: true }));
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
  if (lastUser.includes('queued-message')) output = [message('Queued message completed.')];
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
mock.method(toolMap.get('computer_screenshot')!, 'impl', async () => {
  record('screenshot-capture');
  return { output: [{ type: 'input_text', text: 'Current screen: receipt visible' }, { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=' }], summary: 'Screen captured' };
});

await import('../../server/src/index.js');
initDurableJobs();

(await import('../../server/src/routines.js')).initRoutines(enqueue);
