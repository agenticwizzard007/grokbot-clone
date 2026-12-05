// Offline model endpoint for the installed official CLIs. Only the subscription
// status and account catalog are stubbed; every generation, argument, MCP client and tool call
// runs in the real binary. Nothing here is imported by production code.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { gunzipSync, brotliDecompressSync, inflateSync } from 'node:zlib';
const require = createRequire(import.meta.url);

export function officialExecutable(provider) {
  const pkg = provider === 'codex' ? '@openai/codex' : '@anthropic-ai/claude-code';
  const manifest = require.resolve(`${pkg}/package.json`);
  return path.resolve(path.dirname(manifest), require(manifest).bin[provider]);
}

/** anthropic-ratelimit-unified-* response headers for plan windows: utilization is a fraction, resets in epoch seconds. */
export function claudeRateLimitHeaders({ session = 0.1, weekly = 0.24, sessionReset = Math.floor(Date.now() / 1000) + 3600, weeklyReset = Math.floor(Date.now() / 1000) + 5 * 86400 } = {}) {
  return { 'anthropic-ratelimit-unified-status': 'allowed', 'anthropic-ratelimit-unified-representative-claim': 'seven_day', 'anthropic-ratelimit-unified-reset': String(weeklyReset),
    'anthropic-ratelimit-unified-fallback': 'available',
    'anthropic-ratelimit-unified-5h-utilization': String(session), 'anthropic-ratelimit-unified-5h-reset': String(sessionReset), 'anthropic-ratelimit-unified-5h-status': 'allowed',
    'anthropic-ratelimit-unified-7d-utilization': String(weekly), 'anthropic-ratelimit-unified-7d-reset': String(weeklyReset), 'anthropic-ratelimit-unified-7d-status': 'allowed' };
}

/**
 * rateLimitHeaders: called per Claude response; its headers make the real CLI report plan windows (rate_limit_event).
 * They only apply to a subscription login, so pair it with install('claude', { subscription: true }).
 */
