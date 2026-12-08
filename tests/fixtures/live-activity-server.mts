// Local fixture for live activity: the real API routes, agent loop, SSE hub and
// activity store, with a scripted local model endpoint and a fake Composio
// client (GitHub and Gmail). Tool calls are real calls through the agent loop;
// only the model and the app backends are local stand-ins. No network access.
import http from 'node:http';
import { mock } from 'node:test';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';

const MODEL_PORT = Number(process.env.FIXTURE_MODEL_PORT);
const MODEL_DELAY = Number(process.env.FIXTURE_MODEL_DELAY_MS ?? 900);
const APP_DELAY = Number(process.env.FIXTURE_APP_DELAY_MS ?? 1800);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// ---------- network: only the local model, everything else is refused ----------
const realFetch = globalThis.fetch;
mock.method(globalThis, 'fetch', async (input: any, init?: any) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return realFetch(input, init);
  if (url.hostname.endsWith('composio.dev')) return Response.json({ items: [], next_cursor: null });
  throw new Error(`External requests are disabled in the live activity fixture: ${url.origin}`);
});

// ---------- fake connected apps ----------
const { composio } = await import('../../server/src/composio.js');
const client = composio();
const tool = (toolkit: string, slug: string, readOnly = true) => ({ slug, name: slug, description: slug.toLowerCase().replace(/_/g, ' '), toolkit: { slug: toolkit }, version: '20261201_00', tags: readOnly ? ['readOnlyHint'] : ['createHint'], inputParameters: { type: 'object', additionalProperties: true } });
const tools = [
  tool('github', 'GITHUB_LIST_PULL_REQUESTS'), tool('github', 'GITHUB_GET_A_PULL_REQUEST'), tool('gmail', 'GMAIL_FETCH_EMAILS'),
];
const accounts = ['github', 'gmail'].map(toolkit => ({ id: `fixture-${toolkit}`, toolkit: { slug: toolkit }, status: 'ACTIVE', isDisabled: false, createdAt: '2026-11-01T00:00:00Z', data: { email: 'fixture@example.test' } }));
mock.method(client.connectedAccounts, 'list', async () => ({ items: accounts }));
mock.method(client.connectedAccounts, 'get', async (id: string) => accounts.find(a => a.id === id));
mock.method(client.tools, 'getRawComposioToolBySlug', async (slug: string) => tools.find(t => t.slug === slug));
mock.method(client.tools, 'getRawComposioTools', async (query: any) => tools.filter(t => query.toolkits.includes(t.toolkit.slug)));
mock.method(client.toolkits, 'get', async () => ({}));
mock.method(client.tools, 'proxyExecute', async () => ({ status: 200, data: { email: 'fixture@example.test' } }));
const APP_RESULTS: Record<string, unknown> = {
  GITHUB_LIST_PULL_REQUESTS: { pull_requests: [
    { number: 41, title: 'Add live activity stream', state: 'open', user: 'release-bot', head: 'live-activity', checks: 'passing', url: 'https://github.example.test/swarm-fixtures/demo/pull/41' },
    { number: 42, title: 'Fix sidebar status', state: 'open', user: 'qa-bot', head: 'sidebar-status', checks: 'pending', url: 'https://github.example.test/swarm-fixtures/demo/pull/42' },
  ], total_count: 2, request_headers: { authorization: 'Bearer ghp_FIXTUREabcdefghijklmnopqrstuvwxyz12' } },
  GITHUB_GET_A_PULL_REQUEST: { number: 41, title: 'Add live activity stream', mergeable: true, additions: 412, deletions: 37, changed_files: 14, body: 'Streams tool calls as they happen. '.repeat(40) },
  GMAIL_FETCH_EMAILS: { messages: [{ from: 'ci@example.test', subject: 'Build 812 passed', snippet: 'All 214 checks passed for live-activity.' }], resultSizeEstimate: 1 },
};
mock.method(client.tools, 'execute', async (slug: string) => {
  await sleep(APP_DELAY);
  return { successful: true, data: APP_RESULTS[slug] ?? { ok: true } };
});

