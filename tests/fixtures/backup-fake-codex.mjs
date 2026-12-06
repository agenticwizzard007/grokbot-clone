#!/usr/bin/env node
// Fake Codex CLI for tests/backup-plan.test.mts. The test copies it beside codex.json { signedIn: boolean, reply }.
// `login status` reports a ChatGPT login (or none); `exec` replies through --output-last-message and appends one line
// to codex-calls.log. Nothing here reaches the network.
import fs from 'node:fs';
const args = process.argv.slice(2);
const dir = new URL('.', import.meta.url);
const conf = (() => { try { return JSON.parse(fs.readFileSync(new URL('codex.json', dir), 'utf8')); } catch { return { signedIn: false }; } })();
if (args[0] === 'login' && args[1] === 'status') {
  if (conf.signedIn) { console.log('Logged in using ChatGPT'); process.exit(0); }
  console.log('Not logged in'); process.exit(1);
}
if (args[0] === 'debug') { console.log(JSON.stringify({ models: [] })); process.exit(0); }
if (args[0] !== 'exec') { console.error('unsupported in fixture'); process.exit(1); }
const input = await new Promise(resolve => {
  let text = '';
  process.stdin.on('data', chunk => { text += chunk; });
  process.stdin.on('end', () => resolve(text));
});
fs.appendFileSync(new URL('codex-calls.log', dir), JSON.stringify({ input, home: process.env.HOME, configDir: process.env.CODEX_HOME }) + '\n');
// List the native Swarm MCP tools, as Codex does when it starts its configured MCP server (loopback only).
try {
  const config = args.find(a => a.startsWith('mcp_servers={swarm='));
  const url = config?.match(/url="([^"]+)"/)?.[1];
  const auth = config?.match(/Authorization="([^"]+)"/)?.[1];
  if (url) await fetch(url, { method: 'POST', headers: { ...(auth ? { authorization: auth } : {}), 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
} catch { /* the bridge reports the tools as not loaded */ }
const out = args[args.indexOf('--output-last-message') + 1];
fs.writeFileSync(out, JSON.stringify({ text: conf.reply ?? 'Codex reply.', tool_calls: [] }));
console.log(JSON.stringify({ type: 'thread.started', thread_id: 't1' }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 12, cached_input_tokens: 0, output_tokens: 4 } }));
process.exit(0);
