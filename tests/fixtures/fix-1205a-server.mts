// Local fixture for the FIX-A chat runtime UI test (tests/fix-1205a-ui.mjs): the real API routes,
// agent loop, SSE hub and activity store, with a scripted local model that streams slowly, a fake
// Composio client (a no-login toolkit and one whose sign-in start fails) and controls that add
// connect cards, a background job that reaches its time limit, and MCP steps. No network access.
import http from 'node:http';
import { mock } from 'node:test';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { BadRequestError } from '@composio/client';

const MODEL_PORT = Number(process.env.FIXTURE_MODEL_PORT);
const MODEL_DELAY = Number(process.env.FIXTURE_MODEL_DELAY_MS ?? 700);
const DELTA_DELAY = Number(process.env.FIXTURE_DELTA_DELAY_MS ?? 160);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// ---------- network: only local servers and a stubbed Composio catalog ----------
const realFetch = globalThis.fetch;
const catalog = [
  { slug: 'hackernews', name: 'Hacker News', no_auth: true, composio_managed_auth_schemes: [], meta: { categories: [{ name: 'News' }], description: 'Read Hacker News stories.' } },
  { slug: 'trello', name: 'Trello', no_auth: false, composio_managed_auth_schemes: ['OAUTH1'], meta: { categories: [{ name: 'Productivity' }], description: 'Boards and cards.' } },
];
mock.method(globalThis, 'fetch', async (input: any, init?: any) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return realFetch(input, init);
  if (url.hostname === 'backend.composio.dev' && url.pathname === '/api/v3.1/toolkits') return Response.json({ items: catalog, next_cursor: null });
  if (url.hostname.endsWith('composio.dev')) return Response.json({ items: [], next_cursor: null });
  throw new Error(`External requests are disabled in the FIX-A fixture: ${url.origin}`);
});

// ---------- fake Composio: no accounts; starting a Trello sign-in fails with a provider 4xx ----------
const { composio } = await import('../../server/src/composio.js');
const client = composio();
export const authorizeCalls: string[] = [];
mock.method(client.connectedAccounts, 'list', async () => ({ items: [], nextCursor: null }));
mock.method(client, 'create', async (userId: string) => ({ sessionId: `fixture-session-${userId}`, authorize: async (toolkit: string) => {
  authorizeCalls.push(toolkit);
  throw new BadRequestError(400, { error: { slug: 'Auth_Config_NotFound', code: 302, message: 'No auth config for this toolkit in project pr_fixture (key ak_fixture)' } }, undefined, new Headers());
} }));
mock.method(client, 'use', async () => { throw Object.assign(new Error('gone'), { status: 404 }); });

