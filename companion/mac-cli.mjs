// Claude Code and Codex on the user's own Mac, for the Swarm Mac app.
//
// Detects which official CLIs are installed and signed in (version, and the plan when the CLI reports it),
// and opens a CLI's own sign-in in Terminal. Swarm never reads, copies or stores the plans' credentials:
// it only runs the CLIs' documented status commands and reads their printed result.
import { spawn } from 'node:child_process';

export const PROVIDERS = ['claude', 'codex'];
const LABEL = { claude: 'Claude Code', codex: 'Codex' };
/** The official sign-in commands, run by the user in Terminal. */
export const LOGIN_COMMAND = { claude: 'claude auth login', codex: 'codex login' };
const CLAUDE_PLANS = { pro: 'Claude Pro', max: 'Claude Max', ultra: 'Claude Ultra', team: 'Claude Team', enterprise: 'Claude Enterprise' };
const strip = (text) => String(text ?? '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');

/** "2.1.3 (Claude Code)" or "codex-cli 0.130.0" -> "2.1.3" / "0.130.0". */
export function parseVersion(output) {
  const m = strip(output).match(/\b(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?)\b/);
  return m ? m[1] : null;
}

/** `claude auth status --json`: signed in, with which plan (only when it is a claude.ai subscription). */
export function parseClaudeStatus(stdout, code) {
  let status = null;
  try { status = JSON.parse(strip(stdout)); } catch { /* not JSON: older CLI or an error */ }
  const signedIn = code === 0 && status?.loggedIn === true;
  const planKey = typeof status?.subscriptionType === 'string' ? status.subscriptionType.toLowerCase() : null;
  const subscription = signedIn && status?.authMethod === 'claude.ai' && !!planKey && Object.hasOwn(CLAUDE_PLANS, planKey);
  return { signedIn, subscription, plan: subscription ? CLAUDE_PLANS[planKey] : null, known: typeof status?.loggedIn === 'boolean' };
}

/** `codex login status`: "Logged in using ChatGPT" means a ChatGPT plan; an API key is not a plan. */
export function parseCodexStatus(output, code) {
  const text = strip(output);
  const chatgpt = /(?:^|\n)\s*Logged in using ChatGPT\b/i.test(text);
  const signedIn = code === 0 && /Logged in using/i.test(text);
  const apiKey = /API[ -]?key|access token/i.test(text);
  const subscription = signedIn && chatgpt && !apiKey;
  return { signedIn, subscription, plan: subscription ? 'ChatGPT plan' : null, known: /Logged in using|Not logged in/i.test(text) };
}

/** Run a command through the user's login shell, so CLIs installed with Homebrew, npm or the installers are found. */
export function runInLoginShell(command, { timeoutMs = 15_000, shell = process.env.SHELL || '/bin/zsh' } = {}) {
  return new Promise((resolve) => {
    let stdout = '', stderr = '';
    const child = spawn(shell, ['-lc', command], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1', TERM: 'dumb' } });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, timeoutMs);
    child.stdout.on('data', (d) => { if (stdout.length < 64_000) stdout += d; });
    child.stderr.on('data', (d) => { if (stderr.length < 64_000) stderr += d; });
    child.on('error', () => { clearTimeout(timer); resolve({ code: 127, stdout, stderr }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, stdout, stderr }); });
  });
}

/** Status of both CLIs. `run` is injectable for tests. */
export async function cliStatus({ run = runInLoginShell } = {}) {
  const result = {};
  for (const provider of PROVIDERS) {
    const where = await run(`command -v ${provider}`);
    const path = where.code === 0 ? strip(where.stdout).trim().split('\n').pop() : '';
    if (!path) { result[provider] = { label: LABEL[provider], installed: false, version: null, signedIn: false, subscription: false, plan: null, path: null }; continue; }
    const version = parseVersion((await run(`${provider} --version`)).stdout);
    const status = provider === 'claude' ? await run('claude auth status --json') : await run('codex login status 2>&1');
    const parsed = provider === 'claude' ? parseClaudeStatus(status.stdout, status.code) : parseCodexStatus(`${status.stdout}\n${status.stderr}`, status.code);
    result[provider] = { label: LABEL[provider], installed: true, version, signedIn: parsed.signedIn, subscription: parsed.subscription, plan: parsed.plan, path };
  }
  return result;
}

/** AppleScript that opens Terminal running a fixed, known command (never user input). */
export function terminalScript(provider) {
  if (!Object.hasOwn(LOGIN_COMMAND, provider)) throw new Error('Unknown CLI.');
  return `tell application "Terminal"\nactivate\ndo script "${LOGIN_COMMAND[provider]}"\nend tell`;
}

/** Open the CLI's own official sign-in on this Mac. */
export function openLogin(provider, { exec = (cmd, args) => new Promise((resolve, reject) => {
  const child = spawn(cmd, args, { stdio: 'ignore' });
  child.on('error', reject);
  child.on('close', (code) => (code === 0 ? resolve() : reject(new Error('Terminal could not be opened.'))));
}) } = {}) {
  if (process.platform !== 'darwin' && !exec.allowAnyPlatform) throw new Error('Signing in from Swarm is only available on the Swarm Mac app.');
  return exec('osascript', ['-e', terminalScript(provider)]).then(() => ({ opened: true, command: LOGIN_COMMAND[provider] }));
}
