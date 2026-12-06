#!/usr/bin/env node
// Fake Claude CLI for tests/plan-accounts.test.mts (from binding-fake-claude.mjs). It names the plan account it ran for
// from its own CLAUDE_CONFIG_DIR (.../accounts/<key>/.claude, else 'legacy') and appends one line per generation to
// calls.log: { key, configDir, mode, input }. case.json { modes: { <key>: 'ok' | 'limit' | 'slow' }, reset }.
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' })); process.exit(0); }
if (args.includes('-p') && !args.includes('--json-schema')) {
  let buffer = '';
  process.stdin.on('data', chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      let message; try { message = JSON.parse(line); } catch { continue; }
      if (message.type !== 'control_request') continue;
      const id = message.request_id;
      const reply = message.request?.subtype === 'initialize'
        ? { subtype: 'success', request_id: id, response: { account: { subscriptionType: 'max', apiProvider: 'firstParty', tokenSource: 'claude.ai' }, models: [{ value: 'default', displayName: 'Default (fixture)' }] } }
        : { subtype: 'error', request_id: id, error: 'unsupported in fixture' };
      process.stdout.write(JSON.stringify({ type: 'control_response', response: reply }) + '\n');
    }
  });
  process.stdin.on('end', () => process.exit(0));
  await new Promise(() => {});
}
if (!args.includes('-p')) { console.log(JSON.stringify({ type: 'result', subtype: 'error', is_error: true, result: 'unsupported in fixture' })); process.exit(1); }
const dir = new URL('.', import.meta.url);
const conf = JSON.parse(fs.readFileSync(new URL('case.json', dir), 'utf8'));
const configDir = process.env.CLAUDE_CONFIG_DIR ?? '';
const parent = path.dirname(configDir);
const key = path.basename(path.dirname(parent)) === 'accounts' ? path.basename(parent) : 'legacy';
const mode = conf.modes?.[key] ?? 'ok';
const input = await new Promise(resolve => {
  let text = '';
  const done = () => { process.stdin.pause(); resolve(text); };
  process.stdin.on('data', chunk => { text += chunk; if (text.includes('\n')) done(); });
  process.stdin.on('end', done);
  setTimeout(done, 500);
});
fs.appendFileSync(new URL('calls.log', dir), JSON.stringify({ key, configDir, home: process.env.HOME, mode, input }) + '\n');
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }));
if (mode === 'limit') {
  console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: conf.reset, rateLimitType: 'five_hour', utilization: 1 } }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Usage limit reached', session_id: 's1' }));
  process.exit(1);
}
if (mode === 'slow') await new Promise(resolve => setTimeout(resolve, 700));
// List the native Swarm MCP tools, as Claude does when it loads its MCP config.
try {
  const swarm = JSON.parse(args[args.indexOf('--mcp-config') + 1] ?? '{}')?.mcpServers?.swarm;
  if (swarm?.url) await fetch(swarm.url, { method: 'POST', headers: { ...swarm.headers, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
} catch { /* the bridge reports the tools as not loaded */ }
const reply = { text: `Reply from ${key}.`, tool_calls: [] };
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(reply), structured_output: reply, session_id: 's1', usage: { input_tokens: 10, output_tokens: 5 } }));
process.exit(0);
