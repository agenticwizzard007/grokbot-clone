#!/usr/bin/env node
// Fake Claude CLI for tests/limit-notice.test.mts. The test copies it into a temp directory beside its case file
// (the runner passes an allowlisted environment). case.json { mode: 'limit' | 'ok', reset }: 'limit' fails the
// generation with Claude's 5-hour rate_limit_event, 'ok' replies. Every generation appends one line to calls.log.
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' })); process.exit(0); }
// The model catalog: a control session on stdin (initialize, then get_usage), answered until stdin closes.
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
// The prompt arrives as the first stream-json line on stdin; stdin may stay open for control requests.
const input = await new Promise(resolve => {
  let text = '';
  const done = () => { process.stdin.pause(); resolve(text); };
  process.stdin.on('data', chunk => { text += chunk; if (text.includes('\n')) done(); });
  process.stdin.on('end', done);
  setTimeout(done, 500);
});
fs.appendFileSync(new URL('calls.log', dir), JSON.stringify({ mode: conf.mode, input }) + '\n');
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }));
if (conf.mode === 'limit') {
  console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: conf.reset, rateLimitType: 'five_hour', utilization: 1 } }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Usage limit reached', session_id: 's1' }));
  process.exit(1);
}
// List the native Swarm MCP tools, as Claude does when it loads its MCP config.
try {
  const swarm = JSON.parse(args[args.indexOf('--mcp-config') + 1] ?? '{}')?.mcpServers?.swarm;
  if (swarm?.url) await fetch(swarm.url, { method: 'POST', headers: { ...swarm.headers, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
} catch { /* the bridge reports the tools as not loaded */ }
const reply = { text: conf.reply ?? 'Done.', tool_calls: [] };
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(reply), structured_output: reply, session_id: 's1', usage: { input_tokens: 10, output_tokens: 5 } }));
process.exit(0);