// ---------- scripted local model (Responses API) ----------
type Step = { tool: string; args: Record<string, unknown> } | { say: string } | { fail: string } | { hang: true };
const BRAND = `http://brand.fixture.test:${process.env.FIXTURE_BRAND_PORT}`;
export const seenOutputs: string[] = [];
const pr = { owner: 'swarm-fixtures', repo: 'demo' };
function script(text: string): Step[] {
  if (/pull requests/i.test(text)) return [
    { tool: 'SWARM_APPS_SEARCH', args: { toolkit: 'github', query: 'list pull requests' } },
    { tool: 'SWARM_APPS_EXECUTE', args: { connectionId: 'fixture-github', revision: 1, tool_slug: 'GITHUB_LIST_PULL_REQUESTS', arguments: { ...pr, state: 'open', per_page: 10, access_token: 'ghp_FIXTUREabcdefghijklmnopqrstuvwxyz12' } } },
    { tool: 'SWARM_APPS_EXECUTE', args: { connectionId: 'fixture-github', revision: 1, tool_slug: 'GITHUB_GET_A_PULL_REQUEST', arguments: { ...pr, pull_number: 41 } } },
    { tool: 'shell', args: { command: 'gh pr checks 41 --repo swarm-fixtures/demo' } },
    { tool: 'update_task', args: { task_id: 'release-review', state: 'working', note: 'Checking open pull requests' } },
    { tool: 'SWARM_APPS_EXECUTE', args: { connectionId: 'fixture-gmail', revision: 1, tool_slug: 'GMAIL_FETCH_EMAILS', arguments: { query: 'from:ci@example.test', max_results: 3 } } },
    { say: 'Two pull requests are open in swarm-fixtures/demo: #41 Add live activity stream (checks passing, build 812 passed) and #42 Fix sidebar status (checks pending). I could not run the checks command myself because no computer is connected, so these statuses come from GitHub and the CI email.' },
  ];
  // Owner report t187u: the computer is not connected, the run must take another route.
  if (/animated .*logo|banner/i.test(text)) return [
    { tool: 'open_browser', args: { url: `${BRAND}/` } },
    { tool: 'fetch_url', args: { url: `${BRAND}/` } },
    { tool: 'download_file', args: { url: `${BRAND}/logo.svg`, filename: 'brand-logo.svg' } },
    { say: 'I could not open a browser because no computer is connected, so I read the page and downloaded the logo from the server instead. brand-logo.svg is in Artifacts, ready for the animated banner.' },
  ];
  // A run whose model stops answering after a failed step (the 30 minute hang).
  // The checkpoint is a continuation of that script, not a fresh request for its first tool.
  if (text.startsWith('You were paused by an app update after step ') && /Original request:.*stall/i.test(text)) return [{ hang: true }];
  if (/stall/i.test(text)) return [{ tool: 'open_browser', args: { url: `${BRAND}/` } }, { hang: true }];
  if (/what can the qa bot do/i.test(text)) return [{ say: 'QA Test Bot reviews each release candidate. It runs the regression checklist, files an issue for each failure and posts a pass or fail summary here.' }];
  if (/check first/i.test(text)) return [{ say: 'Start with sign in and checkout. Those two flows changed most in the last release.' }];
  if (/report results/i.test(text)) return [{ say: 'After each run it posts a short summary in this chat with links to any new issues.' }];
  if (/fail this run/i.test(text)) return [{ fail: 'Upstream model refused the request. Authorization: Bearer sk-FIXTUREabcdefghijklmnopqrst' }];
  return [{ say: 'Done.' }];
}
let n = 0;
const id = (prefix: string) => `${prefix}_fixture${++n}`;
function userText(item: any): string {
  return typeof item.content === 'string' ? item.content : (item.content ?? []).map((part: any) => part.text ?? '').join(' ');
}
http.createServer((req, res) => {
  let raw = '';
  req.on('data', chunk => { raw += chunk; });
  req.on('end', async () => {
    const json = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'GET' && req.url?.startsWith('/v1/models')) return json(200, { object: 'list', data: [{ id: 'openai/gpt-4.1', object: 'model' }] });
    if (req.method !== 'POST' || !req.url?.startsWith('/v1/responses') || req.url.includes('compact')) return json(404, { error: { message: 'not mocked' } });
    const body = JSON.parse(raw || '{}');
    const input: any[] = Array.isArray(body.input) ? body.input : [];
    // Background requests (titles, memory, structured output) get a short neutral answer.
    const foreground = Array.isArray(body.tools) && body.tools.length > 0 && !body.text?.format?.schema;
    let step: Step;
    if (!foreground) step = { say: body.text?.format?.schema ? '{}' : 'Noted.' };
    else {
      const last = input.findLastIndex(item => item.role === 'user');
      const text = last >= 0 ? userText(input[last]) : '';
      const done = input.slice(last + 1).filter(item => item.type === 'function_call_output').length;
      const outputs = input.slice(last + 1).filter(item => item.type === 'function_call_output');
      if (outputs.length) seenOutputs.push(String(typeof outputs.at(-1).output === 'string' ? outputs.at(-1).output : JSON.stringify(outputs.at(-1).output)));
      const steps = script(text);
      step = steps[Math.min(done, steps.length - 1)];
      await sleep(MODEL_DELAY);
    }
    if ('fail' in step) return json(400, { error: { message: step.fail, type: 'invalid_request_error' } });
    if ('hang' in step) return; // never answers; the run watchdog must end the run
    const item = 'say' in step
      ? { type: 'message', id: id('msg'), role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: step.say, annotations: [] }] }
      : { type: 'function_call', id: id('fc'), call_id: id('call'), name: step.tool, arguments: JSON.stringify(step.args), status: 'completed' };
    const response = { id: id('resp'), object: 'response', created_at: Math.floor(Date.now() / 1000), model: body.model, status: 'completed', output: [item], usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 } };
    if (!body.stream) return json(200, response);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    let seq = 0;
    const ev = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq++, ...data })}\n\n`);
    ev('response.created', { response: { ...response, status: 'in_progress', output: [] } });
    ev('response.output_item.added', { output_index: 0, item: 'say' in step ? { ...item, content: [], status: 'in_progress' } : item });
    if ('say' in step) for (let i = 0; i < step.say.length; i += 24) ev('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: step.say.slice(i, i + 24) });
    ev('response.output_item.done', { output_index: 0, item });
    ev('response.completed', { response });
    res.end();
  });
}).listen(MODEL_PORT, '127.0.0.1');

// ---------- a public brand site, reached through the server-side fetch ----------
const LOGO = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><title>Brand logo</title><circle cx="32" cy="32" r="28" fill="#111"/></svg>';
http.createServer((req, res) => {
  if (req.url === '/logo.svg') { res.writeHead(200, { 'content-type': 'image/svg+xml' }); return res.end(LOGO); }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><html><head><title>Brand fixture</title><link rel="icon" href="/logo.svg"></head><body><img class="logo" src="/logo.svg" alt="Brand logo"><h1>Brand fixture</h1><p>Public page for the server-side fetch fallback.</p></body></html>');
}).listen(Number(process.env.FIXTURE_BRAND_PORT), '127.0.0.1');

// ---------- app: the full server, as deployed ----------
await import('../../server/src/index.js');
const { db } = await import('../../server/src/db.js');
const { appendRow } = await import('../../server/src/store.js');
/** Fixture controls on their own local port, never part of the app. */
const control = new Hono();
/** A coworker named QA Test Bot, prepared by the primary Bot and ready for review. */
control.post('/qa-setup', async c => {
  const { botId } = await c.req.json();
  const owner = (db.prepare('SELECT user_id FROM bots WHERE id=?').get(botId) as { user_id: string }).user_id;
  const { createTeammate } = await import('../../server/src/agent/teammates.js');
  const { computers } = await import('../../server/src/computers/index.js');
  computers.screen = async () => { throw new Error('Fixture computer pending'); };
  const answer = appendRow(botId, 'message', { type: 'message', role: 'user', text: 'Prepare a QA Test Bot that reviews release candidates and reports here. No external actions.' });
  const result = await createTeammate({ creation_request_id: 'qa-test-bot', name: 'QA Test Bot', purpose: 'Review release candidates before they ship', responsibilities: ['Run the regression checklist on each release candidate'], out_of_scope: ['Deploying releases'], success_criteria: ['A pass or fail summary for every release candidate'], context_summary: 'Release candidates are announced in this chat.', action_boundaries: 'Report results in chat. Ask before filing issues in external systems.', handoff_notes: ['Report to the primary Bot'], workflows: [{ name: 'Release review', trigger: 'A release candidate is ready', steps: ['Run the checklist', 'Record failures'], output: 'A pass or fail summary' }], instructions: 'Be factual and brief.', source_message_seqs: [answer.seq] }, { userId: owner, botId, depth: 0, enqueueBotMessage: () => { throw new Error('No operational work during setup'); } } as never);
  return c.json(JSON.parse(result.output as string).bot);
});
/** What the model was told after each tool call (to check the computer fallback hint). */
control.get('/outputs', c => c.json({ outputs: seenOutputs }));
serve({ fetch: control.fetch, port: Number(process.env.FIXTURE_CONTROL_PORT), hostname: '127.0.0.1' });
console.log('[live-activity fixture] ready');
