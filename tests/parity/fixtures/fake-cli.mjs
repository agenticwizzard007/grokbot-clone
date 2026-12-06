#!/usr/bin/env node
// Fake codex/claude CLI that signs in as a subscription and then fails a generation with a plan-limit message.
// fake-cli.case.json {case, reset} selects the wording (real strings from the CLI sources/binaries).
// Case too_long prints each CLI's prompt-over-the-context-window failure instead (S19).
import fs from 'node:fs';
// The runner passes an allowlisted environment, so the case comes from a file beside this script.
const args = process.argv.slice(2);
const conf = JSON.parse(fs.readFileSync(new URL('./fake-cli.case.json', import.meta.url), 'utf8'));
const kind = args[0] === 'login' || args.includes('exec') ? 'codex' : 'claude', c = conf.case ?? 'today';
const reset = Number(conf.reset ?? Math.floor(Date.now() / 1000) + 7200);
if (kind === 'codex' && args[0] === 'login') { console.log('Logged in using ChatGPT'); process.exit(0); }
if (kind === 'claude' && args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' })); process.exit(0); }
const local = new Date(reset * 1000);
const hm = local.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
if (c === 'too_long') {
  if (kind === 'codex') {
    const text = 'Your input exceeds the context window of this model. Please adjust your input and try again.';
    console.log(JSON.stringify({ type: 'thread.started', thread_id: 't1' }));
    console.log(JSON.stringify({ type: 'error', message: text }));
    console.log(JSON.stringify({ type: 'turn.failed', error: { message: text } }));
    process.exit(1);
  }
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Prompt is too long', session_id: 's1' }));
  process.exit(1);
}
if (kind === 'codex') {
  const text = {
    today: `You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at ${hm}.`,
    later: `You've hit your usage limit. Try again at ${local.toLocaleString('en-US', { month: 'short' })} ${local.getDate()}th, ${local.getFullYear()} ${hm}.`,
    unknown: `You've hit your usage limit. Try again later.`,
    legacy: `You've hit your usage limit. Upgrade to Pro or try again in 1 hour 58 minutes.`,
  }[c];
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 't1' }));
  console.log(JSON.stringify({ type: 'error', message: text }));
  console.log(JSON.stringify({ type: 'turn.failed', error: { message: text } }));
  console.error(`ERROR: ${text}`);
  process.exit(1);
}
const text = { today: `You've hit your limit · resets ${hm.replace(':00', '').replace(' ', '').toLowerCase()} (UTC)`, legacy: `Claude AI usage limit reached|${reset}`, unknown: 'Usage limit reached' }[c];
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }));
console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: reset, rateLimitType: 'five_hour', utilization: 1 } }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: text, session_id: 's1' }));
process.exit(1);