export async function mockCliProvider(directory, choose, { rateLimitHeaders } = {}) {
  const requests = [], errors = [];
  let serial = 0;
  const server = createServer(async (req, res) => {
    try {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      let bytes = Buffer.concat(chunks);
      const decompress = { gzip: gunzipSync, br: brotliDecompressSync, deflate: inflateSync }[req.headers['content-encoding']];
      if (decompress) bytes = decompress(bytes);
      const body = bytes.length ? JSON.parse(bytes) : {};
      if (req.url.includes('count_tokens')) { res.end(JSON.stringify({ input_tokens: 10 })); return; }
      if (!req.url.includes('responses') && !req.url.includes('messages')) throw Error(`Unexpected local request: ${req.url}`);
      const provider = req.url.includes('responses') ? 'codex' : 'claude';
      requests.push({ provider, body });
      const action = req.url.includes('/aux/') ? { text: 'Fixture auxiliary response.' } : await choose(provider, body);
      const n = ++serial;
      const text = JSON.stringify({ text: action.text ?? 'Fixture complete.', tool_calls: [] });
      // A subscription account's plan windows, as the API reports them on each response (see installClaudeSubscription).
      res.writeHead(200, { 'Content-Type': 'text/event-stream', ...(provider === 'claude' ? rateLimitHeaders?.() : {}) });
      const emit = (type, value) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`);
      if (provider === 'codex') {
        const item = action.code !== undefined ? { type: 'custom_tool_call', id: `ct_${n}`, call_id: `call_${n}`, name: 'exec', namespace: 'functions', input: action.code }
          : action.name ? { type: 'function_call', id: `fc_${n}`, call_id: `call_${n}`,
          name: action.name, ...(action.namespace === null ? {} : { namespace: action.namespace ?? 'mcp__swarm' }), arguments: JSON.stringify(action.args ?? {}) }
          : { type: 'message', id: `msg_${n}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
        emit('response.created', { response: { id: `resp_${n}`, object: 'response', status: 'in_progress', output: [] } });
        emit('response.output_item.added', { output_index: 0, item: { ...item, ...(action.name ? { arguments: '' } : { content: [] }) } });
        if (action.name) emit('response.function_call_arguments.delta', { item_id: item.id, output_index: 0, delta: item.arguments });
        else if (action.code === undefined) {
          emit('response.content_part.added', { item_id: item.id, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
          emit('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: text });
        }
        emit('response.output_item.done', { output_index: 0, item });
        emit('response.completed', { response: { id: `resp_${n}`, object: 'response', status: 'completed', output: [item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } });
      } else if (action.structured !== undefined) {
        // A StructuredOutput reply, like the Anthropic API sends it: in small input_json_delta chunks
        // when the tool asks for eager (fine-grained) input streaming, otherwise as one whole value.
        const tool = (body.tools ?? []).find(t => t.name === 'StructuredOutput');
        // ASCII only, like many encoders: non-ASCII text arrives as \uXXXX escapes that chunks can split.
        const json = JSON.stringify({ text: action.structured, tool_calls: [] }).replace(/[\u007f-\uffff]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
        const size = tool?.eager_input_streaming ? action.chunk ?? 8 : json.length;
        emit('message_start', { message: { id: `msg_${n}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
        emit('content_block_start', { index: 0, content_block: { type: 'tool_use', id: `call_${n}`, name: 'StructuredOutput', input: {} } });
        for (let i = 0; i < json.length; i += size) {
          emit('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: json.slice(i, i + size) } });
          if (action.delayMs) await new Promise(resolve => setTimeout(resolve, action.delayMs));
        }
        emit('content_block_stop', { index: 0 });
        emit('message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } });
        emit('message_stop', {});
      } else {
        emit('message_start', { message: { id: `msg_${n}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
        emit('content_block_start', { index: 0, content_block: action.name
          ? { type: 'tool_use', id: `call_${n}`, name: action.name, input: {} } : { type: 'text', text: '' } });
        emit('content_block_delta', { index: 0, delta: action.name
          ? { type: 'input_json_delta', partial_json: JSON.stringify(action.args ?? {}) } : { type: 'text_delta', text } });
        emit('content_block_stop', { index: 0 });
        emit('message_delta', { delta: { stop_reason: action.name ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } });
        emit('message_stop', {});
      }
      res.end();
    } catch (error) { errors.push(error); res.writeHead(500); res.end('{}'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  /**
   * subscription: the Claude CLI signs in with a fixture claude.ai login (an OAuth credentials file in its HOME) instead of
   * an API token, so it treats the account as a plan subscriber and reports plan windows. The token is fake and only
   * ever sent to this local endpoint.
   */
  function install(provider, { codexConfig = [], codexModel = 'gpt-5.4', denyLandlock = false, subscription = false } = {}) {
    const filename = path.join(directory, `${provider}-real.mjs`);
    const auditFile = path.join(directory, `${provider}-events.jsonl`);
    const argsFile = path.join(directory, `${provider}-args.jsonl`);
    const envFile = path.join(directory, `${provider}-env.jsonl`);
    fs.writeFileSync(filename, `#!${process.execPath}
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';
const args = process.argv.slice(2), provider = ${JSON.stringify(provider)};
if (args[0] === 'login' || args[0] === 'auth') {
  // A slow status check (a busy machine): milliseconds in $HOME/fixture-status-delay-ms (per hosted profile).
  const delayFile = (process.env.HOME ?? '') + '/fixture-status-delay-ms';
  if (process.env.HOME && fs.existsSync(delayFile)) await new Promise(resolve => setTimeout(resolve, Number(fs.readFileSync(delayFile, 'utf8')) || 0));
  console.log(provider === 'codex' ? 'Logged in using ChatGPT' : JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' }));
  process.exit(0);
}
// Catalog control requests require a real subscription account. Stub only that
// account metadata, just like auth status, without starting model inference.
if (provider === 'claude' && !args.includes('--json-schema')) {
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const request = JSON.parse(line);
    // get_usage answers with $HOME/fixture-get-usage.json when present (Claude Code's own shape), else without limits.
    const usageFile = (process.env.HOME ?? '') + '/fixture-get-usage.json';
    const response = request.request.subtype === 'initialize'
      ? { account: { subscriptionType: 'max', apiProvider: 'firstParty' }, models: [{ value: 'default', displayName: 'Fixture', supportsEffort: false }] }
      : request.request.subtype === 'get_usage' && process.env.HOME && fs.existsSync(usageFile) ? JSON.parse(fs.readFileSync(usageFile, 'utf8')) : {};
    console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: request.request_id, response } }));
  }
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(argsFile)}, JSON.stringify(args.map((arg, i) => arg.startsWith('mcp_servers=') || args[i - 1] === '--mcp-config' ? arg.replace(/Bearer [a-f0-9]+/g, 'Bearer [fixture]') : arg)) + '\\n');
// Which credentials and switches the bridge handed this CLI, before the offline overrides below.
// Only on/off switch values are kept; anything else is recorded as present, never its value.
fs.appendFileSync(${JSON.stringify(envFile)}, JSON.stringify(Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => /^(CLAUDE_|ANTHROPIC_|OPENAI_|CODEX_API|NODE_OPTIONS|HTTPS?_PROXY)/i.test(key))
  .map(([key, value]) => [key, /^CLAUDE_CODE_(ENABLE|DISABLE)_/.test(key) ? value : '[present]']))) + '\\n');
const env = { ...process.env };
const modelUrl = ${JSON.stringify(url)} + (args.some(arg => arg.startsWith('mcp_servers={swarm=')) ? '/v1' : '/aux/v1');
if (provider === 'codex') args.splice(args.length - 1, 0, '-c', 'model_providers.fixture={name="Local fixture",base_url=' + JSON.stringify(modelUrl) + ',wire_api="responses",requires_openai_auth=false,supports_websockets=false}', '-c', 'model_provider="fixture"', ...${JSON.stringify(codexModel ? ['-c', `model=${JSON.stringify(codexModel)}`] : [])}, ...${JSON.stringify(codexConfig.flatMap(c => ['-c', c]))});
else if (${JSON.stringify(subscription)}) {
  const dir = (env.HOME ?? '') + '/.claude';
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(dir + '/.credentials.json', JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-offline-fixture', refreshToken: 'sk-ant-ort01-offline-fixture', expiresAt: Date.now() + 86400000,
    scopes: ['user:inference', 'user:profile', 'user:sessions:claude_code'], subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x' } }), { mode: 0o600 });
  Object.assign(env, { ANTHROPIC_BASE_URL: ${JSON.stringify(url)}, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' });
}
else Object.assign(env, { ANTHROPIC_BASE_URL: ${JSON.stringify(url)}, ANTHROPIC_AUTH_TOKEN: 'offline-fixture', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' });
const child = ${denyLandlock
  ? `spawn('python3', [${JSON.stringify(new URL('./without-landlock.py', import.meta.url).pathname)}, ${JSON.stringify(officialExecutable(provider))}, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] })`
  : `spawn(${JSON.stringify(officialExecutable(provider))}, args, { env, stdio: ['pipe', 'pipe', 'pipe'] })`};
process.stdin.pipe(child.stdin);
child.stdin.on('error', () => {});
child.stdout.on('data', data => { fs.appendFileSync(${JSON.stringify(auditFile)}, data); process.stdout.write(data); });
child.stderr.on('data', data => { fs.appendFileSync(${JSON.stringify(auditFile + '.stderr')}, data); process.stderr.write(data); });
child.on('exit', code => process.exit(code ?? 1));
`, { mode: 0o700 });
    return filename;
  }
  const read = filename => fs.existsSync(filename) ? fs.readFileSync(filename, 'utf8').trim().split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return { unparsed: line }; } }) : [];
  return { requests, errors, install, events: provider => read(path.join(directory, `${provider}-events.jsonl`)), args: provider => read(path.join(directory, `${provider}-args.jsonl`)), env: provider => read(path.join(directory, `${provider}-env.jsonl`)),
    close: () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); } };
}

export function modelTools(provider, body) {
  return provider === 'codex' ? offeredTools(body).find(t => t.type === 'namespace' && t.name === 'mcp__swarm')?.tools ?? []
    : body.tools.filter(t => t.name.startsWith('mcp__swarm__')).map(t => ({ ...t, name: t.name.slice('mcp__swarm__'.length) }));
}

export function modelOutputs(provider, body) {
  return provider === 'codex' ? body.input.filter(i => ['function_call_output', 'custom_tool_call_output'].includes(i.type)).map(i => i.output)
    : body.messages.flatMap(m => Array.isArray(m.content) ? m.content.filter(c => c.type === 'tool_result').map(c => c.content) : []);
}

export function usesCodeMode(body) {
  return offeredTools(body).some(t => t.name === 'exec' || t.tools?.some(t => t.name === 'exec'));
}

export function offeredTools(body) {
  return body.tools ?? body.input?.filter(i => i.type === 'additional_tools').flatMap(i => i.tools) ?? [];
}

// Exercise the model-selected orchestration surface, including the exact MCP names.
export function codeModeAction(action) {
  return action.name ? { code: `text(await tools.mcp__swarm__${action.name}(${JSON.stringify(action.args ?? {})}));` } : action;
}