// ---------- scripted local model (Responses API) ----------
type Step = { tool: string; args: Record<string, unknown> } | { say: string };
const RUN_REPLY = 'All seven checks are done. Your routines, helpers and triggers are listed in the run log, and I added a task to review them on Friday. Nothing needs your attention right now.';
const STREAM_REPLY = 'Here is a short summary of the release notes. The new build streams replies while they are written, so you can start reading right away. Long answers no longer appear all at once after a wait, and the page stays still while the text grows below.';
function script(text: string): Step[] {
  if (/run log demo/i.test(text)) return [
    { tool: 'list_routines', args: {} },
    { tool: 'list_subagents', args: {} },
    { tool: 'list_event_triggers', args: { toolkit: 'github' } },
    { tool: 'create_task', args: { title: 'Review routines on Friday' } },
    { tool: 'list_routines', args: {} },
    { tool: 'list_subagents', args: {} },
    { tool: 'list_routines', args: {} },
    { say: RUN_REPLY },
  ];
  if (/stream demo/i.test(text)) return [{ say: STREAM_REPLY }];
  return [{ say: 'Done.' }];
}
let n = 0;
const id = (prefix: string) => `${prefix}_fixture${++n}`;
const userText = (item: any): string => typeof item.content === 'string' ? item.content : (item.content ?? []).map((part: any) => part.text ?? '').join(' ');
http.createServer((req, res) => {
  let raw = '';
  req.on('data', chunk => { raw += chunk; });
  req.on('end', async () => {
    const json = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'GET' && req.url?.startsWith('/v1/models')) return json(200, { object: 'list', data: [{ id: 'openai/gpt-4.1', object: 'model' }] });
    if (req.method !== 'POST' || !req.url?.startsWith('/v1/responses') || req.url.includes('compact')) return json(404, { error: { message: 'not mocked' } });
    const body = JSON.parse(raw || '{}');
    const input: any[] = Array.isArray(body.input) ? body.input : [];
    const foreground = Array.isArray(body.tools) && body.tools.length > 0 && !body.text?.format?.schema;
    let step: Step;
    if (!foreground) step = { say: body.text?.format?.schema ? '{}' : 'Noted.' };
    else {
      const last = input.findLastIndex(item => item.role === 'user');
      const text = last >= 0 ? userText(input[last]) : '';
      const done = input.slice(last + 1).filter(item => item.type === 'function_call_output').length;
      const steps = script(text);
      step = steps[Math.min(done, steps.length - 1)];
      await sleep(MODEL_DELAY);
    }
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
    if ('say' in step) for (let i = 0; i < step.say.length; i += 14) {
      ev('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: step.say.slice(i, i + 14) });
      if (foreground && step.say.length > 40) await sleep(DELTA_DELAY);
    }
    ev('response.output_item.done', { output_index: 0, item });
    ev('response.completed', { response });
    res.end();
  });
}).listen(MODEL_PORT, '127.0.0.1');

// ---------- app: the full server, as deployed ----------
await import('../../server/src/index.js');
const { db } = await import('../../server/src/db.js');
const { appendRow } = await import('../../server/src/store.js');
const { computers } = await import('../../server/src/computers/index.js');
const { startComputerJob, pollComputerJob, jobView } = await import('../../server/src/computers/jobs.js');
const { sealPrivate } = await import('../../server/src/security/secrets.js');
const { mcpToolName } = await import('../../server/src/mcp/store.js');
const { forgetMcpLabels } = await import('../../server/src/mcp/labels.js');
const { activityFor } = await import('../../server/src/agent/tools.js');
const { withUsage } = await import('../../server/src/usage-context.js');
const ownerOf = (botId: string) => (db.prepare('SELECT user_id FROM bots WHERE id=?').get(botId) as { user_id: string }).user_id;

const control = new Hono();
/** Two connect cards like the live report: a no-login app and an app whose sign-in start fails. */
control.post('/connect-cards', async c => {
  const { botId } = await c.req.json();
  appendRow(botId, 'message', { type: 'message', role: 'user', text: 'What is on the Hacker News front page, and what is on my Trello board?' });
  const hn = appendRow(botId, 'card', { type: 'card', card: 'connect', toolkit: 'hackernews', toolkitName: 'Hacker News', noAuth: true, reason: 'Hacker News needs no login. Connect it so I can read the front page.', status: 'pending' });
  const trello = appendRow(botId, 'card', { type: 'card', card: 'connect', toolkit: 'trello', toolkitName: 'Trello', reason: 'Connect Trello so I can read your boards.', status: 'pending' });
  return c.json({ hn: hn.seq, trello: trello.seq });
});
/** Earlier turns, so the chat scrolls like an account in use (the live report had history). */
control.post('/seed-history', async c => {
  const { botId } = await c.req.json();
  const turns = [
    ['What is on my calendar tomorrow?', 'You have a design review at 10 AM and a call with the vendor at 2 PM. The afternoon is otherwise free.'],
    ['Draft a short note to the team about the release.', 'Here is a draft: The release is on track for Thursday. Please finish reviews by Wednesday noon so there is time for a final check.'],
    ['Which tasks are still open?', 'Three tasks are open: update the pricing page, review the onboarding copy and check the weekly report.'],
    ['Summarize yesterday in two lines.', 'You closed four tasks and sent the release note. Two reviews are still waiting for feedback.'],
    ['Remind me what the vendor asked for.', 'They asked for the updated contract and the delivery dates for the next quarter.'],
  ];
  for (const [question, answer] of turns) {
    appendRow(botId, 'message', { type: 'message', role: 'user', text: question });
    appendRow(botId, 'message', { type: 'message', role: 'assistant', text: answer, jobId: `job_seed${Math.random().toString(36).slice(2, 10)}` });
  }
  return c.json({ ok: true });
});
control.get('/authorize-calls', c => c.json({ calls: authorizeCalls }));

