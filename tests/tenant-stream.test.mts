// node --import tsx --test --test-concurrency=1 tests/tenant-stream.test.mts
// S29 / PAR-30: plan replies stream from tenant hosts. The real worker entrypoint runs behind the real
// supervisor on a private Unix socket, with only its companion runner replaced by a fake that writes a
// reply in five pieces 100 ms apart. With tenant_stream on the pieces reach the application before
// 'result'; off, none do and the wire is what main sends. The hosted stream handler resolves the flag
// (cli/bridge.ts streamOptions adds tenantStream and plainProgress, see codex-progress.test.mts); this
// file passes the options it produces, since a tenant process cannot open the application database here.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-tenant-stream-'));
const tenantUserId = 'usr_tenant_stream_fixture', socketPath = path.join(temp, 'runner.sock');
Object.assign(process.env, {
  SWARM_ROLE: 'tenant', SWARM_TENANT_ID: tenantUserId, SWARM_RUNNER_SOCKET: '/run/swarm/tenant-stream-test.sock',
  DB_PATH: path.join(temp, 'test.db'), FILES_DIR: path.join(temp, 'files'), SESSION_SECRET: 'tenant-stream-test-only',
});
// Keep the production socket allowlist while dialing a real Unix socket without root.
const originalConnect = net.connect;
mock.method(net, 'connect', (options: any, ...args: any[]) => options?.path === process.env.SWARM_RUNNER_SOCKET
  ? originalConnect({ ...options, path: socketPath }, ...args) : originalConnect(options, ...args));
const { isolatedRunner } = await import('../server/src/runtime/subscription-client.js');
const { attachSupervisor } = await import('../server/src/runtime/supervisor.js');

// The worker exactly as shipped, next to a fake companion runner.
fs.mkdirSync(path.join(temp, 'infra/tenant-host'), { recursive: true }); fs.mkdirSync(path.join(temp, 'companion'));
fs.copyFileSync(new URL('../infra/tenant-host/worker.mjs', import.meta.url), path.join(temp, 'infra/tenant-host/worker.mjs'));
fs.symlinkSync(path.resolve('node_modules'), path.join(temp, 'node_modules'), 'dir');
const REPLY = ['The', 'deploy', 'finished', 'without', 'errors.'];
fs.writeFileSync(path.join(temp, 'companion/cli-bridge.mjs'), `
export const CODEX_EXEC_ONLY = true, CODEX_ULTRA = true;
export const NATIVE_WEB_SEARCH = JSON.parse(process.env.FIXTURE_NATIVE_SEARCH ?? 'null');
const ready = { installed: true, authenticated: true, subscription: true };
export async function checkProviders() { return { codex: { ...ready }, claude: { ...ready } }; }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export async function runGeneration(params, options) {
  if (params.webSearch === true) {
    options.onSearch?.({ id: 'search_fixture', status: 'in_progress', query: 'fixture sushi Prague' });
    options.onSearch?.({ id: 'search_fixture', status: 'completed', query: 'fixture sushi Prague', result: 'Source https://example.test/sushi?token=fixture-secret' });
  }
  const words = ${JSON.stringify(REPLY)};
  const live = { delta: typeof options.onTextDelta === 'function', progress: typeof options.onProgress === 'function', plain: options.plainProgress === true };
  // An older runner (or one that cannot stream) never calls the callbacks.
  if (!params.silent) for (let i = 1; i <= words.length; i++) {
    options.onProgress?.(i === 1 ? '{"type":"item.started","item":{"type":"reasoning"}}' : i === 2 ? 'reasoning' : 'writing');
    options.onTextDelta?.(words.slice(0, i).join(' '));
    await sleep(100);
  }
  return { text: JSON.stringify({ text: words.join(' '), tool_calls: [] }), live };
}
`);

const policy = { tenantId: tenantUserId, root: '/private/tenant', runnerImage: `runner@sha256:${'a'.repeat(64)}`, mcpImage: `mcp@sha256:${'b'.repeat(64)}`, network: 'tenant-egress' };
let nativeSearchCapability: unknown = true;
const workers: ReturnType<typeof spawn>[] = [];
const workerInput: string[] = [];
const server = http.createServer();
const supervisor = attachSupervisor(server, policy, {
  // Spawned like the real container command (node worker.mjs cli), without Docker.
  start: () => {
    const child = spawn(process.execPath, [path.join(temp, 'infra/tenant-host/worker.mjs'), 'cli'], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, NODE_NO_WARNINGS: '1', FIXTURE_NATIVE_SEARCH: JSON.stringify(nativeSearchCapability) } });
    const write = child.stdin!.write.bind(child.stdin);
    (child.stdin as any).write = (chunk: any, ...rest: any[]) => { workerInput.push(chunk.toString()); return write(chunk, ...rest); };
    workers.push(child); return child;
  },
  remove: async () => {},
  resetProfile: async () => {},
});
server.listen(socketPath); await once(server, 'listening');
after(async () => {
  for (const child of workers) child.kill('SIGKILL');
  await supervisor.close(); await new Promise<void>(done => server.close(() => done()));
  mock.restoreAll(); fs.rmSync(temp, { recursive: true, force: true });
});

const base = { tenantUserId, env: {}, codexPath: '', claudePath: '' };
const params = (extra = {}) => ({ provider: 'codex', prompt: 'How did the deploy go?', timeoutMs: 10_000, ...extra });
const generationInput = () => workerInput.map(line => JSON.parse(line)).filter(message => message.operation === 'generate');