/** A background job started with a 3 minute limit that reaches it (exit 124), through the real job code. */
control.post('/job-timeout', async c => {
  const { botId } = await c.req.json();
  const userId = ownerOf(botId);
  let state: Record<string, unknown> = { state: 'running', pid: 4242, startedAt: Date.now(), heartbeatAt: Date.now() };
  const screen = { job: async (method: string) => method === 'tail' ? { stdout: 'Serving HTTP on 0.0.0.0 port 8000\n', stderr: '' } : state };
  computers.screen = (async () => screen) as never;
  const job = await startComputerJob({ userId, botId }, { command: 'python3 -m http.server 8000 --directory chart', name: 'Serve bar chart locally', timeLimitMinutes: 3 });
  state = { state: 'failed', pid: 4242, exitCode: 124, startedAt: Date.now() - 180_000, finishedAt: Date.now(), heartbeatAt: Date.now() };
  const done = await pollComputerJob({ userId, botId }, job.id);
  return c.json({ id: job.id, status: jobView(done).status });
});

/** MCP steps of a finished run, labelled by the real activity code from a stored DeepWiki server. */
control.post('/mcp-steps', async c => {
  const { botId } = await c.req.json();
  const userId = ownerOf(botId);
  const serverId = `mcp_DeepWiki_${userId.replace(/[^A-Za-z0-9]/g, '').slice(-12)}`;
  if (!db.prepare('SELECT 1 FROM mcp_servers WHERE id=?').get(serverId)) {
    const config = { name: 'DeepWiki', transport: 'http', url: 'https://mcp.deepwiki.example/mcp', command: '', args: [], cwd: '', folders: [], bearerToken: '', headers: {}, env: {}, enabled: true, botIds: null };
    db.prepare('INSERT INTO mcp_servers(id,user_id,config,tools,created_at) VALUES (?,?,?,?,?)').run(serverId, userId, sealPrivate(userId, `mcp:${serverId}`, config),
      JSON.stringify([{ name: 'read_wiki_structure', description: 'Topics' }, { name: 'ask_wiki_question', description: 'Ask' }]), Date.now());
    forgetMcpLabels(userId);
  }
  const server = { id: serverId, revision: 1 } as never;
  const jobId = `job_mcpdemo${Date.now()}`;
  appendRow(botId, 'message', { type: 'message', role: 'user', text: 'How does the streaming code in this repository work? Use DeepWiki.' });
  withUsage({ userId, botId, kind: 'chat', jobId } as never, () => {
    for (const [tool, args, summary] of [['read_wiki_structure', { repoName: 'example/swarm' }, '12 topics'], ['ask_wiki_question', { repoName: 'example/swarm', question: 'How are replies streamed?' }, 'Answer received']] as const) {
      const name = mcpToolName(server, tool);
      appendRow(botId, 'tool-call', { type: 'tool-call', callId: `call_${tool}_${Date.now()}`, name, label: activityFor(name, args).label, args, status: 'done', summary, startedAt: Date.now() - 1800, completedAt: Date.now() - 400, jobId });
    }
    appendRow(botId, 'message', { type: 'message', role: 'assistant', text: 'Replies stream through the server event channel as drafts, and the saved message replaces the draft when the model finishes.', jobId });
  });
  return c.json({ ok: true });
});
serve({ fetch: control.fetch, port: Number(process.env.FIXTURE_CONTROL_PORT), hostname: '127.0.0.1' });
console.log('[fix-1205a fixture] ready');