async function measure(extra = {}, on = true) {
  const start = Date.now(), deltas: { at: number; text: string }[] = [], progress: { at: number; status: string }[] = [];
  const result: any = await isolatedRunner.runGeneration(params(extra), {
    // What streamOptions(onEvent, userId) adds when tenant_stream is on for the account.
    ...base, ...(on ? { tenantStream: true, plainProgress: true } : {}),
    onTextDelta: (text: string) => deltas.push({ at: Date.now() - start, text }),
    onProgress: (status: string) => progress.push({ at: Date.now() - start, status }),
  });
  return { deltas, progress, result, resultAt: Date.now() - start };
}

test('PAR-30: with tenant_stream on, reply pieces cross the isolated runner before result', async () => {
  const { deltas, progress, result, resultAt } = await measure();
  console.log(`# tenant-stream ${JSON.stringify({ flag: 'on', deltas: deltas.map(d => d.at), progress: progress.map(p => p.at), result: resultAt })}`);
  assert.equal(JSON.parse(result.text).text, REPLY.join(' '), 'result still carries the whole reply');
  assert.deepEqual(result.live, { delta: true, progress: true, plain: true });
  assert.ok(deltas.length >= 4, `expected the pieces to arrive one by one, got ${deltas.length}`);
  assert.equal(deltas.at(-1)!.text, REPLY.join(' '));
  for (let i = 1; i < deltas.length; i++) assert.ok(deltas[i].text.startsWith(deltas[i - 1].text) && deltas[i].text.length > deltas[i - 1].text.length, 'previews only grow');
  for (const delta of deltas) assert.ok(delta.at <= resultAt, 'every piece arrives before result');
  assert.ok(resultAt - deltas[0].at >= 250, `the first piece arrives well before result (${deltas[0].at} ms vs ${resultAt} ms)`);
  assert.ok(deltas.at(-1)!.at - deltas[0].at >= 250, 'pieces are spread over the generation, not sent together');
  // Progress is throttled in the worker to one message per 250 ms.
  assert.ok(progress.length >= 1 && progress.length <= 3, `progress was throttled (${progress.length})`);
  for (let i = 1; i < progress.length; i++) assert.ok(progress[i].at - progress[i - 1].at >= 200);
  assert.equal(generationInput().at(-1).stream, true);
});

test('PAR-30: only reply text and short progress keys are forwarded, never raw JSON; plain progress is requested', async () => {
  const { deltas, progress, result } = await measure();
  assert.equal(result.live.plain, true, 'Codex is asked for plain progress');
  assert.equal(generationInput().at(-1).plainProgress, true);
  assert.ok(deltas.length > 0 && progress.length > 0);
  for (const text of [...deltas.map(d => d.text), ...progress.map(p => p.status)]) assert.doesNotMatch(text, /[{}"]/);
  for (const { status } of progress) assert.ok(['reasoning', 'writing'].includes(status), status);
  // The hosted stream handler (cli/bridge.ts streamOptions) then shows those keys as fixed words; see codex-progress.test.mts.
});

test('PAR-30: an older worker that never sends pieces still delivers the whole reply at result', async () => {
  const { deltas, progress, result } = await measure({ silent: true });
  assert.equal(JSON.parse(result.text).text, REPLY.join(' '));
  assert.deepEqual(deltas, []); assert.deepEqual(progress, []);
});

test('PAR-30: with tenant_stream off nothing is requested or forwarded, exactly as main', async () => {
  // Off (and log): streamOptions adds nothing. Even a stray plainProgress without tenantStream requests nothing.
  for (const extra of [{}, { plainProgress: true }]) {
    const start = Date.now(), deltas: string[] = [], progress: string[] = [];
    const result: any = await isolatedRunner.runGeneration(params(), { ...base, ...extra, onTextDelta: (text: string) => deltas.push(text), onProgress: (status: string) => progress.push(status) });
    const resultAt = Date.now() - start;
    console.log(`# tenant-stream ${JSON.stringify({ flag: 'off', deltas: deltas.length, result: resultAt })}`);
    assert.equal(JSON.parse(result.text).text, REPLY.join(' '));
    assert.deepEqual(result.live, { delta: false, progress: false, plain: false }, 'the worker gets no stream callbacks');
    assert.deepEqual(deltas, []); assert.deepEqual(progress, []);
    const sent = generationInput().at(-1);
    assert.equal(Object.hasOwn(sent, 'stream'), false); assert.equal(Object.hasOwn(sent, 'plainProgress'), false);
  }
});


test('native search crosses the real isolated worker with reply previews off', async () => {
  for (const webSearch of [true, false]) {
    const seen: any[] = [];
    const result = await isolatedRunner.runGeneration(params({ webSearch, silent: true }), { ...base, onSearch: search => seen.push(search) });
    assert.equal(JSON.parse(result.text).text, REPLY.join(' '));
    assert.deepEqual(seen, webSearch ? ['in_progress', 'completed'].map(status => ({ id: 'search_fixture', status, query: 'fixture sushi Prague',
      ...(status === 'completed' ? { result: 'Source https://example.test/sushi?token=[redacted]' } : {}) })) : []);
    const sent = generationInput().at(-1);
    assert.equal(sent.params.webSearch, webSearch);
    assert.equal(sent.searchEvents, webSearch ? true : undefined);
    assert.equal(sent.stream, undefined);
  }
});


test('native search capability follows the isolated worker status for each provider', async () => {
  const { isolatedNativeWebSearchSupported } = await import('../server/src/runtime/subscription-client.js');
  assert.equal(isolatedNativeWebSearchSupported('usr_unknown_fixture', 'codex'), false);
  try {
    for (const capability of [true, false, null, 'true', true]) {
      nativeSearchCapability = capability;
      await isolatedRunner.checkProviders(base);
      for (const provider of ['codex', 'claude'] as const) {
        assert.equal(isolatedNativeWebSearchSupported(tenantUserId, provider), capability === true);
      }
    }
  } finally { nativeSearchCapability = true; }
});
