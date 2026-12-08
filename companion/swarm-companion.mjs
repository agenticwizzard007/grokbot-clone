#!/usr/bin/env node
// Swarm companion: lets your Bots use a Chrome browser on this PC, or (with --desktop) the
// whole computer: its screen, mouse, keyboard, apps and a shell.
//
//   node swarm-companion.mjs --server https://swarm.swarms.so --token swc_...
//
// Get the token (and the full command) from Swarm: Settings → Computer → Connect your PC.
// Requires Node.js 22+ and Google Chrome (or Chromium). Browser-only mode has no other
// dependencies; structured desktop browser tools use the bundled pinned Playwright MCP.
//
// What it does:
// - Connects out to your Swarm server (no public listener on this PC) and waits for work.
// - Starts a separate Chrome per Bot, each with its own profile under --data-dir (default
//   ~/.swarm-companion). Your everyday Chrome profile is never touched.
// - Drives Chrome through the DevTools protocol over a private pipe (no debugging port).
//
// Full desktop (--desktop): Bots see this computer's real screen and use its mouse and keyboard,
// open websites in your default browser, and run commands in a shell as you. All Bots share the
// one desktop; the server lets one Bot at a time act on it. Supported on macOS and Linux (X11).
// - macOS: enable Swarm in System Settings → Privacy & Security → Accessibility and
//   Screen & System Audio Recording. For a manual CLI launch, enable the launching terminal app.
// - Linux: needs an X11 session with xdotool and ImageMagick (import) or ffmpeg installed.
//
// Guard rails in browser mode (the default; enforced here, on your PC):
// - Bots get a browser only: no shell, no files from this PC.
// - Only http(s) pages; local-network and localhost addresses are blocked unless you pass
//   --allow-private-network.
// - Downloads are blocked and file-upload dialogs never open.
//
// Options:
//   --server URL              Swarm server URL (or SWARM_SERVER)
//   --token TOKEN             pairing token (or SWARM_TOKEN)
//   --desktop                 give Bots this computer's full desktop and a shell (see above)
//   --local-device            --desktop only: app opt-in route (/api/companion/local)
//   --playwright-mcp PATH     bundled @playwright/mcp cli.js (or PLAYWRIGHT_MCP_CLI)
//   --browser-cdp URL         explicit desktop-only attach to an existing loopback CDP browser
//   --parent-pid PID          stop when the launching Swarm app exits
//   --status-file FILE        --local-device: keep a small JSON status (connected, which Bots are acting)
//                             in FILE for the Swarm Mac app's on-screen indicator; no task data
//   --max-width N             full desktop: screenshot width sent to Bots (default 1280)
//   --multi                   cloud VM mode (Linux): every Bot gets its own virtual screen, Chrome
//                             profile and shell folder on this machine (needs Xvfb, xdotool, ImageMagick)
//   --run-as USER             --multi: run Bots' shells and browsers as this unprivileged user
//   --agent-home DIR          --multi: home of the Bots' files and profiles (default /home/USER)
//   --token-file FILE         read the pairing token from a file instead of --token
//   --headed                  show the Chrome windows instead of running headless
//   --chrome PATH             Chrome/Chromium executable (or CHROME_PATH)
//   --data-dir DIR            where Bot profiles live (default ~/.swarm-companion)
//   --allow-private-network   let Bots open localhost / LAN addresses
//   --no-sandbox              pass --no-sandbox to Chrome (only for containers/root)
//   --idle-minutes N          close a Bot's browser after N idle minutes (default 10 with --multi,
//                             30 otherwise; 0 = never; or SWARM_BROWSER_IDLE_CLOSE_MIN). Logins are kept.
//   --viewer-fps N            Linux desktop watching rate, 1–60 (default 20)
//   --control-fps N           Linux desktop taking-control rate, 1–60 (default 20)
//   --viewer-width N          live view width, independent of agent screenshots (default 1920)
//   --screen-width N          cloud desktop width (default 1920)
//   --screen-height N         cloud desktop height (default 1080)

import { spawn, spawnSync } from 'node:child_process';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import https from 'node:https';
import { createHash, randomUUID } from 'node:crypto';

const VERSION = '1.6.4';
const W = 1280;
const H = 800;

// ---------- local desktop lifecycle and structured browser tools ----------
// Kept in this file: VM boot and manual installs download this companion as one script.

// Cancellation shared by local desktop RPCs, including work waiting in a serial queue.

const commands = new AsyncLocalStorage();
export const commandSignal = () => commands.getStore();
export const runCommand = (signal, fn) => commands.run(signal, fn);
export const checkCommand = (signal = commandSignal()) => signal?.throwIfAborted();

export function serialCommand(queue, fn) {
  const signal = commandSignal();
  const invoke = () => { checkCommand(signal); return runCommand(signal, fn); };
  return queue.then(invoke, invoke);
}

// Playwright starts Chrome in its own process group. Snapshot descendants before stopping MCP
// so a wedged browser can also be stopped, without ever selecting an externally attached Chrome.
export function descendantPids(pid) {
  if (!pid || process.platform === 'win32') return [];
  const ps = spawnSync('/bin/ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8', timeout: 2000 });
  const rows = (ps.stdout ?? '').trim().split('\n').map(line => line.trim().split(/\s+/).map(Number));
  const found = new Set([pid]);
  for (let changed = true; changed;) {
    changed = false;
    for (const [child, parent] of rows) if (found.has(parent) && !found.has(child)) { found.add(child); changed = true; }
  }
  found.delete(pid);
  return [...found].reverse();
}

export function killGroup(pid, signal = 'SIGKILL') {
  if (!pid) return;
  try { process.kill(-pid, signal); } catch { try { process.kill(pid, signal); } catch { /* already gone */ } }
}

export function cancelChild(proc, signal = commandSignal()) {
  const cancel = () => killGroup(proc.pid);
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  const dispose = () => signal?.removeEventListener('abort', cancel);
  proc.once('close', dispose);
  proc.once('error', dispose);
  return dispose;
}

// Local desktop browser tools. Never installs packages, exposes a CDP listener, or uses a
// person's normal Chrome profile. Existing-browser access requires the explicit CLI endpoint.

export const BROWSER_TOOLS = new Set([
  'browser_navigate', 'browser_navigate_back', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_fill_form',
  'browser_select_option', 'browser_press_key', 'browser_hover', 'browser_drag', 'browser_file_upload', 'browser_handle_dialog',
  'browser_tabs', 'browser_wait_for', 'browser_take_screenshot', 'browser_find', 'browser_evaluate', 'browser_console_messages',
]);
const PAGE_CHANGING = new Set(['browser_navigate', 'browser_navigate_back', 'browser_click', 'browser_type', 'browser_fill_form',
  'browser_select_option', 'browser_press_key', 'browser_drag', 'browser_file_upload', 'browser_handle_dialog', 'browser_tabs', 'browser_wait_for']);

export function validateDesktopOptions({ desktop, multi, localDevice, browserCdp }) {
  if (localDevice && (!desktop || multi)) throw new Error('--local-device requires --desktop and cannot be used with --multi.');
  if (browserCdp !== undefined) {
    if (!desktop || multi) throw new Error('--browser-cdp requires --desktop and cannot be used with --multi.');
    return validateBrowserCdp(browserCdp);
  }
  return null;
}

// ---------- native Mac helpers: apps by name, files from Swarm, status for the Mac app ----------

/** An app name for `open -a`: letters, digits, spaces and . _ + ( ) , - only (no paths, quotes or shell syntax). */
export function validateAppName(raw) {
  const name = String(raw ?? '').trim().replace(/\.app$/i, '').trim();
  if (!name || name.length > 80 || !/^[\p{L}\p{N}][\p{L}\p{N} ._+(),-]*$/u.test(name) || name.includes('..')) {
    throw new Error('Give the app name as shown in Finder, e.g. "Safari" or "Microsoft Excel" (letters, digits, spaces and . _ + ( ) , - only).');
  }
  return name;
}

/** A plain file name for ~/Downloads/Swarm (never a path, never hidden). */
export function safeDownloadName(raw) {
  const base = String(raw ?? '').split(/[\\/]/).pop() ?? '';
  const name = base.replace(/[\u0000-\u001f\u007f:*?"<>|]/g, '_').replace(/^[.\s]+/, '').trim().slice(0, 120);
  return name || 'file';
}

/** Write a new file in `dir` without overwriting or following links: "name (2).ext" when the name is taken. */
export function putFileExclusive(dir, rawName, data) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`${dir} is not a folder.`);
  const name = safeDownloadName(rawName);
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length) || 'file';
  for (let n = 1; n < 1000; n++) {
    const target = path.join(dir, n === 1 ? name : `${stem} (${n})${ext}`);
    try {
      const fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o644);
      try { fs.writeFileSync(fd, data); } finally { fs.closeSync(fd); }
      return target;
    } catch (e) { if (e?.code !== 'EEXIST') throw e; }
  }
  throw new Error('Too many files with that name in Downloads/Swarm.');
}

export const MAX_PUT_BYTES = 10 * 1024 * 1024;

/**
 * Which Bots are acting on this Mac right now (server `agent-activity` events), mirrored to an
 * optional status file for the Swarm Mac app. The file holds no task data: Bot ids and names only.
 * Entries expire on their own if the server goes quiet (a lost "done" event never pins the indicator).
 */
// Only the app's inherited stdin can change this policy, never the server websocket.
export class RemoteControlGate {
  constructor(allowed = true, changed = () => {}) {
    this.allowed = allowed;
    this.changed = changed;
    this.commands = new AbortController();
  }
  isRemote(msg) { return msg?.params?.botId === '__desktop' || msg?.params?.remoteControl === true || msg?.method === 'input'; }
  permits(msg) { return this.allowed || !this.isRemote(msg) || ['close', 'screencast.stop'].includes(msg.method); }
  set(allowed) {
    if (typeof allowed !== 'boolean' || allowed === this.allowed) return;
    this.allowed = allowed;
    this.commands.abort(new Error('Control from your phone was turned off on this Mac.'));
    this.commands = new AbortController();
    this.changed(allowed);
  }
}

export function nativeControlMessage(line) {
  if (line.length > 1024) return null;
  try {
    const value = JSON.parse(line);
    if (value?.type === 'remote-control' && typeof value.allowed === 'boolean') return { type: value.type, allowed: value.allowed };
    if (value?.type === 'prepare-quit') return { type: value.type };
  } catch { /* Invalid local messages cannot run a command. */ }
  return null;
}

export class AgentActivity {
  constructor({ file = null, maxAgeMs = 6 * 60_000, now = Date.now } = {}) {
    this.file = file;
    this.maxAgeMs = maxAgeMs;
    this.now = now;
    this.bots = new Map(); // botId -> { name, since, seen }
    this.connected = false;
    /** Why the companion is stopping for good ('rejected', 'refused', 'replaced', 'halted'): the Mac app must not restart it. */
    this.reason = null;
    /** The linked phone (or browser) controlling this Mac right now, shown on the Mac's indicator. */
    this.controller = null;
    this.quitting = false;
    this.remoteControl = true;
    this.write();
  }
  setController(name) {
    const next = typeof name === 'string' && name.trim() ? name.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 60) : null;
    if (next === this.controller) return;
    this.controller = next;
    this.write();
  }
  event(msg) {
    const botId = String(msg?.botId ?? '');
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(botId)) return false;
    if (msg.active === true) {
      const name = String(msg.name ?? 'A Bot').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 80) || 'A Bot';
      const had = this.bots.get(botId);
      this.bots.set(botId, { name, since: had?.since ?? this.now(), seen: this.now() });
      if (!had || had.name !== name) this.write();
    } else if (this.bots.delete(botId)) this.write();
    return true;
  }
  expire() {
    let changed = false;
    for (const [botId, b] of this.bots) if (this.now() - b.seen > this.maxAgeMs) { this.bots.delete(botId); changed = true; }
    if (changed) this.write();
  }
  setConnected(connected) {
    if (!connected) this.controller = null;
    if (!connected && this.bots.size) this.bots.clear();
    else if (connected === this.connected) return;
    this.connected = connected;
    this.write();
  }
  clear() { this.bots.clear(); this.connected = false; this.controller = null; this.write(); }
  get snapshot() {
    return { v: 1, pid: process.pid, connected: this.connected, active: [...this.bots].map(([botId, b]) => ({ botId, name: b.name, since: b.since })), controller: this.controller, remoteControl: this.remoteControl, quitting: this.quitting, reason: this.reason, updatedAt: this.now() };
  }
  write() {
    if (!this.file) return;
    // Atomic replace, private to this user: the Mac app polls this file.
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.snapshot), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch { try { fs.rmSync(tmp, { force: true }); } catch { /* */ } }
  }
}

/** Notice a clock jump (the computer slept, or the VM was frozen) and call onWake. Returns a stop function. */
export function watchForWake(onWake, { tickMs = 1_000, jumpMs = 5_000, now = Date.now, monotonic = () => performance.now(), setIntervalFn = setInterval, clearIntervalFn = clearInterval } = {}) {
  let tick = now(), mono = monotonic();
  const timer = setIntervalFn(() => {
    const t = now(), m = monotonic();
    // The monotonic gap tells a stalled process (both gaps long) from a wall clock that was stepped (monotonic ~1 s).
    if (t - tick > jumpMs) onWake(t - tick, m - mono);
    tick = t; mono = m;
  }, tickMs);
  timer?.unref?.();
  return () => clearIntervalFn(timer);
}

/** Cloud VMs and the native Mac reconnect right after a wake instead of waiting for the server's ping. */
export const reconnectsOnWake = ({ multi, localDevice }) => !!(multi || localDevice);

export function validateBrowserCdp(raw) {
  const invalid = () => new Error('--browser-cdp must be an explicit loopback http(s)/ws(s) endpoint with no credentials, query, or fragment.');
  if (typeof raw !== 'string' || !raw || raw !== raw.trim() || /[?#\\\s]/.test(raw)) throw invalid();
  let url;
  try { url = new URL(raw); } catch { throw invalid(); }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) || url.username || url.password || raw.includes('@') ||
      !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)) throw invalid();
  // Pin localhost without DNS resolution; no hosts-file or DNS override can send it elsewhere.
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
  return url.href;
}

export async function resolveBrowserCdp(raw) {
  const endpoint = validateBrowserCdp(raw);
  if (endpoint.startsWith('ws:') || endpoint.startsWith('wss:')) return endpoint;
  // Chromium's HTTP discovery can advertise an arbitrary WebSocket URL. Validate that too,
  // and refuse redirects before giving the exact loopback WebSocket endpoint to Playwright.
  const response = await fetch(`${endpoint.replace(/\/+$/, '')}/json/version`, { redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(5000), ...(commandSignal() ? [commandSignal()] : [])]) });
  if (!response.ok) throw new Error('The opted-in loopback browser did not return a CDP endpoint.');
  const data = await response.json();
  const ws = validateBrowserCdp(data.webSocketDebuggerUrl);
  if (!ws.startsWith('ws:') && !ws.startsWith('wss:')) throw new Error('The opted-in browser must advertise a loopback CDP WebSocket.');
  return ws;
}

// Playwright follows WebSocket redirects. A private loopback relay pins the opted-in upstream
// and rejects every non-upgrade response, so even a local endpoint cannot redirect MCP remotely.
export async function createCdpRelay(raw) {
  const endpoint = new URL(validateBrowserCdp(raw));
  if (!['ws:', 'wss:'].includes(endpoint.protocol)) throw new Error('CDP relay requires a loopback WebSocket.');
  endpoint.protocol = endpoint.protocol === 'wss:' ? 'https:' : 'http:';
  const secretPath = `/${randomUUID()}`;
  const sockets = new Set();
  const requests = new Set();
  const server = http.createServer((_req, res) => { res.writeHead(403); res.end(); });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => {}); });
  server.on('upgrade', (request, client, head) => {
    if (request.url !== secretPath) return client.destroy();
    const transport = endpoint.protocol === 'https:' ? https : http;
    const upstream = transport.request(endpoint, { method: 'GET', headers: { ...request.headers, host: endpoint.host }, timeout: 5000 });
    requests.add(upstream);
    upstream.on('close', () => requests.delete(upstream));
    client.on('close', () => upstream.destroy());
    upstream.on('timeout', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    // Includes 30x: never forward a Location header to Playwright.
    upstream.on('response', response => { response.destroy(); client.destroy(); });
    upstream.on('upgrade', (response, remote, remoteHead) => {
      upstream.setTimeout(0); remote.setTimeout(0); client.setTimeout(0);
      sockets.add(remote);
      remote.on('error', () => client.destroy());
      remote.on('close', () => { sockets.delete(remote); client.destroy(); });
      client.on('close', () => remote.destroy());
      const headers = response.rawHeaders.reduce((lines, value, index, all) => index % 2 ? lines : `${lines}${value}: ${all[index + 1]}\r\n`, '');
      client.write(`HTTP/1.1 101 Switching Protocols\r\n${headers}\r\n`);
      if (remoteHead.length) client.write(remoteHead);
      if (head.length) remote.write(head);
      client.pipe(remote); remote.pipe(client);
    });
    upstream.end();
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return {
    endpoint: `ws://127.0.0.1:${server.address().port}${secretPath}`,
    close: () => {
      for (const request of requests) request.destroy();
      for (const socket of sockets) socket.destroy();
      return new Promise(resolve => server.close(resolve));
    },
  };
}

export function findPlaywrightMcp({ explicit, moduleUrl = import.meta.url, execPath = process.execPath } = {}) {
  // The running executable is already native's bundled Node22+. Use it directly for MCP.
  const here = path.dirname(fileURLToPath(moduleUrl));
  const resources = path.resolve(path.dirname(execPath), '..');
  const candidates = explicit ? [explicit] : [
    path.join(here, 'node_modules/@playwright/mcp/cli.js'),
    path.join(here, '../node_modules/@playwright/mcp/cli.js'),
    path.join(resources, 'node_modules/@playwright/mcp/cli.js'),
    path.join(resources, 'playwright/node_modules/@playwright/mcp/cli.js'),
    path.join(here, '../playwright/node_modules/@playwright/mcp/cli.js'),
    path.join(resources, 'companion/node_modules/@playwright/mcp/cli.js'),
    '/usr/lib/node_modules/@playwright/mcp/cli.js',
    '/usr/local/lib/node_modules/@playwright/mcp/cli.js',
  ];
  const found = candidates.find(file => { try { return fs.statSync(file).isFile(); } catch { return false; } });
  return found ? path.resolve(found) : null;
}

/** Minimal stdio MCP client. Closing rejects every waiter immediately. */
export class LocalMcpProcess {
  constructor(cli, args, cwd, { node = process.execPath, external = false } = {}) {
    // Inherited MCP configuration must never silently enable extension/CDP attach, change a
    // profile, or turn stdio into a public HTTP server. Native configuration uses explicit flags.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('PLAYWRIGHT_MCP_') && !['SWARM_TOKEN', 'SWARM_TOKEN_FILE'].includes(name)));
    this.proc = spawn(node, [cli, ...args], { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.external = external;
    this.pending = new Map();
    this.nextId = 0;
    this.dead = false;
    this.exited = new Promise(resolve => { this.resolveExit = resolve; });
    let buffer = '';
    let stderr = '';
    this.proc.stdout.on('data', data => {
      buffer += data;
      for (let index; (index = buffer.indexOf('\n')) >= 0;) {
        const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        const pending = this.pending.get(message.id);
        if (!pending) continue;
        this.pending.delete(message.id); clearTimeout(pending.timer);
        if (message.error) pending.reject(new Error(message.error.message ?? 'Playwright RPC failed')); else pending.resolve(message.result);
      }
    });
    this.proc.stderr.on('data', data => { stderr = (stderr + data).slice(-2000); });
    this.proc.on('error', error => { this.fail(error); this.resolveExit(); });
    this.proc.on('exit', () => { this.fail(new Error(`Playwright stopped${stderr ? `: ${stderr.trim().split('\n').pop()}` : ''}`)); this.resolveExit(); });
    this.proc.stdin.on('error', () => {});
  }
  fail(error) {
    this.dead = true;
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
  }
  request(method, params, timeoutMs = 120_000) {
    if (this.dead) return Promise.reject(new Error('Playwright stopped'));
    checkCommand();
    const signal = commandSignal();
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const abort = () => { void this.close(); };
      const clean = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
      const timer = setTimeout(() => { this.pending.delete(id); clean(); reject(new Error(`Playwright timed out (${method})`)); void this.close(); }, timeoutMs);
      this.pending.set(id, { resolve: value => { clean(); resolve(value); }, reject: error => { clean(); reject(error); }, timer });
      signal?.addEventListener('abort', abort, { once: true });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  async init() {
    await this.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'swarm-companion', version: VERSION } }, 30_000);
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    return this;
  }
  close() {
    if (this.closing) return this.closing;
    this.fail(new Error('Local browser control stopped'));
    const children = descendantPids(this.proc.pid);
    // Never call browser_close (or Browser.close over CDP) for an external browser. Force
    // terminating only our stdio client also prevents its shutdown hooks touching that browser.
    killGroup(this.proc.pid, this.external ? 'SIGKILL' : 'SIGTERM');
    this.closing = (async () => {
      let timer;
      await Promise.race([this.exited, new Promise(resolve => { timer = setTimeout(resolve, 800); })]);
      clearTimeout(timer);
      if (this.proc.exitCode === null && this.proc.signalCode === null) killGroup(this.proc.pid);
      for (const pid of children) killGroup(pid);
      await this.exited;
    })();
    return this.closing;
  }
}

function snapshotText(content, out) {
  try {
    const link = content.filter(item => item.type === 'text').map(item => item.text).join('\n').match(/^- \[Snapshot\]\(([^)]+)\)/m)?.[1];
    if (!link) return '';
    const file = fs.realpathSync(path.resolve(out, link));
    if (!file.startsWith(fs.realpathSync(out) + path.sep) || fs.statSync(file).size > 2 * 1024 * 1024) return '';
    return `### Snapshot\n\`\`\`yaml\n${fs.readFileSync(file, 'utf8')}\n\`\`\``;
  } catch { return ''; }
}

export class DesktopBrowser {
  constructor({ cli, dataDir, chrome, cdp, noSandbox = false, captchaDetector }) {
    this.cli = cli;
    this.dataDir = dataDir;
    this.chrome = chrome;
    this.cdp = cdp;
    this.noSandbox = noSandbox;
    this.captchaDetector = captchaDetector;
    this.sessions = new Map();
    this.closings = new Set();
  }
  get available() { return !!this.cli; }
  async session(botId) {
    checkCommand();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(botId))) throw new Error('bad bot id');
    if (!this.cli) throw new Error('Browser tools require bundled @playwright/mcp. Set --playwright-mcp or PLAYWRIGHT_MCP_CLI to its cli.js; OS desktop tools and shell remain available.');
    let session = this.sessions.get(botId);
    if (session?.mcp?.dead) { await this.close(botId); session = null; }
    if (!session) {
      session = { stopped: false };
      this.sessions.set(botId, session);
      session.start = (async () => {
        const out = path.join(this.dataDir, 'playwright', botId);
        fs.mkdirSync(out, { recursive: true, mode: 0o700 });
        // --desktop has explicit filesystem/shell approval; uploads may use the same local files.
        const args = ['--output-dir', out, '--image-responses', 'allow', '--timeout-settle', '150', '--idle-timeout', '0', '--no-webmcp', '--allow-unrestricted-file-access'];
        if (this.cdp) {
          const endpoint = await resolveBrowserCdp(this.cdp);
          if (session.stopped) throw new Error('Local browser control stopped');
          checkCommand();
          session.relay = await createCdpRelay(endpoint);
          args.push('--cdp-endpoint', session.relay.endpoint);
        }
        else {
          const profile = path.join(this.dataDir, 'desktop-browser-profiles', botId);
          fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
          clearStaleProfileLock(profile);
          // No --headless, --isolated, --port, --extension or user-profile import. Playwright
          // launches headed persistent Chrome and uses a private debugging pipe by default.
          args.push('--browser', 'chrome', '--executable-path', this.chrome(), '--user-data-dir', profile);
          if (this.noSandbox) args.push('--no-sandbox');
        }
        if (session.stopped) throw new Error('Local browser control stopped');
        checkCommand();
        session.out = out;
        session.mcp = new LocalMcpProcess(this.cli, args, out, { external: !!this.cdp });
        await session.mcp.init();
        return session;
      })();
      session.start.catch(() => {
        if (this.sessions.get(botId) === session) void this.close(botId);
        else { void session.mcp?.close(); void session.relay?.close(); }
      });
    }
    return session.start;
  }
  async call(botId, tool, args = {}) {
    checkCommand();
    if (!BROWSER_TOOLS.has(tool)) throw new Error(`Unknown browser tool ${tool}.`);
    const session = await this.session(botId);
    checkCommand();
    const result = await session.mcp.request('tools/call', { name: tool, arguments: args }, 150_000);
    checkCommand();
    let content = result?.content ?? [];
    if (!result?.isError && PAGE_CHANGING.has(tool) && content.some(item => item.type === 'text' && /- \[Snapshot\]\(/.test(item.text))) {
      let text = snapshotText(content, session.out);
      if (!text) {
        const snap = await session.mcp.request('tools/call', { name: 'browser_snapshot', arguments: {} }, 60_000);
        text = (snap?.content ?? []).filter(item => item.type === 'text').map(item => item.text).join('\n');
      }
      content = content.map(item => item.type === 'text' ? { ...item, text: item.text.replace(/- \[Snapshot\]\([^)]*\)\n?/g, '') } : item);
      if (text) content.push({ type: 'text', text });
    } else content = content.map(item => item.type === 'text' ? { ...item, text: item.text.replace(/- \[Snapshot\]\([^)]*\)/g, '- Call browser_snapshot to read the page.') } : item);
    const captcha = !result?.isError && (PAGE_CHANGING.has(tool) || tool === 'browser_snapshot') ? await this.captcha(botId).catch(() => null) : null;
    checkCommand();
    content = content.map(item => item.type === 'text' ? { ...item, text: item.text.replace(/### Ran Playwright code\n```js\n[\s\S]*?\n```\n?/g, '').trim() } : item).filter(item => item.type !== 'text' || item.text);
    return { content, isError: !!result?.isError, captcha };
  }
  async captcha(botId) {
    // A screen check must not open a managed browser before a structured browser action.
    if (!this.captchaDetector || !this.sessions.has(botId)) return null;
    const session = await this.session(botId);
    checkCommand();
    const result = await session.mcp.request('tools/call', { name: 'browser_evaluate', arguments: { function: this.captchaDetector } }, 20_000);
    const text = (result?.content ?? []).filter(item => item.type === 'text').map(item => item.text).join('\n');
    const json = text.match(/### Result\n([\s\S]*?)(?:\n### |$)/)?.[1];
    const found = json ? JSON.parse(json) : null;
    return found?.kind ? found : null;
  }
  close(botId) {
    const session = this.sessions.get(botId);
    if (!session) return;
    this.sessions.delete(botId);
    session.stopped = true;
    const closing = Promise.all([session.mcp?.close(), session.relay?.close()]);
    this.closings.add(closing);
    const done = () => this.closings.delete(closing);
    void closing.then(done, done);
    return closing;
  }
  async closeAll() {
    const pending = [...this.sessions.keys()].map(botId => this.close(botId));
    await Promise.all([...pending, ...this.closings]);
  }
}

// ---------- options ----------

const IS_MAIN = (() => { try { return fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; } })();
const argv = IS_MAIN ? process.argv.slice(2) : [];
const flag = (name) => argv.includes(`--${name}`);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
};
if (flag('help') || flag('h')) {
  console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n\nimport ')[0].split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n'));
  process.exit(0);
}
// GROKBOT_* names are from before the Swarm rename.
const envOpt = (name) => process.env[`SWARM_${name}`] ?? process.env[`GROKBOT_${name}`];
const SERVER = (opt('server', envOpt('SERVER')) ?? '').replace(/\/+$/, '');
const TOKEN_FILE = opt('token-file', envOpt('TOKEN_FILE'));
const TOKEN = IS_MAIN ? opt('token', envOpt('TOKEN')) ?? (TOKEN_FILE && fs.existsSync(TOKEN_FILE) ? fs.readFileSync(TOKEN_FILE, 'utf8').trim() : undefined) : undefined;
const DESKTOP = flag('desktop');
const MULTI = flag('multi');
const LOCAL_DEVICE = flag('local-device');
let BROWSER_CDP;
try {
  BROWSER_CDP = validateDesktopOptions({ desktop: DESKTOP, multi: MULTI, localDevice: LOCAL_DEVICE, browserCdp: flag('browser-cdp') ? opt('browser-cdp', '') : undefined });
} catch (error) { console.error(error.message); process.exit(2); }
const HEADED = flag('headed');
/** Bots' Chrome profiles (and their sign-ins). Before the Swarm rename they lived in ~/.grokbot-companion. */
function defaultDataDir() {
  const current = path.join(os.homedir(), '.swarm-companion');
  const legacy = path.join(os.homedir(), '.grokbot-companion');
  return !fs.existsSync(current) && fs.existsSync(legacy) ? legacy : current;
}
const DATA_DIR = path.resolve(opt('data-dir', defaultDataDir()));
const ALLOW_PRIVATE = flag('allow-private-network');
const NO_SANDBOX = flag('no-sandbox');
/** Close a Bot's browser after this long without browser use (0 = never). Its profile, and so its logins, is kept. */
const IDLE_MS = (() => {
  const raw = Number(opt('idle-minutes', process.env.SWARM_BROWSER_IDLE_CLOSE_MIN ?? (MULTI ? '10' : '30')));
  return Number.isFinite(raw) && raw > 0 ? raw * 60_000 : 0;
})();
/** How often idle browsers are checked (seconds; tests use a short interval). */
const IDLE_SWEEP_MS = Math.max(250, Number(process.env.SWARM_BROWSER_IDLE_SWEEP_SEC ?? 60) * 1000 || 60_000);
/** Set when Swarm's server started this companion ("Use this computer"): exit when that server is gone. */
const PARENT_PID = Number(opt('parent-pid', '0')) || 0;
/** --local-device: where the Swarm Mac app reads which Bots are acting (its private folder). */
const STATUS_FILE = LOCAL_DEVICE && opt('status-file', '') ? path.resolve(opt('status-file', '')) : null;
/** --restarted: the Mac app relaunched this companion on its own. A Stop is only lifted by the user's own Connect. */
const RESTARTED = flag('restarted');
const NATIVE_COMMANDS = LOCAL_DEVICE && flag('native-commands');

if (IS_MAIN && (!SERVER || !TOKEN)) {
  console.error('Usage: node swarm-companion.mjs --server <swarm url> --token <pairing token>\nGet both from Swarm: Settings → Computer → Connect your PC.');
  process.exit(2);
}
if (IS_MAIN && typeof WebSocket !== 'function') {
  console.error(`This needs Node.js 22 or newer (found ${process.version}).`);
  process.exit(2);
}

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

function findChrome(required = true) {
  const explicit = opt('chrome', process.env.CHROME_PATH);
  if (explicit) return explicit;
  const candidates =
    process.platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium', path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome')]
      : process.platform === 'win32'
        ? [
            path.join(process.env.PROGRAMFILES ?? 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
            path.join(process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
            path.join(process.env.LOCALAPPDATA ?? '', 'Google\\Chrome\\Application\\chrome.exe'),
          ]
        : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'];
  const found = candidates.find((p) => p && fs.existsSync(p));
  if (!found) {
    const message = 'Could not find Chrome. Install Google Chrome, or pass --chrome /path/to/chrome.';
    if (!required) throw new Error(message);
    console.error(message);
    process.exit(2);
  }
  return found;
}
const CHROME = !IS_MAIN || DESKTOP && !MULTI ? null : findChrome();

// ---------- URL guard ----------

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase();
    if (v === '::1' || v === '::') return true;
    if (v.startsWith('::ffff:')) return isPrivateIp(v.slice(7));
    return /^f[cd]/.test(v) || /^fe[89ab]/.test(v);
  }
  return false;
}

async function checkUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { try { u = new URL(`https://${raw}`); } catch { throw new Error(`Not a valid URL: ${raw}`); } }
  if (u.href === 'about:blank') return u.href;
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`Only http(s) pages can be opened (not ${u.protocol}).`);
  if (!ALLOW_PRIVATE) {
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const blockedName = host === 'localhost' || /\.(localhost|local|internal|lan|home\.arpa)$/.test(host);
    let blocked = blockedName || isPrivateIp(host);
    if (!blocked && !net.isIP(host)) {
      const addrs = await dns.lookup(host, { all: true }).catch(() => []);
      blocked = addrs.some((a) => isPrivateIp(a.address));
    }
    if (blocked) throw new Error(`${u.hostname} is a local-network address, which this PC's companion blocks. (Start it with --allow-private-network to allow.)`);
  }
  return u.href;
}

// ---------- keys ----------

// [names..., keysym, key, code, windowsVirtualKeyCode, text]
const NAMED = [
  [['return', 'enter', 'kp_enter'], 0xff0d, 'Enter', 'Enter', 13, '\r'],
  [['tab'], 0xff09, 'Tab', 'Tab', 9],
  [['escape', 'esc'], 0xff1b, 'Escape', 'Escape', 27],
  [['backspace'], 0xff08, 'Backspace', 'Backspace', 8],
  [['delete', 'del'], 0xffff, 'Delete', 'Delete', 46],
  [['insert'], 0xff63, 'Insert', 'Insert', 45],
  [['home'], 0xff50, 'Home', 'Home', 36],
  [['end'], 0xff57, 'End', 'End', 35],
  [['page_up', 'pageup', 'prior'], 0xff55, 'PageUp', 'PageUp', 33],
  [['page_down', 'pagedown', 'next'], 0xff56, 'PageDown', 'PageDown', 34],
  [['left', 'arrowleft'], 0xff51, 'ArrowLeft', 'ArrowLeft', 37],
  [['up', 'arrowup'], 0xff52, 'ArrowUp', 'ArrowUp', 38],
  [['right', 'arrowright'], 0xff53, 'ArrowRight', 'ArrowRight', 39],
  [['down', 'arrowdown'], 0xff54, 'ArrowDown', 'ArrowDown', 40],
  [['space'], 0x20, ' ', 'Space', 32, ' '],
  ...Array.from({ length: 12 }, (_, i) => [[`f${i + 1}`], 0xffbe + i, `F${i + 1}`, `F${i + 1}`, 112 + i]),
];
const MODS = {
  shift: { bit: 8, key: 'Shift', code: 'ShiftLeft', keyCode: 16, keysyms: [0xffe1, 0xffe2] },
  ctrl: { bit: 2, key: 'Control', code: 'ControlLeft', keyCode: 17, keysyms: [0xffe3, 0xffe4] },
  alt: { bit: 1, key: 'Alt', code: 'AltLeft', keyCode: 18, keysyms: [0xffe9, 0xffea] },
  meta: { bit: 4, key: 'Meta', code: 'MetaLeft', keyCode: 91, keysyms: [0xffe7, 0xffe8, 0xffeb, 0xffec] },
};
const MOD_ALIASES = { shift: 'shift', ctrl: 'ctrl', control: 'ctrl', control_l: 'ctrl', control_r: 'ctrl', alt: 'alt', alt_l: 'alt', alt_r: 'alt', option: 'alt', meta: 'meta', super: 'meta', super_l: 'meta', cmd: 'meta', command: 'meta', win: 'meta', shift_l: 'shift', shift_r: 'shift' };
const PUNCT = { '-': ['Minus', 189], '=': ['Equal', 187], ',': ['Comma', 188], '.': ['Period', 190], '/': ['Slash', 191], ';': ['Semicolon', 186], "'": ['Quote', 222], '[': ['BracketLeft', 219], ']': ['BracketRight', 221], '\\': ['Backslash', 220], '`': ['Backquote', 192] };
const PUNCT_NAMES = { minus: '-', equal: '=', comma: ',', period: '.', slash: '/', semicolon: ';', apostrophe: "'", bracketleft: '[', bracketright: ']', backslash: '\\', grave: '`', plus: '+', asterisk: '*', at: '@', numbersign: '#', dollar: '$', percent: '%', ampersand: '&', parenleft: '(', parenright: ')', question: '?', exclam: '!', colon: ':', underscore: '_', quotedbl: '"', less: '<', greater: '>' };

function charDef(ch) {
  const up = ch.toUpperCase();
  if (/^[a-z]$/i.test(ch)) return { key: ch, code: `Key${up}`, keyCode: up.charCodeAt(0), text: ch };
  if (/^[0-9]$/.test(ch)) return { key: ch, code: `Digit${ch}`, keyCode: ch.charCodeAt(0), text: ch };
  const p = PUNCT[ch];
  return { key: ch, code: p?.[0] ?? '', keyCode: p?.[1] ?? 0, text: ch };
}

/** A key from an X11-style name ("Return", "a", "Page_Down", "minus"). */
function keyByName(name) {
  const n = name.toLowerCase();
  const named = NAMED.find((k) => k[0].includes(n));
  if (named) return { key: named[2], code: named[3], keyCode: named[4], text: named[5] };
  if (PUNCT_NAMES[n]) return charDef(PUNCT_NAMES[n]);
  if ([...name].length === 1) return charDef(name);
  throw new Error(`Unknown key "${name}". Use X11 names like Return, Tab, Escape, BackSpace, Page_Down, F5, or single characters.`);
}

/** A key from a keysym (live viewer). Returns { mod } for modifier keys, or null if unknown. */
function keyBySym(sym) {
  for (const [name, m] of Object.entries(MODS)) if (m.keysyms.includes(sym)) return { mod: name };
  const named = NAMED.find((k) => k[1] === sym);
  if (named) return { key: named[2], code: named[3], keyCode: named[4], text: named[5] };
  if (sym === 0xff8d) return keyByName('Return');
  let cp = null;
  if ((sym >= 0x20 && sym <= 0x7e) || (sym >= 0xa0 && sym <= 0xff)) cp = sym;
  else if (sym >= 0x01000100 && sym <= 0x0110ffff) cp = sym - 0x01000000;
  return cp === null ? null : charDef(String.fromCodePoint(cp));
}

const EDIT_COMMANDS = { 'ctrl+a': 'selectAll', 'meta+a': 'selectAll', 'ctrl+z': 'undo', 'meta+z': 'undo', 'ctrl+shift+z': 'redo', 'ctrl+y': 'redo', 'meta+shift+z': 'redo' };

// ---------- DevTools protocol over a pipe ----------

class Cdp {
  constructor(write, read) {
    this.write = write;
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Set();
    this.closed = false;
    let buf = '';
    read.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let i;
      while ((i = buf.indexOf('\0')) >= 0) {
        const raw = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let msg;
        try { msg = JSON.parse(raw); } catch { continue; }
        if (msg.id !== undefined) {
          const p = this.pending.get(msg.id);
          if (!p) continue;
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
          else p.resolve(msg.result ?? {});
        } else {
          for (const fn of this.listeners) fn(msg.method, msg.params ?? {}, msg.sessionId);
        }
      }
    });
    read.on('close', () => this.fail(new Error('browser closed')));
    write.on('error', () => {});
  }
  send(method, params = {}, sessionId, timeoutMs = 30_000) {
    if (this.closed) return Promise.reject(new Error('browser closed'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timed out`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.write.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
    });
  }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  fail(err) {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(err); }
    this.pending.clear();
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- one Chrome per Bot ----------

/**
 * Chrome refuses a profile whose lock names another host or a dead process (after a crash, a
 * reboot, or a hostname change, which is common on Macs). Each profile belongs to this companion
 * alone, so clear a lock unless a live Chrome on this machine still holds it.
 */
function clearStaleProfileLock(profile) {
  let target;
  try { target = fs.readlinkSync(path.join(profile, 'SingletonLock')); } catch { return; }
  const m = target.match(/^(.*)-(\d+)$/);
  if (m && m[1] === os.hostname()) {
    let alive = false;
    try { process.kill(Number(m[2]), 0); alive = true; } catch { /* not running */ }
    if (alive) throw new Error(`This Bot's browser profile is in use by another Chrome (process ${m[2]}). Stop the other companion or close that browser.`);
  }
  for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) fs.rmSync(path.join(profile, f), { force: true });
}

class BotBrowser {
  constructor(botId, onFrame, onExit) {
    this.botId = botId;
    this.onFrame = onFrame;
    this.onExit = onExit;
    this.pages = []; // { targetId, sessionId } in open order
    this.active = null;
    this.attaching = new Map(); // targetId -> Promise
    this.screencasting = false;
    this.mods = 0;
    this.lastUsed = Date.now();
    this.dead = false;
  }

  async start() {
    const profile = path.join(DATA_DIR, 'profiles', this.botId);
    fs.mkdirSync(profile, { recursive: true });
    clearStaleProfileLock(profile);
    const args = [
      '--remote-debugging-pipe',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      '--disable-features=Translate,MediaRouter,OptimizationHints',
      '--hide-crash-restore-bubble',
      `--window-size=${W},${H}`,
      ...(HEADED ? [] : ['--headless=new']),
      ...(NO_SANDBOX ? ['--no-sandbox'] : []),
      ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
      ...(process.platform === 'linux' ? ['--password-store=basic'] : []),
      'about:blank',
    ];
    this.proc = spawn(CHROME, args, { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
    let stderr = '';
    this.proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    this.proc.on('exit', (code) => {
      this.dead = true;
      const why = stderr.split('\n').map((l) => l.replace(/^\[[^\]]*\]\s*/, '').trim()).filter(Boolean).at(-1);
      this.cdp?.fail(new Error(`Chrome exited${code ? ` (code ${code})` : ''}${why && code ? `: ${why.slice(0, 300)}` : ''}`));
      if (!this.closing && code) log(`Browser for ${this.botId} exited (${code}). ${why ?? ''}`);
      this.onExit(this);
    });
    this.proc.on('error', (e) => { log(`Could not start Chrome: ${e.message}`); });
    this.cdp = new Cdp(this.proc.stdio[3], this.proc.stdio[4]);
    this.cdp.on((method, params, sessionId) => this.onEvent(method, params, sessionId));

    await this.cdp.send('Browser.getVersion', {}, undefined, 20_000);
    await this.cdp.send('Browser.setDownloadBehavior', { behavior: 'deny' }).catch(() => {});
    await this.cdp.send('Target.setDiscoverTargets', { discover: true });
    const { targetInfos } = await this.cdp.send('Target.getTargets');
    const first = targetInfos.find((t) => t.type === 'page');
    const targetId = first ? first.targetId : (await this.cdp.send('Target.createTarget', { url: 'about:blank' })).targetId;
    await this.attach(targetId);
    this.ready = true;
  }

  attach(targetId) {
    if (!this.attaching.has(targetId)) this.attaching.set(targetId, this.doAttach(targetId));
    return this.attaching.get(targetId);
  }

  async doAttach(targetId) {
    const { sessionId } = await this.cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await Promise.all([
      this.cdp.send('Page.enable', {}, sessionId),
      this.cdp.send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false }, sessionId),
      this.cdp.send('Page.setInterceptFileChooserDialog', { enabled: true }, sessionId).catch(() => {}),
    ]);
    const page = { targetId, sessionId };
    this.pages.push(page);
    await this.activate(page);
  }

  async activate(page) {
    const prev = this.active;
    this.active = page;
    await this.cdp.send('Target.activateTarget', { targetId: page.targetId }).catch(() => {});
    await this.cdp.send('Page.bringToFront', {}, page.sessionId).catch(() => {});
    if (this.screencasting) {
      if (prev && prev !== page) await this.cdp.send('Page.stopScreencast', {}, prev.sessionId).catch(() => {});
      await this.startScreencast();
    }
  }

  onEvent(method, params, sessionId) {
    if (method === 'Target.targetCreated' && params.targetInfo?.type === 'page' && this.ready && !this.attaching.has(params.targetInfo.targetId)) {
      // A page opened a new tab or popup: follow it.
      this.attach(params.targetInfo.targetId).catch(() => {});
    } else if (method === 'Target.targetDestroyed' || (method === 'Target.detachedFromTarget' && params.targetId)) {
      const id = params.targetId;
      const i = this.pages.findIndex((p) => p.targetId === id);
      if (i < 0) return;
      const [gone] = this.pages.splice(i, 1);
      if (this.active === gone) {
        this.active = null;
        const next = this.pages.at(-1);
        if (next) this.activate(next).catch(() => {});
        else this.cdp.send('Target.createTarget', { url: 'about:blank' }).then((r) => this.attach(r.targetId)).catch(() => {});
      }
    } else if (method === 'Page.javascriptDialogOpening') {
      // Clear informational alerts. Confirm/prompt/beforeunload may authorize a destructive
      // action or discard work; cancel those in this screenshot-only browser.
      this.cdp.send('Page.handleJavaScriptDialog', { accept: params.type === 'alert', promptText: '' }, sessionId).catch(() => {});
    } else if (method === 'Page.screencastFrame') {
      this.cdp.send('Page.screencastFrameAck', { sessionId: params.sessionId }, sessionId).catch(() => {});
      if (this.screencasting && sessionId === this.active?.sessionId) this.onFrame(this.botId, params.data);
    }
  }

  get s() {
    if (!this.active) throw new Error('No open tab.');
    return this.active.sessionId;
  }

  async screenshot() {
    const { data } = await this.cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 75 }, this.s, 30_000);
    return { data, width: W, height: H };
  }

  waitFor(methods, sessionId, ms) {
    return new Promise((resolve) => {
      const off = this.cdp.on((m, _p, s) => { if (methods.includes(m) && s === sessionId) { off(); clearTimeout(t); resolve(true); } });
      const t = setTimeout(() => { off(); resolve(false); }, ms);
    });
  }

  async open(rawUrl) {
    const url = await checkUrl(rawUrl);
    const s = this.s;
    const loaded = this.waitFor(['Page.loadEventFired', 'Page.navigatedWithinDocument'], s, 20_000);
    const r = await this.cdp.send('Page.navigate', { url }, s, 30_000);
    if (r.errorText) throw new Error(`Couldn't open ${url}: ${r.errorText}`);
    await loaded;
    return { url };
  }

  mouse(type, x, y, extra = {}) {
    return this.cdp.send('Input.dispatchMouseEvent', { type, x, y, modifiers: this.mods, button: 'none', buttons: 0, clickCount: 0, ...extra }, this.s);
  }

  async click({ x, y, button = 'left', double = false }) {
    const buttons = { left: 1, right: 2, middle: 4 }[button] ?? 1;
    await this.mouse('mouseMoved', x, y);
    for (let n = 1; n <= (double ? 2 : 1); n++) {
      await this.mouse('mousePressed', x, y, { button, buttons, clickCount: n });
      await this.mouse('mouseReleased', x, y, { button, buttons: 0, clickCount: n });
    }
  }

  async drag({ start_x, start_y, end_x, end_y }) {
    await this.mouse('mouseMoved', start_x, start_y);
    await this.mouse('mousePressed', start_x, start_y, { button: 'left', buttons: 1, clickCount: 1 });
    for (let i = 1; i <= 10; i++) {
      await this.mouse('mouseMoved', start_x + ((end_x - start_x) * i) / 10, start_y + ((end_y - start_y) * i) / 10, { buttons: 1 });
      await sleep(15);
    }
    await this.mouse('mouseReleased', end_x, end_y, { button: 'left', buttons: 0, clickCount: 1 });
  }

  async scroll({ x, y, direction, amount = 3 }) {
    await this.mouse('mouseMoved', x, y);
    await this.mouse('mouseWheel', x, y, { deltaX: 0, deltaY: (direction === 'up' ? -1 : 1) * 100 * Math.max(1, Math.min(Number(amount) || 3, 30)) });
  }

  keyEvent(type, def, modifiers, commands) {
    const text = type === 'keyDown' ? def.text : undefined;
    return this.cdp.send('Input.dispatchKeyEvent', {
      type: type === 'keyDown' && !text ? 'rawKeyDown' : type,
      modifiers,
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      nativeVirtualKeyCode: def.keyCode,
      ...(text ? { text, unmodifiedText: text } : {}),
      ...(commands ? { commands } : {}),
    }, this.s);
  }

  async type(text) {
    const parts = String(text).split('\n');
    for (let i = 0; i < parts.length; i++) {
      if (parts[i]) await this.cdp.send('Input.insertText', { text: parts[i] }, this.s);
      if (i < parts.length - 1) await this.press(keyByName('Return'), 0);
    }
  }

  async press(def, mods, commands) {
    await this.keyEvent('keyDown', def, mods, commands);
    await this.keyEvent('keyUp', def, mods);
  }

  async history(delta) {
    const { currentIndex, entries } = await this.cdp.send('Page.getNavigationHistory', {}, this.s);
    const e = entries[currentIndex + delta];
    if (!e) return { note: delta < 0 ? 'There is no previous page.' : 'There is no next page.' };
    await this.cdp.send('Page.navigateToHistoryEntry', { entryId: e.id }, this.s);
    await sleep(800);
    return {};
  }

  async key(keys) {
    const parts = String(keys).split('+').map((p) => p.trim()).filter(Boolean);
    if (!parts.length) throw new Error('No key given.');
    const mods = parts.slice(0, -1).map((m) => {
      const k = MOD_ALIASES[m.toLowerCase()];
      if (!k) throw new Error(`Unknown modifier "${m}".`);
      return k;
    });
    const main = parts.at(-1);
    const combo = [...[...new Set(mods)].sort(), main.toLowerCase()].join('+');
    // Browser-level shortcuts: there is no browser UI to receive them, so do them directly.
    switch (combo) {
      case 'alt+left': return this.history(-1);
      case 'alt+right': return this.history(1);
      case 'f5': case 'ctrl+r': case 'meta+r': await this.cdp.send('Page.reload', {}, this.s); await sleep(800); return {};
      case 'ctrl+t': case 'meta+t': { const { targetId } = await this.cdp.send('Target.createTarget', { url: 'about:blank' }); await this.attach(targetId); return {}; }
      case 'ctrl+w': case 'meta+w': {
        if (this.pages.length > 1) await this.cdp.send('Target.closeTarget', { targetId: this.active.targetId });
        else await this.cdp.send('Page.navigate', { url: 'about:blank' }, this.s);
        await sleep(300);
        return {};
      }
      case 'ctrl+tab': case 'ctrl+shift+tab': {
        const i = this.pages.indexOf(this.active);
        const next = this.pages[(i + (combo === 'ctrl+tab' ? 1 : -1) + this.pages.length) % this.pages.length];
        await this.activate(next);
        return {};
      }
      case 'ctrl+l': case 'meta+l': case 'f6':
        return { note: 'This browser has no address bar; use open_browser to go to a URL.' };
      case 'ctrl+v': case 'meta+v': case 'ctrl+shift+v':
        return { note: "Pasting isn't available (the clipboard belongs to the user's PC); type the text with computer_type instead." };
    }
    const def = keyByName(main);
    let bits = 0;
    for (const m of mods) {
      bits |= MODS[m].bit;
      await this.keyEvent('keyDown', MODS[m], bits);
    }
    const textAllowed = !(bits & (MODS.ctrl.bit | MODS.alt.bit | MODS.meta.bit));
    await this.press(textAllowed ? (bits & MODS.shift.bit && def.text ? { ...def, text: def.text.toUpperCase(), key: def.key.length === 1 ? def.key.toUpperCase() : def.key } : def) : { ...def, text: undefined }, bits, EDIT_COMMANDS[combo] ? [EDIT_COMMANDS[combo]] : undefined);
    for (const m of [...mods].reverse()) {
      bits &= ~MODS[m].bit;
      await this.keyEvent('keyUp', MODS[m], bits);
    }
    return {};
  }

  // Live viewer input (someone took control in Swarm).
  async input(p) {
    if (p.kind === 'mouse') {
      await this.mouse(p.type, p.x, p.y, { button: p.button ?? 'none', buttons: p.buttons ?? 0, clickCount: p.clickCount ?? (p.type === 'mouseMoved' ? 0 : 1) });
    } else if (p.kind === 'wheel') {
      await this.mouse('mouseWheel', p.x, p.y, { deltaX: 0, deltaY: p.deltaY });
    } else if (p.kind === 'key') {
      const def = keyBySym(p.keysym >>> 0);
      if (!def) return;
      if (def.mod) {
        const m = MODS[def.mod];
        this.mods = p.down ? this.mods | m.bit : this.mods & ~m.bit;
        await this.keyEvent(p.down ? 'keyDown' : 'keyUp', m, this.mods);
        return;
      }
      const textAllowed = !(this.mods & (MODS.ctrl.bit | MODS.alt.bit | MODS.meta.bit));
      if (!textAllowed && def.key.length === 1 && p.down) {
        const combo = [...Object.entries(MODS).filter(([, m]) => this.mods & m.bit).map(([k]) => k).sort(), def.key.toLowerCase()].join('+');
        if (EDIT_COMMANDS[combo]) return this.keyEvent('keyDown', { ...def, text: undefined }, this.mods, [EDIT_COMMANDS[combo]]);
      }
      await this.keyEvent(p.down ? 'keyDown' : 'keyUp', textAllowed ? def : { ...def, text: undefined }, this.mods);
    }
  }

  async startScreencast() {
    this.screencasting = true;
    // Chrome emits changed frames; skipping every Nth can suppress the only update after a click.
    if (this.active) await this.cdp.send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: W, maxHeight: H, everyNthFrame: 1 }, this.active.sessionId);
  }

  async stopScreencast() {
    this.screencasting = false;
    if (this.active) await this.cdp.send('Page.stopScreencast', {}, this.active.sessionId).catch(() => {});
  }

  close() {
    this.closing = true;
    this.cdp?.fail(new Error('closed'));
    try { this.proc?.kill(); } catch { /* gone */ }
  }
}

// ---------- full desktop (--desktop) ----------

const MAX_SHOT_W = Math.max(640, Number(opt('max-width', '1280')) || 1280);
const bounded = (value, fallback, min, max) => Number.isFinite(Number(value)) ? Math.max(min, Math.min(max, Math.round(Number(value)))) : fallback;
const VIEWER_FPS = bounded(opt('viewer-fps', process.env.SWARM_VIEWER_FPS ?? '20'), 20, 1, 60);
const CONTROL_FPS = bounded(opt('control-fps', process.env.SWARM_CONTROL_FPS ?? '20'), 20, 1, 60);
const VIEWER_BUDGET_FPS = bounded(process.env.SWARM_VIEWER_BUDGET_FPS ?? '20', 20, 1, 120);
const VIEWER_WIDTH = bounded(opt('viewer-width', process.env.SWARM_VIEWER_WIDTH ?? '1920'), 1920, 640, 3840);
const watchedDesktops = new Set();

// Share one VM-wide capture budget across watched displays; viewers of the same display share its encoder.
function balanceDesktopStreams() {
  const total = [...watchedDesktops].reduce((n, d) => n + d.requestedFps, 0);
  const weight = [...watchedDesktops].reduce((n, d) => n + d.streamWeight, 0);
  for (const d of watchedDesktops) d.setStreamFps(total <= VIEWER_BUDGET_FPS ? d.requestedFps : Math.min(d.requestedFps, VIEWER_BUDGET_FPS * d.streamWeight / weight));
}

/** One encoder per watched display. Its stdout is a bounded sequence of complete JPEGs. */
function streamDesktop(display, size, fps, onFrame) {
  const encoder = spawn(process.env.SWARM_FFMPEG ?? 'ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-filter_threads', '1', '-f', 'x11grab', '-draw_mouse', '1',
    '-framerate', String(fps), '-video_size', `${size.w}x${size.h}`, '-i', display,
    '-an', '-vf', `scale=${Math.min(VIEWER_WIDTH, size.w)}:-2`,
    '-c:v', 'mjpeg', '-q:v', '5', '-threads', '1', '-f', 'image2pipe', 'pipe:1',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  // Yield CPU to Chrome and agent tools under contention; spare CPU can still make the viewer smooth.
  if (encoder.pid) { try { os.setPriority(encoder.pid, 10); } catch { /* best effort on restricted hosts */ } }
  let buffer = Buffer.alloc(0), stderr = '', stopped = false, settled = false;
  let watchdog;
  let finish;
  const done = new Promise((resolve, reject) => {
    finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      encoder.kill('SIGKILL');
      if (error && !stopped) reject(error); else resolve();
    };
  });
  const arm = () => { clearTimeout(watchdog); watchdog = setTimeout(() => finish(new Error('Desktop encoder stopped producing frames')), Math.max(5000, 3000 / fps)); };
  arm();
  encoder.on('error', finish);
  encoder.on('close', () => finish(new Error(`Desktop encoder exited: ${stderr.trim().slice(-300)}`)));
  encoder.stderr.on('data', (data) => { stderr = (stderr + data).slice(-1000); });
  encoder.stdout.on('data', (data) => {
    if (settled) return;
    let from = Math.max(0, buffer.length - 1); // markers can cross chunk boundaries
    buffer = Buffer.concat([buffer, data]);
    if (buffer.length > 16 * 1024 * 1024) return finish(new Error('Desktop encoder frame exceeded limit'));
    for (;;) {
      const end = buffer.indexOf(Buffer.from([0xff, 0xd9]), from);
      if (end < 0) break;
      const frame = buffer.subarray(0, end + 2);
      buffer = buffer.subarray(end + 2);
      from = 0;
      if (frame[0] !== 0xff || frame[1] !== 0xd8) return finish(new Error('Invalid desktop encoder frame'));
      arm();
      onFrame(frame);
    }
  });
  return { done, stop: () => { stopped = true; finish(); } };
}

/** Run a program; resolves with stdout (Buffer), rejects with its stderr. */
function exec(cmd, args, { input, timeoutMs = 30_000, env } = {}) {
  checkCommand();
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { detached: true, stdio: ['pipe', 'pipe', 'pipe'], ...(env ? { env } : {}) });
    cancelChild(p);
    const out = [];
    let err = '';
    const t = setTimeout(() => { killGroup(p.pid); reject(new Error(`${path.basename(cmd)} timed out`)); }, timeoutMs);
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    p.on('error', (e) => { clearTimeout(t); reject(e.code === 'ENOENT' ? new Error(`${cmd} isn't installed on this computer.`) : e); });
    p.on('close', (code) => {
      clearTimeout(t);
      const stdout = Buffer.concat(out);
      if (code === 0) resolve(stdout);
      else reject(new Error((err.trim() || stdout.toString().trim() || `${path.basename(cmd)} exited with code ${code}`).slice(0, 500)));
    });
    p.stdin.on('error', () => {});
    p.stdin.end(input ?? undefined);
  });
}

function jpegSize(b) {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) { i++; continue; }
    const marker = b[i + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    i += 2 + b.readUInt16BE(i + 2);
  }
  return null;
}

// Keys for the desktop, as canonical X11 keysym names (or single characters).
const KEY_CANON = {
  return: 'Return', enter: 'Return', kp_enter: 'Return', tab: 'Tab', escape: 'Escape', esc: 'Escape', backspace: 'BackSpace',
  delete: 'Delete', del: 'Delete', insert: 'Insert', home: 'Home', end: 'End', page_up: 'Page_Up', pageup: 'Page_Up', prior: 'Page_Up',
  page_down: 'Page_Down', pagedown: 'Page_Down', next: 'Page_Down', left: 'Left', arrowleft: 'Left', up: 'Up', arrowup: 'Up',
  right: 'Right', arrowright: 'Right', down: 'Down', arrowdown: 'Down', space: 'space',
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i + 1}`, `F${i + 1}`])),
};
const CHAR_NAMES = Object.fromEntries(Object.entries(PUNCT_NAMES).map(([name, ch]) => [ch, name]));

/** "ctrl+shift+t" -> { mods: ['ctrl','shift'], name: 't' }; a bare modifier ("cmd") -> { mods: ['meta'], name: null }. */
function parseCombo(keys) {
  const parts = String(keys).split('+').map((p) => p.trim()).filter(Boolean);
  if (String(keys).trim().endsWith('++') || String(keys).trim() === '+') parts.push('+');
  if (!parts.length) throw new Error('No key given.');
  const mods = parts.slice(0, -1).map((m) => {
    const k = MOD_ALIASES[m.toLowerCase()];
    if (!k) throw new Error(`Unknown modifier "${m}".`);
    return k;
  });
  const main = parts.at(-1);
  const lower = main.toLowerCase();
  const name = KEY_CANON[lower] ?? PUNCT_NAMES[lower] ?? ([...main].length === 1 ? main : null);
  if (name) return { mods: [...new Set(mods)], name };
  if (MOD_ALIASES[lower]) return { mods: [...new Set([...mods, MOD_ALIASES[lower]])], name: null };
  throw new Error(`Unknown key "${main}". Use X11 names like Return, Tab, Escape, BackSpace, Page_Down, F5, or single characters.`);
}

// --- macOS: screencapture + sips for pictures, CoreGraphics events (through JXA) for input ---

const MAC_KEYS = { Return: 36, Tab: 48, space: 49, BackSpace: 51, Escape: 53, Delete: 117, Insert: 114, Home: 115, End: 119, Page_Up: 116, Page_Down: 121, Left: 123, Right: 124, Down: 125, Up: 126, F1: 122, F2: 120, F3: 99, F4: 118, F5: 96, F6: 97, F7: 98, F8: 100, F9: 101, F10: 109, F11: 103, F12: 111 };
const MAC_CHARS = { a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17, 1: 18, 2: 19, 3: 20, 4: 21, 6: 22, 5: 23, '=': 24, 9: 25, 7: 26, '-': 27, 8: 28, 0: 29, ']': 30, o: 31, u: 32, '[': 33, i: 34, p: 35, l: 37, j: 38, "'": 39, k: 40, ';': 41, '\\': 42, ',': 43, '/': 44, n: 45, m: 46, '.': 47, '`': 50, ' ': 49 };
const MAC_SHIFTED = { '!': '1', '@': '2', '#': '3', $: '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0', _: '-', '+': '=', '{': '[', '}': ']', '|': '\\', ':': ';', '"': "'", '<': ',', '>': '.', '?': '/', '~': '`' };
const MAC_MODS = { shift: { code: 56, flag: 0x20000 }, ctrl: { code: 59, flag: 0x40000 }, alt: { code: 58, flag: 0x80000 }, meta: { code: 55, flag: 0x100000 } };

/** A key name or character -> { code, shift } (US layout), or null. */
function macKey(name) {
  if (MAC_KEYS[name] !== undefined) return { code: MAC_KEYS[name], shift: false };
  if (MAC_CHARS[name] !== undefined) return { code: MAC_CHARS[name], shift: false };
  if (/^[A-Z]$/.test(name)) return { code: MAC_CHARS[name.toLowerCase()], shift: true };
  if (MAC_SHIFTED[name]) return { code: MAC_CHARS[MAC_SHIFTED[name]], shift: true };
  return null;
}

// One osascript run executes a batch of input events, so a click or a burst of viewer input is one process.
export const JXA_INPUT = `ObjC.import('CoreGraphics'); ObjC.import('ApplicationServices');
function run(argv) {
  if (!$.AXIsProcessTrusted()) return 'NO_ACCESSIBILITY';
  var acts = JSON.parse(argv[0]);
  for (var i = 0; i < acts.length; i++) {
    var a = acts[i], e = null;
    if (a.t === 'm') { e = $.CGEventCreateMouseEvent(null, a.type, { x: a.x, y: a.y }, a.b || 0); if (a.c) $.CGEventSetIntegerValueField(e, 1, a.c); if (a.flags) $.CGEventSetFlags(e, a.flags); }
    else if (a.t === 'k') { e = $.CGEventCreateKeyboardEvent(null, a.code, a.down); $.CGEventSetFlags(e, a.flags || 0); }
    else if (a.t === 's') { try { e = $.CGEventCreateScrollWheelEvent2(null, 1, 2, a.dy, 0, 0); } catch (err) { e = $.CGEventCreateScrollWheelEvent(null, 1, 1, a.dy); } }
    else if (a.t === 'wait') delay(a.s);
    if (e) { $.CGEventPost(0, e); delay(0.008); }
  }
  return 'ok';
}`;

export const MAC_NO_AX = "macOS has not granted Accessibility permission. Open System Settings → Privacy & Security → Accessibility and enable Swarm, then retry. If you launched the companion manually, enable the launching app (Terminal, iTerm, or Conductor) instead.";
export const MAC_NO_SCREEN = "macOS has not granted Screen Recording permission. Open System Settings → Privacy & Security → Screen & System Audio Recording (Screen Recording on older macOS) and enable Swarm, then quit and reopen Swarm. For a manual companion launch, enable and restart the launching app (Terminal, iTerm, or Conductor) instead.";
// CoreGraphics exposes CGPreflightScreenCaptureAccess without JXA bridge metadata on some
// macOS releases. Bind it explicitly; an unavailable probe must not prevent shell/browser startup.
// These probes only read permission status. They never capture a screen, send input, or prompt.
export const MAC_PERMISSION_PROBE = `
ObjC.import('CoreGraphics'); ObjC.import('ApplicationServices');
var result = { accessibility: null, screen: null, errors: {} };
try { result.accessibility = !!$.AXIsProcessTrusted(); }
catch (error) { result.errors.accessibility = String(error); }
try {
  ObjC.bindFunction('CGPreflightScreenCaptureAccess', ['bool', []]);
  result.screen = !!$.CGPreflightScreenCaptureAccess();
} catch (error) { result.errors.screen = String(error); }
JSON.stringify(result);
`;
export const MAC_SCREEN_PROBE = `
ObjC.import('CoreGraphics'); ObjC.import('ApplicationServices');
ObjC.bindFunction('CGPreflightScreenCaptureAccess', ['bool', []]);
JSON.stringify({ screen: !!$.CGPreflightScreenCaptureAccess() });
`;

let shotSeq = 0;

/** Regular (Dock) apps that are running, and which one is in front. Reads only; no Automation permission. */
export const MAC_RUNNING_APPS = `ObjC.import('AppKit');
var apps = $.NSWorkspace.sharedWorkspace.runningApplications, out = [];
for (var i = 0; i < apps.count; i++) { var a = apps.objectAtIndex(i); if (a.activationPolicy == 0 && a.localizedName) out.push({ name: ObjC.unwrap(a.localizedName), active: !!a.active }); }
JSON.stringify(out);`;
const MAC_APP_FOLDERS = ['/Applications', '/Applications/Utilities', '/System/Applications', '/System/Applications/Utilities', path.join(os.homedir(), 'Applications')];

export const macBackend = {
  name: 'macOS',
  async size() {
    const out = await exec('/usr/bin/osascript', ['-l', 'JavaScript', '-e', "ObjC.import('AppKit'); var f = $.NSScreen.screens.objectAtIndex(0).frame; JSON.stringify({ w: f.size.width, h: f.size.height })"]);
    return JSON.parse(out.toString());
  },
  async capture(width, quality, execute = exec) {
    let permission;
    try {
      permission = JSON.parse((await execute('/usr/bin/osascript', ['-l', 'JavaScript', '-e', MAC_SCREEN_PROBE])).toString());
    } catch { throw new Error(`Could not verify macOS Screen Recording permission. ${MAC_NO_SCREEN}`); }
    // Fail closed: neither a denied permission nor an unavailable probe permits capture.
    if (permission.screen !== true) throw new Error(MAC_NO_SCREEN);
    const tmp = path.join(os.tmpdir(), `swarm-shot-${process.pid}-${++shotSeq}`);
    try {
      await execute('/usr/sbin/screencapture', ['-x', '-m', '-t', 'jpg', `${tmp}.jpg`], { timeoutMs: 20_000 }).catch((e) => { throw new Error(`${MAC_NO_SCREEN} (${e.message})`); });
      if (!fs.existsSync(`${tmp}.jpg`)) throw new Error(MAC_NO_SCREEN);
      await execute('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', String(quality), '--resampleWidth', String(width), `${tmp}.jpg`, '--out', `${tmp}-s.jpg`], { timeoutMs: 20_000 });
      return fs.readFileSync(`${tmp}-s.jpg`);
    } finally {
      fs.rmSync(`${tmp}.jpg`, { force: true });
      fs.rmSync(`${tmp}-s.jpg`, { force: true });
    }
  },
  /** Run a batch of portable input ops. `state.flags` holds modifiers held down from the live viewer. */
  async run(ops, state) {
    const acts = [];
    const flush = async () => {
      if (!acts.length) return;
      const out = (await exec('/usr/bin/osascript', ['-l', 'JavaScript', '-e', JXA_INPUT, JSON.stringify(acts.splice(0))], { timeoutMs: 60_000 })).toString().trim();
      if (out === 'NO_ACCESSIBILITY') throw new Error(MAC_NO_AX);
    };
    const BTN = { left: 0, right: 1, middle: 2 };
    const DOWN = [1, 3, 25], UP = [2, 4, 26], DRAG = [6, 7, 27];
    for (const o of ops) {
      if (o.op === 'move') acts.push({ t: 'm', type: o.drag ? DRAG[BTN[o.drag] ?? 0] : 5, x: o.x, y: o.y, b: BTN[o.drag] ?? 0, flags: state.flags });
      else if (o.op === 'down' || o.op === 'up') acts.push({ t: 'm', type: (o.op === 'down' ? DOWN : UP)[BTN[o.button] ?? 0], x: o.x, y: o.y, b: BTN[o.button] ?? 0, c: o.count ?? 1, flags: state.flags });
      else if (o.op === 'scroll') {
        acts.push({ t: 'm', type: 5, x: o.x, y: o.y, b: 0 });
        acts.push({ t: 's', dy: -o.notches * 4 });
      } else if (o.op === 'combo') {
        const k = o.name === null ? null : macKey(o.name);
        if (o.name !== null && !k) throw new Error(`The key "${o.name}" isn't available on macOS.`);
        let flags = state.flags;
        const mods = [...o.mods, ...(k?.shift && !o.mods.includes('shift') ? ['shift'] : [])];
        for (const m of mods) { flags |= MAC_MODS[m].flag; acts.push({ t: 'k', code: MAC_MODS[m].code, down: true, flags }); }
        if (k) { acts.push({ t: 'k', code: k.code, down: true, flags }); acts.push({ t: 'k', code: k.code, down: false, flags }); }
        for (const m of [...mods].reverse()) { flags &= ~MAC_MODS[m].flag; acts.push({ t: 'k', code: MAC_MODS[m].code, down: false, flags: flags | state.flags }); }
      } else if (o.op === 'keysym') {
        const def = keyBySym(o.keysym);
        if (!def) continue;
        if (def.mod) {
          state.flags = o.down ? state.flags | MAC_MODS[def.mod].flag : state.flags & ~MAC_MODS[def.mod].flag;
          acts.push({ t: 'k', code: MAC_MODS[def.mod].code, down: o.down, flags: state.flags });
          continue;
        }
        const name = def.key === 'Enter' ? 'Return' : def.key === 'Backspace' ? 'BackSpace' : def.key === 'Escape' ? 'Escape' : def.key.startsWith('Arrow') ? def.key.slice(5) : def.key === 'PageUp' ? 'Page_Up' : def.key === 'PageDown' ? 'Page_Down' : def.key === ' ' ? 'space' : def.key;
        const k = macKey(name);
        if (k) acts.push({ t: 'k', code: k.code, down: o.down, flags: state.flags | (k.shift ? MAC_MODS.shift.flag : 0) });
        else if (o.down && def.text) { await flush(); await this.type(def.text, state); }
      } else if (o.op === 'text') { await flush(); await this.type(o.text, state); }
      else if (o.op === 'wait') acts.push({ t: 'wait', s: o.ms / 1000 });
    }
    await flush();
  },
  /** Type through the clipboard, restoring its previous text afterwards. */
  async type(text, state) {
    // Paste supports arbitrary layouts and Unicode without System Events/Automation permission.
    if (!text) return;
    const old = await exec('/usr/bin/pbpaste', []).catch(() => null);
    await exec('/usr/bin/pbcopy', [], { input: text });
    try {
      await this.run([{ op: 'combo', mods: ['meta'], name: 'v' }, { op: 'wait', ms: 300 }], state);
    } finally {
      // Restoring the clipboard is cleanup even when control was revoked during paste.
      if (old !== null) await runCommand(undefined, () => exec('/usr/bin/pbcopy', [], { input: old, timeoutMs: 2000 })).catch(() => {});
    }
  },
  async open(url) { await exec('/usr/bin/open', [url]); },
  /** Open an app by name, or bring it to the front. No shell: the name is one argv entry after -a. */
  async openApp(raw, execute = exec) {
    const name = validateAppName(raw);
    try { await execute('/usr/bin/open', ['-a', name], { timeoutMs: 20_000 }); }
    catch (e) { throw new Error(/Unable to find application|can't open|cannot find/i.test(e.message) ? `No app named "${name}" is installed. Use list_apps to see the installed apps.` : `Could not open ${name}: ${e.message}`); }
    return { app: name };
  },
  async listApps(execute = exec, folders = MAC_APP_FOLDERS) {
    let running = [];
    try {
      running = JSON.parse((await execute('/usr/bin/osascript', ['-l', 'JavaScript', '-e', MAC_RUNNING_APPS], { timeoutMs: 15_000 })).toString());
    } catch { running = []; }
    const installed = new Set();
    for (const dir of folders) {
      let entries = [];
      try { entries = fs.readdirSync(dir); } catch { continue; }
      for (const e of entries) if (e.endsWith('.app') && !e.startsWith('.')) installed.add(e.slice(0, -4));
    }
    return { running: Array.isArray(running) ? running.slice(0, 100) : [], installed: [...installed].sort((a, b) => a.localeCompare(b)).slice(0, 400) };
  },
  async checkPermissions(execute = exec) {
    try {
      const out = await execute('/usr/bin/osascript', ['-l', 'JavaScript', '-e', MAC_PERMISSION_PROBE]);
      const permissions = JSON.parse(out.toString());
      if (permissions.accessibility === false) log(`WARNING: ${MAC_NO_AX}`);
      if (permissions.screen === false) log(`WARNING: ${MAC_NO_SCREEN}`);
      if (permissions.accessibility === null || permissions.screen === null) log('WARNING: macOS permission preflight is unavailable. Shell/browser can still start; screen and input permissions are enforced when used.');
    } catch {
      log('WARNING: Could not inspect macOS permissions. Shell/browser can still start; screen and input permissions are enforced when used.');
    }
  },
};

// --- Linux (X11): xdotool for input, ImageMagick's import (or ffmpeg) for pictures ---

const XBUTTON = { left: 1, middle: 2, right: 3 };
const xName = (name) => (name.length === 1 && CHAR_NAMES[name] ? CHAR_NAMES[name] : name === ' ' ? 'space' : name);
const XMOD = { ctrl: 'ctrl', alt: 'alt', shift: 'shift', meta: 'super' };
// xdotool reads text in the current locale; without a UTF-8 one, accented letters and emoji fail.
const UTF8_ENV = /utf-?8/i.test(process.env.LC_ALL || process.env.LC_CTYPE || process.env.LANG || '') ? process.env : { ...process.env, LC_ALL: 'C.UTF-8' };

/**
 * An X11 display driven with xdotool. `display` picks the screen (":10"); `open` overrides how a
 * URL is opened (the default browser via xdg-open, or a Bot's own Chrome in --multi mode).
 */
function makeLinuxBackend({ display = process.env.DISPLAY, open } = {}) {
  const xenv = { ...process.env, DISPLAY: display };
  const tenv = { ...UTF8_ENV, DISPLAY: display };
  const x = (args, o = {}) => exec('xdotool', args, { env: xenv, ...o });
  return {
    name: 'Linux',
    display,
    stream: (size, fps, onFrame) => streamDesktop(display, size, fps, onFrame),
    async size() {
      const [w, h] = (await x(['getdisplaygeometry'])).toString().trim().split(/\s+/).map(Number);
      return { w, h };
    },
    async capture(width, quality) {
      try {
        return await exec('import', ['-silent', '-window', 'root', '-resize', `${width}x`, '-quality', String(quality), 'jpg:-'], { timeoutMs: 20_000, env: xenv });
      } catch (e) {
        if (!/isn't installed/.test(e.message)) throw e;
        return exec('ffmpeg', ['-loglevel', 'error', '-f', 'x11grab', '-i', display, '-frames:v', '1', '-vf', `scale=${width}:-2`, '-q:v', '5', '-f', 'image2', '-c:v', 'mjpeg', '-'], { timeoutMs: 20_000, env: xenv })
          .catch((e2) => { throw new Error(/isn't installed/.test(e2.message) ? 'Screenshots need ImageMagick (import) or ffmpeg on this computer.' : e2.message); });
      }
    },
    async run(ops) {
      const args = [];
      for (const o of ops) {
        if (o.op === 'move') args.push('mousemove', String(o.x), String(o.y));
        else if (o.op === 'down') args.push('mousemove', String(o.x), String(o.y), 'mousedown', String(XBUTTON[o.button] ?? 1));
        else if (o.op === 'up') args.push('mousemove', String(o.x), String(o.y), 'mouseup', String(XBUTTON[o.button] ?? 1));
        else if (o.op === 'scroll') args.push('mousemove', String(o.x), String(o.y), 'click', '--repeat', String(Math.abs(o.notches)), '--delay', '30', o.notches > 0 ? '5' : '4');
        else if (o.op === 'combo') args.push('key', '--clearmodifiers', [...o.mods.map((m) => XMOD[m]), ...(o.name === null ? [] : [xName(o.name)])].join('+'));
        else if (o.op === 'keysym') args.push(o.down ? 'keydown' : 'keyup', `0x${(o.keysym >>> 0).toString(16)}`);
        else if (o.op === 'wait') args.push('sleep', String(o.ms / 1000));
        else if (o.op === 'text') { if (args.length) { await x(args.splice(0)); } await exec('xdotool', ['type', '--delay', '12', '--', o.text], { timeoutMs: 120_000, env: tenv }); }
      }
      if (args.length) await x(args, { timeoutMs: 60_000 });
    },
    async type(text) { return this.run([{ op: 'text', text }]); },
    async open(url) {
      if (open) return open(url);
      const p = spawn('xdg-open', [url], { stdio: 'ignore', detached: true, env: xenv });
      p.on('error', () => {});
      p.unref();
    },
    async checkPermissions() {},
  };
}
const linuxBackend = makeLinuxBackend();

/** This computer's desktop, shared by every Bot. */
class Desktop {
  /** shell: { cwd, env, user } for shell commands (defaults: home folder, this process's user). */
  constructor(backend, shell = {}) {
    this.b = backend;
    this.shellOpts = shell;
    this.logical = { w: 1280, h: 800 };
    this.img = null; // size of the last picture sent (Bots' coordinates are in it)
    this.state = { flags: 0 }; // modifiers held from the live viewer (macOS)
    this.queue = Promise.resolve();
    this.viewers = new Map(); // botId -> aggregate viewer mode
    this.streamFps = 0;
    this.casting = false;
    this.castGeneration = 0;
    this.stopStream = null;
    this.pendingInput = [];
    this.draining = false;
    this.used = new Map(); // botId -> last used
  }

  async init() {
    this.logical = await this.b.size();
    await this.b.checkPermissions();
  }

  get shotWidth() { return Math.min(MAX_SHOT_W, Math.round(this.logical.w)); }

  /** A point in the picture the Bot saw -> screen coordinates. */
  pt(x, y, picture = this.img) {
    const iw = picture?.width || this.shotWidth;
    const ih = picture?.height || Math.round((this.logical.h * iw) / this.logical.w);
    const cx = Math.max(0, Math.min(Number(x) || 0, iw - 1));
    const cy = Math.max(0, Math.min(Number(y) || 0, ih - 1));
    return { x: Math.round((cx * this.logical.w) / iw), y: Math.round((cy * this.logical.h) / ih) };
  }

  /** Serialize actions so two never interleave (e.g. a Bot's drag and viewer input). */
  serial(fn) {
    const p = serialCommand(this.queue, fn);
    this.queue = p.catch(() => {});
    return p;
  }

  run(ops) { return this.serial(() => this.b.run(ops, this.state)); }

  async picture(quality) {
    checkCommand();
    const data = await this.b.capture(this.shotWidth, quality);
    const size = jpegSize(data) ?? { width: this.shotWidth, height: Math.round((this.logical.h * this.shotWidth) / this.logical.w) };
    return { data, ...size };
  }

  async screenshot() {
    this.logical = await this.b.size().catch(() => this.logical);
    const p = await this.picture(70);
    this.img = { width: p.width, height: p.height };
    return { data: p.data.toString('base64'), width: p.width, height: p.height };
  }

  async openApp(name) {
    if (!this.b.openApp) throw new Error('Opening apps by name is only available on macOS. Use the computer_* tools instead.');
    const r = await this.serial(() => this.b.openApp(name));
    await sleep(1200);
    return r;
  }

  async listApps() {
    if (!this.b.listApps) throw new Error('Listing apps is only available on macOS.');
    return this.b.listApps();
  }

  async open(raw) {
    let u;
    try { u = new URL(raw); } catch { try { u = new URL(`https://${raw}`); } catch { throw new Error(`Not a valid URL: ${raw}`); } }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`Only http(s) pages can be opened (not ${u.protocol}). Use the shell for other things.`);
    await this.serial(() => this.b.open(u.href));
    // Cloud screens use Playwright navigation, which already waits for the page.
    if (!MULTI || !PLAYWRIGHT_MCP) await sleep(2500);
    return { url: u.href };
  }

  click({ x, y, button = 'left', double = false }) {
    const p = this.pt(x, y);
    const ops = [{ op: 'move', ...p }];
    for (let n = 1; n <= (double ? 2 : 1); n++) ops.push({ op: 'down', ...p, button, count: n }, { op: 'up', ...p, button, count: n });
    return this.run(ops);
  }

  drag({ start_x, start_y, end_x, end_y }) {
    const a = this.pt(start_x, start_y);
    const b = this.pt(end_x, end_y);
    const ops = [{ op: 'move', ...a }, { op: 'down', ...a, button: 'left' }];
    for (let i = 1; i <= 10; i++) ops.push({ op: 'move', x: Math.round(a.x + ((b.x - a.x) * i) / 10), y: Math.round(a.y + ((b.y - a.y) * i) / 10), drag: 'left' }, { op: 'wait', ms: 15 });
    ops.push({ op: 'up', ...b, button: 'left' });
    return this.run(ops);
  }

  scroll({ x, y, direction, amount = 3 }) {
    const n = Math.max(1, Math.min(Number(amount) || 3, 30));
    return this.run([{ op: 'scroll', ...this.pt(x, y), notches: direction === 'up' ? -n : n }]);
  }

  async type(text) {
    const parts = String(text).split('\n');
    await this.serial(async () => {
      for (let i = 0; i < parts.length; i++) {
        if (parts[i]) await this.b.type(parts[i], this.state);
        if (i < parts.length - 1) await this.b.run([{ op: 'combo', mods: [], name: 'Return' }], this.state);
      }
    });
  }

  async key(keys) {
    const c = parseCombo(keys);
    await this.run([{ op: 'combo', mods: c.mods, name: c.name }]);
    return {};
  }

  /** Live viewer input: queued, and sent in batches (moves collapsed) so it keeps up. */
  input(p) {
    this.pendingInput.push(p);
    if (!this.draining) void this.drain();
  }

  async drain() {
    this.draining = true;
    try {
      while (this.pendingInput.length) {
        const batch = this.pendingInput.splice(0);
        const ops = [];
        for (const [i, e] of batch.entries()) {
          if (e.kind === 'mouse') {
            const pt = this.pt(e.x, e.y, e.width && e.height ? { width: e.width, height: e.height } : this.img);
            if (e.type === 'mouseMoved') {
              if (batch[i + 1]?.kind === 'mouse' && batch[i + 1].type === 'mouseMoved') continue; // only the latest move matters
              const held = e.buttons & 1 ? 'left' : e.buttons & 2 ? 'right' : e.buttons & 4 ? 'middle' : null;
              ops.push({ op: 'move', ...pt, ...(held ? { drag: held } : {}) });
            } else ops.push({ op: e.type === 'mousePressed' ? 'down' : 'up', ...pt, button: e.button, count: e.clickCount ?? 1 });
          } else if (e.kind === 'wheel') ops.push({ op: 'scroll', ...this.pt(e.x, e.y, e.width && e.height ? { width: e.width, height: e.height } : this.img), notches: e.deltaY > 0 ? 1 : -1 });
          else if (e.kind === 'key') ops.push({ op: 'keysym', keysym: e.keysym >>> 0, down: !!e.down });
        }
        await this.run(ops).catch((err) => log(`Viewer input failed: ${err.message}`));
      }
    } finally {
      this.draining = false;
    }
  }

  async shell(command, timeoutSec = 120) {
    checkCommand();
    const { cwd = os.homedir(), env = process.env, user } = this.shellOpts;
    const sh = user ? '/bin/bash' : process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash');
    // --run-as: the Bot's shell runs as a separate, unprivileged user (it can't read the companion's token).
    const [cmd, args] = user ? ['sudo', ['-n', '-u', user, '-H', '--', 'env', `DISPLAY=${env.DISPLAY ?? ''}`, sh, '-lc', `cd ${JSON.stringify(cwd)} 2>/dev/null; ${command}`]] : [sh, ['-lc', command]];
    return new Promise((resolve) => {
      const p = spawn(cmd, args, { cwd: user ? '/' : cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      cancelChild(p);
      let out = '';
      const add = (d) => { out = (out + d).slice(-40_000); };
      p.stdout.on('data', add);
      p.stderr.on('data', add);
      let timedOut = false;
      const t = setTimeout(() => { timedOut = true; try { process.kill(-p.pid, 'SIGKILL'); } catch { p.kill('SIGKILL'); } }, Math.max(1, timeoutSec) * 1000);
      p.on('error', (e) => { clearTimeout(t); resolve({ exit_code: 127, output: e.message }); });
      p.on('close', (code) => { clearTimeout(t); resolve({ exit_code: timedOut ? 124 : code ?? 1, output: timedOut ? `${out}\n[stopped after ${timeoutSec}s]` : out }); });
    });
  }

  get requestedFps() { return [...this.viewers.values()].includes('control') ? CONTROL_FPS : VIEWER_FPS; }
  get streamWeight() { return [...this.viewers.values()].includes('control') ? 3 : 1; }

  startScreencast(botId, mode = 'watch') {
    this.viewers.set(botId, mode);
    watchedDesktops.add(this);
    balanceDesktopStreams();
  }

  stopScreencast(botId) {
    this.viewers.delete(botId);
    if (!this.viewers.size) {
      watchedDesktops.delete(this);
      this.setStreamFps(0);
    }
    balanceDesktopStreams();
  }

  stopScreencasts() { for (const id of this.viewers.keys()) this.stopScreencast(id); }

  setStreamFps(fps) {
    if (fps === this.streamFps && (this.casting || !fps)) return;
    this.streamFps = fps;
    this.castGeneration++;
    this.stopStream?.();
    this.stopStream = null;
    this.casting = false;
    if (fps) void this.cast(fps);
  }

  async cast(fps) {
    this.casting = true;
    const generation = ++this.castGeneration;
    const active = () => generation === this.castGeneration && this.viewers.size > 0;
    const publish = (data) => { if (active()) for (const botId of this.viewers.keys()) send({ event: 'frame', botId, data }); };
    let failing = false;
    try {
      if (this.b.stream) {
        try {
          const stream = this.b.stream(this.logical, fps, publish);
          this.stopStream = stream.stop;
          await stream.done;
        } catch (e) { if (active()) log(`Live view using screenshot fallback: ${e.message}`); }
        if (generation === this.castGeneration) this.stopStream = null;
      }
      while (active()) {
        const t0 = Date.now();
        try {
          const p = await this.picture(55);
          publish(p.data);
          failing = false;
        } catch (e) {
          if (!failing) log(`Live view: ${e.message}`);
          failing = true;
          await sleep(2000);
        }
        // Fallback starts a screenshot process each time, so cap it independently at 8 fps.
        await sleep(Math.max(16, 1000 / Math.min(fps, 8) - (Date.now() - t0)));
      }
    } finally {
      if (generation === this.castGeneration) this.casting = false;
    }
  }
}

let desktop = null;
if (DESKTOP) {
  if (process.platform === 'darwin') desktop = new Desktop(macBackend);
  else if (process.platform === 'linux') {
    if (!process.env.DISPLAY) {
      console.error(process.env.WAYLAND_DISPLAY ? 'Full-desktop mode needs an X11 session (Wayland isn\'t supported yet). Log in with "Xorg"/"X11" and try again.' : 'Full-desktop mode needs a graphical session: DISPLAY is not set.');
      process.exit(2);
    }
    desktop = new Desktop(linuxBackend);
  } else {
    console.error('Full-desktop mode (--desktop) supports macOS and Linux (X11). On this computer, run the companion without --desktop to give Bots a browser.');
    process.exit(2);
  }
  try { await desktop.init(); } catch (e) {
    console.error(`Could not use this computer's desktop: ${e.message}`);
    process.exit(2);
  }
}

// ---------- Playwright: browser tools on each Bot's own Chrome (--multi) ----------
//
// Every browser action on a cloud VM goes through Playwright MCP (@playwright/mcp), attached over the
// Chrome DevTools protocol to the Bot's visible, logged-in Chrome on its own screen. One MCP process
// per Bot; it runs as this companion's user and reaches Chrome on a port only this machine can use.

/** Runs inside the pinned MCP child, not in the browser. Keep self contained: VM installs use one file.
 * This adapter deliberately targets 0.0.85's exported Tab and tool handlers. It preserves validation,
 * actionability, dialogs, downloads and URL policy; only optional completion waits and observations change.
 * An MCP upgrade must pass the real-browser compatibility tests before updating this version guard.
 */
export function cloudMcpBootstrap(cli, captchaDetector) {
  const require = process.getBuiltinModule('module').createRequire(cli);
  if (require('./package.json').version !== '0.0.85') throw new Error('Cloud browser adapter requires Playwright MCP 0.0.85. Set SWARM_BROWSER_FAST=0 to use the unmodified MCP.');
  const { tools } = require('playwright-core/lib/coreBundle');
  const { AsyncLocalStorage } = require('node:async_hooks');
  const calls = new AsyncLocalStorage();
  const elapsed = start => Math.round((performance.now() - start) * 10) / 10;
  // The page an action submitted replaced or closed the document being read: never an action failure.
  const replaced = e => /Execution context was destroyed|Target page, context or browser has been closed|Target closed|Frame was detached|Navigating frame was detached/i.test(String(e?.message ?? e));
  const record = (name, ms) => { const c = calls.getStore(); if (c) c.timing[name] = (c.timing[name] ?? 0) + ms; };
  const tabProto = tools.Tab.prototype;
  const load = tabProto.waitForLoadState;
  tabProto.waitForLoadState = async function(state, options) {
    // navigate() already waited for DOMContentLoaded. Never wait for images/trackers after it.
    return load.call(this, state === 'load' ? 'domcontentloaded' : state, { ...options, timeout: 750 });
  };
  const navigate = tabProto.navigate;
  tabProto.navigate = async function(url) {
    const start = performance.now();
    let committed = false;
    const commit = frame => { if (frame === this.page.mainFrame()) committed = true; };
    this.page.on('framenavigated', commit);
    try { await navigate.call(this, url); }
    catch (e) {
      // A committed document with a stalled parser is useful but explicitly incomplete. A failed
      // connection, DNS error or timeout before commit remains an error, never a successful navigation.
      if (e.name !== 'TimeoutError' || !committed) throw e;
      const c = calls.getStore(); if (c) c.loading = true;
    } finally { this.page.off('framenavigated', commit); record('navigationMs', elapsed(start)); }
  };
  tabProto.waitForCompletion = async function(callback) {
    await this.waitForInitialized();
    await this._raceAgainstModalStates(async () => {
      const start = performance.now();
      const budget = Number(this.context.config.timeouts?.action ?? 5000);
      const pending = new Set();
      const main = this.page.mainFrame();
      // A form the action submitted: its main-frame navigation request, and whether that navigation committed.
      let navigation = null, committed = false, onCommit = null;
      // Read here: page events run outside this call's async context.
      const c = calls.getStore();
      const requested = request => {
        pending.add(request);
        try {
          if (!navigation && request.isNavigationRequest() && request.frame() === main) {
            navigation = request;
            // The form left the browser: from now on this action is reported as sent, whatever happens to the page.
            if (c) c.navigationRequested = request.url();
          }
        } catch { /* worker request */ }
      };
      // A navigation request that finishes without committing (a download, a 204) is not a page still loading.
      let ended = false;
      const finished = request => { pending.delete(request); if (request === navigation && !committed) { ended = true; onCommit?.(); } };
      const navigated = frame => { if (frame === main && navigation) { committed = true; onCommit?.(); } };
      this.page.on('request', requested).on('requestfinished', finished).on('requestfailed', finished).on('framenavigated', navigated);
      try {
        try { await callback(); } // Playwright's normal actionability and navigation-commit checks still apply.
        catch (e) {
          // The input was delivered but its navigation did not commit in time, for example a slow form POST: Playwright
          // logged "<action> action done" (click), or the action already sent the main-frame navigation request
          // (Enter on a field). Reporting a timeout would invite a retry and a second submit.
          // A submit whose response replaces or closes the page (a popup that closes itself) was delivered too.
          const sent = e?.name === 'TimeoutError' ? / action done/.test(String(e.message)) || (navigation && !committed) : navigation && replaced(e);
          if (!sent) throw e;
          if (c) { c.loading = true; c.submitted = true; }
        }
        record('actionMs', elapsed(start));
        const settle = performance.now();
        try {
          await this.waitForTimeout(this.context.config.timeouts?.settle ?? 150);
          // Keyboard submits (Enter) return before their navigation commits. Give it the rest of the action budget,
          // as a click gets; reading the old page meanwhile blocks and then fails when the new document replaces it.
          if (navigation && !committed && !ended) {
            const left = budget - (performance.now() - start);
            if (left > 0) await new Promise(resolve => { onCommit = resolve; setTimeout(resolve, left); });
          }
          if (navigation && !committed && !ended) {
            if (c) { c.loading = true; c.submitted = true; c.navigationUrl = navigation.url(); }
          } else if (committed) await this.page.waitForLoadState('domcontentloaded', { timeout: 750 }).catch(() => {});
        } catch (e) {
          if (!navigation || !replaced(e)) throw e;
          if (c) { c.loading = true; c.submitted = true; }
        }
        // Read after the settle: a keyboard submit's navigation request arrives after the key press returns.
        if (c && navigation) c.navigationStarted = navigation.url();
        if (c && navigation && this.page.isClosed()) { c.submitted = c.loading = true; c.closed = true; c.navigationUrl = null; }
        record('settleMs', elapsed(settle));
        if (c) c.pendingRequests = pending.size;
      } finally { this.page.off('request', requested).off('requestfinished', finished).off('requestfailed', finished).off('framenavigated', navigated); }
    });
  };
  const capture = tabProto.captureSnapshot;
  tabProto.captureSnapshot = async function(...args) {
    const start = performance.now();
    try { return await capture.apply(this, args); } finally { record('snapshotMs', elapsed(start)); }
  };
  const compact = (text, limit = 12000) => {
    const lines = [];
    let skipIndent = null, omitted = false;
    for (const line of text.split('\n')) {
      const indent = line.search(/\S/);
      if (skipIndent !== null && indent > skipIndent) { omitted = true; continue; }
      skipIndent = null;
      if (/^\s*- (navigation|contentinfo)(?:\s|:|$)/.test(line) || /\[(?:aria-hidden|hidden)\]/.test(line)) { skipIndent = indent; omitted = true; continue; }
      lines.push(line);
    }
    let out = lines.join('\n');
    if (out.length > limit) { out = out.slice(0, limit); out = out.slice(0, out.lastIndexOf('\n')); omitted = true; }
    return out + (omitted ? '\n[Compact snapshot. Use browser_find or browser_snapshot for omitted content.]' : '');
  };
  // The subtree of the field's nearest form (else its parent) in a full YAML snapshot, or null.
  const fieldRegion = (text, ref) => {
    const lines = text.split('\n');
    const at = lines.findIndex(line => line.includes(`[ref=${ref}]`));
    if (at < 0) return null;
    const indentOf = line => line.search(/\S/);
    const ancestors = [];
    for (let i = at - 1, indent = indentOf(lines[at]); i >= 0 && indent > 0; i--) {
      const own = indentOf(lines[i]);
      if (own >= 0 && own < indent && /^\s*- /.test(lines[i])) { ancestors.push(i); indent = own; }
    }
    const top = ancestors.find(i => /^\s*- form(?:\s|:|$)/.test(lines[i])) ?? ancestors[0] ?? at;
    const base = indentOf(lines[top]);
    let end = top + 1;
    while (end < lines.length && (lines[end].trim() === '' || indentOf(lines[end]) > base)) end++;
    return lines.slice(top, end).join('\n');
  };
  const previous = new WeakMap();
  const changing = new Set(['browser_navigate','browser_navigate_back','browser_click','browser_type','browser_fill_form','browser_select_option','browser_press_key','browser_drag','browser_file_upload','browser_handle_dialog','browser_tabs','browser_wait_for']);
  for (const tool of tools.browserTools) {
    const name = tool.schema.name;
    const handle = tool.handle;
    tool.handle = async (context, params, response, signal) => {
      const serialize = response.serialize;
      response.serialize = async function(...args) {
        const start = performance.now();
        try { return await serialize.apply(this,args); } finally { record('responseSerializationMs', elapsed(start)); }
      };
      const automatic = changing.has(name) && !(name === 'browser_tabs' && params.action === 'list');
      if (automatic) response.setIncludeSnapshot = () => {}; // explicit browser_snapshot stays complete
      // Playwright MCP keeps acting on its current tab when Chrome shows another one: a popup the page opened, or
      // the startup about:blank tab a slow Chrome opens after Playwright made its own page (Playwright may not have
      // seen that tab yet). A background tab gets no animation frames, so a click waits for "visible, enabled and
      // stable" until it times out, and gets no key presses, so Enter submits nothing. Show the current tab first.
      const front = context.currentTab();
      if (!['browser_tabs', 'browser_close', 'browser_install'].includes(name) && front && !front.page.isClosed()) {
        const start = performance.now();
        // Hidden, or not drawing animation frames (Playwright's "stable" check and its waits need them): show the tab.
        const drawing = () => Promise.race([
          front.page.evaluate(`document.visibilityState === 'hidden' ? false : new Promise(r => requestAnimationFrame(() => r(true)))`).catch(() => null),
          new Promise(r => setTimeout(r, 500, false)),
        ]);
        if (await drawing() === false) {
          await front.page.bringToFront().catch(() => {});
          await drawing();
        }
        record('frontMs', elapsed(start));
      }
      const c = calls.getStore();
      // An action that sent its form succeeded even if its page, or the whole browser, is gone afterwards: report
      // the submit (below), never an error that invites sending it again.
      const lost = e => replaced(e) || /No open pages available|Browser has been closed|browser has disconnected/i.test(String(e?.message ?? e));
      const sentForm = () => !!(c?.submitted || c?.navigationStarted || c?.navigationRequested);
      try { await handle(context, params, response, signal); }
      catch (e) { if (!sentForm() || !lost(e)) throw e; }
      if (sentForm() && response._errors.length && response._errors.every(lost)) response._errors.length = 0;
      let tab = context.currentTab();
      if (response._errors.length || (tab && tab.modalStates().length)) return;
      if (!automatic && name !== 'browser_snapshot') return;
      let reported = false;
      const slow = () => {
        if (reported) return;
        reported = true;
        if (c) { c.submitted = c.loading = true; }
        response.addTextResult('The action was performed and the page is still loading its response. Do not repeat it: use browser_wait_for or browser_snapshot to see the result.');
      };
      // The page closed or its document was replaced while it was read after an action that completed: report the
      // action, never an error that invites repeating it, and never an empty result.
      const gone = () => {
        if (sentForm()) return slow();
        if (reported) return;
        reported = true;
        response.addTextResult(name === 'browser_snapshot' ? 'The page changed while it was being read. Call browser_snapshot again.'
          : 'The action was performed. The page closed or changed while it was being read: call browser_snapshot to see it. Do not repeat the action.');
      };
      if (!tab) {
        // No page is left (the action's page closed, or the browser did). The result still names the page the form
        // was sent to, so the Bot can open it rather than send the form again.
        gone();
        const sent = c?.navigationStarted ?? c?.navigationRequested;
        response.addTextResult(`### Page\n${sent ? `- Loading URL: ${sent}\n` : ''}No page is open now: ${sent ? 'the tab the form was sent from closed, or the browser did, before the response arrived' : 'the tab closed, or the browser did'}. Call browser_navigate to open one.`);
        return;
      }
      // The active page now, if the one the action ran on was replaced or closed.
      const liveTab = () => { const now = context.currentTab(); return now && !now.page.isClosed() ? now : null; };
      if (c?.submitted) slow();
      const closed = () => { if (c) c.closed = true; response.addTextResult(`The page the action ran on closed${c?.navigationStarted ? ` after it sent the form to ${c.navigationStarted}` : ''}. The current tab is shown.`); };
      if (c?.closed) closed();
      // A dialog can open after the action settled (for example an alert 200 ms after a click). Page reads block
      // while it is open, so race them against modal states; the response then reports the dialog to handle.
      const results = [];
      let abandoned = false;
      const observe = async () => {
        if (c?.navigationUrl) {
          // The submitted page has not arrived yet. Reading the old document would block until the new one replaces it.
          results.push(`### Page\n- Page URL: ${tab.page.url()}\n- Loading URL: ${c.navigationUrl}\nReady state: loading\nPage is still loading. Use browser_find or browser_wait_for for the content you need.`);
          return;
        }
        const stateStart = performance.now();
        // Combine readiness and the existing CAPTCHA check in one cheap page evaluation.
        const read = t => t.page.evaluate(`(() => ({url:location.href,title:document.title,readyState:document.readyState,captcha:(${captchaDetector})()}))()`);
        let state;
        try { state = await read(tab); }
        catch (e) {
          if (!c?.submitted && !replaced(e)) throw e;
          // The document is being replaced, or the action's navigation closed the page: report the submit, never an error.
          gone();
          if (tab.page.isClosed()) {
            if (!c?.closed) closed();
            const now = liveTab();
            if (now) { tab = now; state = await read(now).catch(() => null); }
          } else {
            // The submitted page replaced the document mid-read: read the new document once it has parsed.
            await tab.page.waitForLoadState('domcontentloaded', { timeout: 750 }).catch(() => {});
            state = await read(tab).catch(() => null);
          }
          state ??= {url:tab.page.isClosed() ? c?.navigationStarted ?? '' : tab.page.url(), title:'', readyState:'loading', captcha:null};
        }
        // After a submit the result always names the submitted page, even when the page read is the old document.
        const loadingUrl = c?.submitted && c.navigationStarted && !c.closed && state.url !== c.navigationStarted && state.readyState !== 'complete' ? c.navigationStarted : null;
        record('stateMs', elapsed(stateStart));
        if (abandoned) return;
        if (c) c.captcha = state.captcha?.kind ? state.captcha : null;
        results.push(`### Page\n- Page URL: ${state.url}${loadingUrl ? `\n- Loading URL: ${loadingUrl}` : ''}\n- Page Title: ${state.title}\nReady state: ${state.readyState}${state.readyState !== 'complete' || (c?.loading && !c?.closed) ? '\nPage is still loading. Use browser_find or browser_wait_for for the content you need.' : ''}`);
        if (c?.pendingRequests && !c?.closed) results.push('Page has pending requests; content may still change. Wait for the specific text you need before relying on it.');
        if (!automatic) return;
        const fields = name === 'browser_fill_form' ? params.fields : name === 'browser_type' || name === 'browser_select_option' ? [params] : [];
        // A field edit shows only its form or parent. The capture still covers the whole page: a region-only
        // capture would replace the page's ref map, and refs from the previous full snapshot would stop resolving.
        let ref = null;
        if (fields.length && !params.submit) {
          ref = /^(f\d+)?e\d+$/.test(fields[0].target) ? fields[0].target : null;
          if (!ref) {
            const target = await tab.targetLocator(fields[0]).catch(() => null);
            // Refs are cached per element, so the single-element capture names the same ref as the full one below.
            const own = target && await target.locator.ariaSnapshot({mode:'ai', depth:0, timeout:1000}).catch(() => '');
            ref = own?.match(/\[ref=((?:f\d+)?e\d+)\]/)?.[1] ?? null;
          }
        }
        let snap;
        try { snap = await tab.captureSnapshot(undefined, undefined, false, undefined, 'text', false); }
        catch (e) { if (!c?.submitted && !replaced(e)) throw e; gone(); return; }
        if (abandoned || snap.modalStates?.length) return;
        const full = compact(snap.ariaSnapshot);
        const region = ref ? fieldRegion(snap.ariaSnapshot, ref) : null;
        let text = region ? compact(region, 4000) : full;
        const old = previous.get(tab);
        if (!region && name === 'browser_click' && old?.url === state.url) {
          const oldLines = new Set(old.text.split('\n'));
          const changed = text.split('\n').filter(line => !oldLines.has(line));
          const newLines = new Set(text.split('\n'));
          const removed = old.text.split('\n').some(line => !newLines.has(line));
          const diff = changed.join('\n');
          if (diff.length < text.length / 2) text = `Changed elements:\n${diff || '(no new elements)'}${removed ? '\nSome previous elements were removed. Use browser_snapshot if needed.' : ''}`;
        }
        previous.set(tab, {url:state.url, text:full});
        results.push(`${region ? 'Field region.\n' : ''}### Snapshot\n\`\`\`yaml\n${text}\n\`\`\``);
      };
      const modal = await tab._raceAgainstModalStates(observe);
      abandoned = true;
      // When a dialog won the race, the response's own modal state section tells the Bot to handle it.
      if (!modal.length) for (const text of results) response.addTextResult(text);
    };
  }
  const call = tools.BrowserBackend.prototype.callTool;
  tools.BrowserBackend.prototype.callTool = function(...args) {
    return calls.run({timing:{}}, async () => {
      const start = performance.now();
      const result = await call.apply(this, args);
      const c = calls.getStore();
      c.timing.mcpMs = elapsed(start);
      result._meta = {...result._meta, swarm: {timing:c.timing, captcha:c.captcha}};
      return result;
    });
  };
}

/** MCP flags for the cloud adapter. Actions keep the stock 5 second budget: a shorter one turned slow submits
 * into errors that invite a duplicate retry. Navigation is bounded by the adapter's commit-aware handling. */
export const CLOUD_MCP_ARGS = Object.freeze(['--timeout-navigation', '3000', '--timeout-action', '5000', '--codegen', 'none', '--snapshot-mode', 'none']);
/** Identifies the cloud browser adapter (its code and MCP flags), so latency artifacts name what they measured. */
export const cloudAdapterSha256 = () => createHash('sha256').update(cloudMcpBootstrap.toString()).update(JSON.stringify(CLOUD_MCP_ARGS)).digest('hex');

/** A minimal MCP client over stdio (newline-delimited JSON-RPC). */
class McpProcess {
  constructor(cli, args, cwd) {
    const fast = process.env.SWARM_BROWSER_FAST !== '0';
    const boot = `(${cloudMcpBootstrap.toString()})(${JSON.stringify(cli)}, ${JSON.stringify(CAPTCHA_DETECTOR)}); require(${JSON.stringify(cli)});`;
    this.proc = spawn(process.execPath, fast ? ['-e', boot, '--', cli, ...args] : [cli, ...args], { cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.pending = new Map();
    this.nextId = 0;
    this.dead = false;
    let buf = '';
    let err = '';
    this.proc.stdout.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0;) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        const p = this.pending.get(m.id);
        if (!p) continue;
        this.pending.delete(m.id);
        clearTimeout(p.timer);
        if (m.error) p.reject(new Error(m.error.message ?? JSON.stringify(m.error))); else p.resolve(m.result);
      }
    });
    this.proc.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    this.proc.on('exit', () => {
      this.dead = true;
      for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error(`Playwright stopped${err ? `: ${err.trim().split('\n').pop()}` : ''}`)); }
      this.pending.clear();
    });
    this.proc.stdin.on('error', () => {});
  }
  request(method, params, timeoutMs = 120_000) {
    if (this.dead) return Promise.reject(new Error('Playwright stopped'));
    checkCommand();
    const signal = commandSignal();
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const abort = () => this.close();
      const clean = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
      const timer = setTimeout(() => { this.pending.delete(id); clean(); reject(new Error(`Playwright timed out (${method})`)); }, timeoutMs);
      this.pending.set(id, { resolve: value => { clean(); resolve(value); }, reject: error => { clean(); reject(error); }, timer });
      signal?.addEventListener('abort', abort, { once: true });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  async init() {
    await this.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'swarm-companion', version: VERSION } }, 30_000);
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    return this;
  }
  close() { this.dead = true; killGroup(this.proc.pid); }
}

const PLAYWRIGHT_MCP = MULTI || DESKTOP ? findPlaywrightMcp({ explicit: opt('playwright-mcp', process.env.PLAYWRIGHT_MCP_CLI), moduleUrl: import.meta.url }) : null;

/**
 * Is a person being asked to prove they're human on this page? Runs in the page (via Playwright).
 * Only visible challenges count: invisible reCAPTCHA/hCaptcha badges and hidden widgets don't block anything.
 * Bots never try to solve these; the server hands the page to the user (see server/src/agent/captcha.ts).
 */
const CAPTCHA_DETECTOR = `() => {
  const visible = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
    return r.width >= 40 && r.height >= 40 && cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05 && r.bottom > 0 && r.right > 0; };
  const frames = [...document.querySelectorAll('iframe')].filter((f) => visible(f) && !/[?&]size=invisible/.test(f.src || ''));
  const frameIs = (re) => frames.some((f) => re.test((f.src || '') + ' ' + (f.title || '')));
  const any = (sel) => [...document.querySelectorAll(sel)].some(visible);
  const title = document.title || '';
  const text = (document.body ? document.body.innerText : '').slice(0, 5000);
  let kind = null;
  // hCaptcha first: its frames can carry a "recaptchacompat" flag.
  if (frameIs(/hcaptcha\\.com|hCaptcha/i)) kind = 'hCaptcha';
  else if (frameIs(/recaptcha\\/(api2|enterprise)\\/(anchor|bframe)/i) || frames.some((f) => /^recaptcha$/i.test(f.title || ''))) kind = 'reCAPTCHA';
  else if (frameIs(/challenges\\.cloudflare\\.com|Cloudflare security challenge/i) || any('.cf-turnstile') || /^just a moment/i.test(title) || document.querySelector('#challenge-form, #challenge-running, #cf-challenge-running')) kind = 'Cloudflare check';
  else if (frameIs(/arkoselabs|funcaptcha/i)) kind = 'Arkose (FunCaptcha)';
  else if (frameIs(/captcha-delivery\\.com/i)) kind = 'DataDome check';
  else if (any('#px-captcha')) kind = 'PerimeterX check';
  else if (/our systems have detected unusual traffic|verify (that )?you are (a )?human|are you a robot\\?|press (&|and) hold to confirm/i.test(text)) kind = 'human check';
  return { kind, url: location.href, title };
}`;

const localBrowser = DESKTOP && !MULTI ? new DesktopBrowser({
  cli: PLAYWRIGHT_MCP, dataDir: DATA_DIR, chrome: () => findChrome(false), cdp: BROWSER_CDP, noSandbox: NO_SANDBOX, captchaDetector: CAPTCHA_DETECTOR,
}) : null;

// ---------- background jobs (--multi: long-running commands on a user's cloud VM) ----------
//
// job.start / job.status / job.tail / job.cancel / job.list (params.botId, params.jobId). Each job runs
// detached (its own session, so it outlives this companion and the server's deploys) as the Bots' user,
// in <agent home>/bots/<botId>/jobs/<jobId>: command, stdout.log, stderr.log, pid, started_at, heartbeat
// (refreshed every few seconds while it runs), finished_at, exit_code, cancel_requested and boot_id.
// Older servers never send these methods; older companions answer "Unknown method", which the server reports.

const JOB_LAUNCH = String.raw`set -e
dir=$1; cwd=$2; hb=$3; cmd=$4; runner=$5; notify_url=$6; notify_token=$7; notify_script=$8; bin=$9
mkdir -p "$dir"
if [ -e "$dir/command" ]; then echo "This job already exists." >&2; exit 3; fi
printf '%s\n' "$cmd" > "$dir/command"
if [ -n "$notify_token" ]; then
  ( umask 077; printf '%s' "$notify_url" > "$dir/notify_url"; printf '%s' "$notify_token" > "$dir/notify_token" )
  mkdir -p "$bin"; tmp="$bin/.swarm-notify.$$"
  printf '%s\n' "$notify_script" > "$tmp" && chmod 755 "$tmp" && mv -f "$tmp" "$bin/swarm-notify"
fi
cat /proc/sys/kernel/random/boot_id > "$dir/boot_id" 2>/dev/null || true
date +%s%3N > "$dir/started_at"
date +%s%3N > "$dir/heartbeat"
cd "$cwd" 2>/dev/null || cd "$HOME" 2>/dev/null || cd /
setsid bash -c "$runner" swarm-job "$dir" "$hb" "$bin" </dev/null >/dev/null 2>&1 &
pid=$!
echo "$pid" > "$dir/pid"
echo "$pid"`;

const JOB_RUNNER = String.raw`dir=$1; hb=$2
ms() { date +%s%3N; }
if [ -f "$dir/notify_token" ]; then
  export SWARM_JOB_NOTIFY_URL="$(cat "$dir/notify_url")" SWARM_JOB_TOKEN="$(cat "$dir/notify_token")" SWARM_JOB_DIR="$dir" SWARM_NOTIFY="$3/swarm-notify" PATH="$3:$PATH"
fi
bash -l "$dir/command" >"$dir/stdout.log" 2>"$dir/stderr.log" </dev/null &
child=$!
( while kill -0 "$child" 2>/dev/null; do ms >"$dir/.heartbeat" && mv -f "$dir/.heartbeat" "$dir/heartbeat"; sleep "$hb"; done ) &
beat=$!
wait "$child"; code=$?
kill "$beat" 2>/dev/null
ms >"$dir/.finished_at" && mv -f "$dir/.finished_at" "$dir/finished_at"
echo "$code" >"$dir/.exit_code" && mv -f "$dir/.exit_code" "$dir/exit_code"`;

const JOB_STATUS = String.raw`dir=$1
if [ ! -f "$dir/command" ]; then echo missing=1; exit 0; fi
for f in pid started_at heartbeat finished_at exit_code cancel_requested boot_id; do
  if [ -f "$dir/$f" ]; then printf '%s=%s\n' "$f" "$(head -c 200 "$dir/$f" | tr -d '\n')"; fi
done
printf 'now_boot=%s\n' "$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)"
pid=$(cat "$dir/pid" 2>/dev/null || true)
if [ -n "$pid" ] && kill -0 -- "-$pid" 2>/dev/null; then echo alive=1; else echo alive=0; fi
printf 'now=%s\n' "$(date +%s%3N)"`;

const JOB_TAIL = String.raw`dir=$1; n=$2
for f in stdout stderr; do
  printf '\036%s\n' "$f"
  if [ -f "$dir/$f.log" ]; then tail -n "$n" "$dir/$f.log" | tail -c 65536; fi
done`;

const JOB_CANCEL = String.raw`dir=$1
pid=$(cat "$dir/pid" 2>/dev/null || true)
if [ -z "$pid" ] || [ -f "$dir/exit_code" ]; then exit 0; fi
: > "$dir/cancel_requested"
kill -TERM -- "-$pid" 2>/dev/null || exit 0
for i in 1 2 3 4 5 6 7 8 9 10; do kill -0 -- "-$pid" 2>/dev/null || exit 0; sleep 0.5; done
kill -KILL -- "-$pid" 2>/dev/null || true`;

const JOB_LIST = String.raw`ls -1 "$1" 2>/dev/null || true`;

const JOB_ID = /^[A-Za-z0-9_-]{1,64}$/;
const JOB_TOKEN = /^sjt_[A-Za-z0-9_-]{20,100}$/;

/**
 * swarm-notify (S15, server flag job_notify): a background job messages the Bot that started it.
 *   swarm-notify "Price dropped to $412"    the Bot gets one turn with the note (notes within 10 s share one turn)
 *   swarm-notify --tell "Halfway there"     shown in the chat as is, no turn
 * Installed in <agent home>/.local/bin (on the Bots' PATH) when a job with a notify token starts; it reads the job's
 * SWARM_JOB_NOTIFY_URL and SWARM_JOB_TOKEN. Each call takes the next seq from the job folder and retries a network
 * failure with the same seq, so the server counts it once. Exit 0 when Swarm accepted the note, 1 when it refused
 * (the server's reason is printed, for example "Too many notes this hour (60). Next allowed at 4:10 PM."), 2 for misuse.
 */
export const SWARM_NOTIFY_SCRIPT = String.raw`#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const usage = 'Usage: swarm-notify [--tell] "text"   (inside a background job a Bot started)';
let tell = false, seq = null; const words = [];
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--') { words.push(...argv.slice(i + 1)); break; }
  if (a === '--tell') tell = true;
  else if (a === '--seq') seq = Number(argv[++i]);
  else if (a === '-h' || a === '--help') { console.log(usage); process.exit(0); }
  else words.push(a);
}
let text = words.join(' ');
if (!text.trim() && !process.stdin.isTTY) { try { text = fs.readFileSync(0, 'utf8'); } catch {} }
text = text.replace(/\s+$/, '');
const url = process.env.SWARM_JOB_NOTIFY_URL, token = process.env.SWARM_JOB_TOKEN;
if (!url || !token) { console.error('swarm-notify works only inside a background job a Bot started (SWARM_JOB_TOKEN is not set).'); process.exit(2); }
if (!text.trim()) { console.error(usage); process.exit(2); }
if (seq === null || !Number.isSafeInteger(seq) || seq < 0) {
  const dir = path.join(process.env.SWARM_JOB_DIR || process.cwd(), 'notes');
  fs.mkdirSync(dir, { recursive: true });
  let n = 0; try { n = Number(fs.readFileSync(path.join(dir, 'last'), 'utf8')) || 0; } catch {}
  for (n += 1; ; n++) { try { fs.mkdirSync(path.join(dir, String(n))); break; } catch (e) { if (e.code !== 'EEXIST') throw e; } }
  try { fs.writeFileSync(path.join(dir, 'last'), String(n)); } catch {}
  seq = n;
}
const body = JSON.stringify({ text, tell, seq });
(async () => {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token }, body, signal: AbortSignal.timeout(20000) });
      if (res.status === 202) process.exit(0);
      if (res.status >= 500 && attempt < 3) throw new Error('HTTP ' + res.status);
      let msg = ''; try { msg = (await res.json()).error || ''; } catch {}
      console.error(msg || 'Swarm did not accept the note (HTTP ' + res.status + ').');
      process.exit(1);
    } catch (e) {
      if (attempt >= 3) { console.error('Could not reach Swarm: ' + (e && e.message || e)); process.exit(1); }
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    }
  }
})();
`;

/** Parse job.status output into a state the server stores: running, succeeded, failed, cancelled, lost or missing. */
export function jobState(text) {
  const kv = Object.fromEntries(String(text).split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  if (kv.missing) return { state: 'missing' };
  const int = (v) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
  const exitCode = int(kv.exit_code);
  const cancelled = 'cancel_requested' in kv;
  const rebooted = !!kv.boot_id && !!kv.now_boot && kv.boot_id !== kv.now_boot;
  const state = exitCode !== null ? (cancelled ? 'cancelled' : exitCode === 0 ? 'succeeded' : 'failed')
    : rebooted ? 'lost'
    : kv.alive === '1' ? 'running'
    : cancelled ? 'cancelled' : 'lost';
  const now = int(kv.now);
  const heartbeatAt = int(kv.heartbeat);
  return {
    state, pid: int(kv.pid), exitCode, startedAt: int(kv.started_at), heartbeatAt, finishedAt: int(kv.finished_at),
    now, heartbeatAgeMs: now !== null && heartbeatAt !== null ? Math.max(0, now - heartbeatAt) : null,
  };
}

/**
 * Background jobs under <home>/bots/<botId>/jobs/<jobId>, run through asAgent (the Bots' Unix user).
 * Exported for tests; the --multi companion serves it as the job.* methods.
 */
export function createJobRunner({ home, asAgent: as = (cmd, args) => [cmd, args], heartbeatSec = 10 }) {
  const botDir = (botId) => {
    if (!JOB_ID.test(String(botId))) throw new Error('bad bot id');
    return path.join(home, 'bots', String(botId));
  };
  const jobDir = (botId, jobId) => {
    if (!JOB_ID.test(String(jobId))) throw new Error('bad job id');
    return path.join(botDir(botId), 'jobs', String(jobId));
  };
  const sh = (script, args, timeoutMs = 30_000) => { const [c, a] = as('bash', ['-c', script, 'swarm-job', ...args.map(String)]); return exec(c, a, { timeoutMs }); };
  const status = async ({ botId, jobId }) => ({ jobId, ...jobState((await sh(JOB_STATUS, [jobDir(botId, jobId)])).toString()) });
  return {
    async start({ botId, jobId, command, env }) {
      if (typeof command !== 'string' || !command.trim()) throw new Error('command is required');
      if (command.length > 100_000) throw new Error('command is too long');
      const dir = jobDir(botId, jobId);
      // S15: a job may carry its notify URL and token (never logged); otherwise the launch is unchanged.
      const url = env?.SWARM_JOB_NOTIFY_URL, token = env?.SWARM_JOB_TOKEN;
      const notify = typeof url === 'string' && /^https?:\/\/\S{1,2000}$/.test(url) && typeof token === 'string' && JOB_TOKEN.test(token)
        ? [url, token, SWARM_NOTIFY_SCRIPT, path.join(home, '.local', 'bin')] : [];
      await sh(JOB_LAUNCH, [dir, botDir(botId), Math.max(1, Math.min(60, Math.round(heartbeatSec))), command, JOB_RUNNER, ...notify]);
      return status({ botId, jobId });
    },
    status,
    async tail({ botId, jobId, lines = 50 }) {
      const n = Math.max(1, Math.min(1000, Math.floor(Number(lines)) || 50));
      const out = (await sh(JOB_TAIL, [jobDir(botId, jobId), n])).toString();
      const parts = Object.fromEntries(out.split('\x1e').filter(Boolean).map((p) => [p.slice(0, p.indexOf('\n')), p.slice(p.indexOf('\n') + 1)]));
      return { jobId, stdout: parts.stdout ?? '', stderr: parts.stderr ?? '' };
    },
    async cancel({ botId, jobId }) {
      await sh(JOB_CANCEL, [jobDir(botId, jobId)], 20_000);
      return status({ botId, jobId });
    },
    async list({ botId }) {
      const root = path.join(botDir(botId), 'jobs');
      const ids = (await sh(JOB_LIST, [root])).toString().split('\n').map((l) => l.trim()).filter((id) => JOB_ID.test(id)).slice(-200);
      return { jobs: await Promise.all(ids.map((jobId) => status({ botId, jobId }).catch((e) => ({ jobId, state: 'missing', error: String(e?.message ?? e) })))) };
    },
  };
}

// ---------- one screen per Bot (--multi: a user's cloud VM) ----------

const SCREEN_W = bounded(opt('screen-width', process.env.SWARM_SCREEN_WIDTH ?? '1920'), 1920, 800, 3840);
const SCREEN_H = bounded(opt('screen-height', process.env.SWARM_SCREEN_HEIGHT ?? '1080'), 1080, 600, 2160);
const RUN_AS = opt('run-as', '');
const AGENT_HOME = path.resolve(opt('agent-home', RUN_AS ? `/home/${RUN_AS}` : DATA_DIR));
/** A command as the Bots' user (--run-as), so their shells and browsers can't read this process's token. */
const asAgent = (cmd, args) => (RUN_AS ? ['sudo', ['-n', '-u', RUN_AS, '-H', '--', cmd, ...args]] : [cmd, args]);
const have = (cmd) => { try { return (spawnSync('sh', ['-c', `command -v ${cmd}`]).status ?? 1) === 0; } catch { return false; } };
const jobRunner = createJobRunner({ home: AGENT_HOME, asAgent, heartbeatSec: Number(process.env.SWARM_JOB_HEARTBEAT_SEC ?? 10) });

/** Bot id -> its screen: an X display with its own desktop, Chrome profile and shell folder. */
const screens = new Map();
/** Bots whose screen lost its X server (it crashed or was killed): the next call opens a new screen. */
const lostScreens = new Set();
const usedDisplays = new Set();
/**
 * After Chrome restarted: the tab to act on, from Playwright's tab list ("- 0: (current) [title](url)"), or null to
 * keep the current one. Only when the current tab is a blank startup tab and Chrome restored others: the tab with
 * the Bot's last page (same URL, else same origin and path), else the last restored tab.
 */
export function restoredTab(listText, lastUrl) {
  const tabs = [...String(listText).matchAll(/^- (\d+): (\(current\) )?\[(.*?)\]\((.*)\)$/gm)].map((m) => ({ index: Number(m[1]), current: !!m[2], url: m[4] }));
  const blank = (u) => !u || u === 'about:blank' || u.startsWith('chrome://newtab');
  const samePage = (u) => { try { const a = new URL(u), b = new URL(lastUrl); return a.origin === b.origin && a.pathname === b.pathname; } catch { return false; } };
  const current = tabs.find((t) => t.current);
  const restored = tabs.filter((t) => !blank(t.url));
  if (!current || !blank(current.url) || !restored.length) return null;
  const pick = restored.find((t) => t.url === lastUrl) ?? restored.find((t) => samePage(t.url)) ?? restored.at(-1);
  return { index: pick.index, url: pick.url };
}
/** botId -> the Chrome (pid) that served its last browser call, and the page that call reported. */
const lastBrowser = new Map();

/** Every X server on this machine (Xvfb or Xorg, any user): pid -> display, from /proc. */
function hostXServers() {
  const found = new Map();
  let pids = [];
  try { pids = fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p)); } catch { return found; }
  for (const pid of pids) {
    try {
      if (!/^(Xvfb|Xorg)$/.test(fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim())) continue;
      found.set(Number(pid), fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').find((a) => /^:\d+$/.test(a)) ?? '?');
    } catch { /* gone */ }
  }
  return found;
}
/** The machine's X servers a few seconds ago, so a lost screen can say whether others stopped with it. */
let xServersBefore = new Map();
let xServersWatch = null;
const watchXServers = () => {
  xServersBefore = hostXServers();
  xServersWatch ??= setInterval(() => { if (screens.size) xServersBefore = hostXServers(); }, 5_000).unref();
};
/**
 * Why a screen's X server stopped when this companion did not close it. Xvfb exits with code 0 on SIGTERM or
 * SIGINT, so code 0 means another process stopped it. Whether the machine's other X servers stopped in the same
 * moment tells a machine-wide cleanup (pkill Xvfb) from one aimed at this display; a kill command still running
 * may name the sender.
 */
function xServerLoss(pid, code, signal) {
  const how = signal ? `signal ${signal}` : code === 0 ? 'code 0: a SIGTERM or SIGINT from another process; this companion did not stop it' : `code ${code}`;
  const now = hostXServers();
  const others = [...xServersBefore].filter(([p]) => p !== pid && !now.has(p)).map(([p, d]) => `${d} (pid ${p})`);
  const killers = [];
  try {
    for (const p of fs.readdirSync('/proc').filter((x) => /^\d+$/.test(x))) {
      try {
        const args = fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').split('\0').filter(Boolean);
        if (args.length && /^(pkill|killall|kill)$/.test(path.basename(args[0]))) killers.push(`${p}: ${args.join(' ').slice(0, 160)}`);
      } catch { /* gone */ }
    }
  } catch { /* no /proc */ }
  return `Xvfb pid ${pid} exited, ${how}. Other X servers that stopped in the last 5 s: ${others.join(', ') || 'none'} (of ${xServersBefore.size - (xServersBefore.has(pid) ? 1 : 0)} running).${killers.length ? ` Kill commands running now: ${killers.slice(0, 5).join('; ')}.` : ''}`;
}

/** pkill/pgrep pattern for the Chrome processes of exactly this profile (never a Bot whose id starts the same). */
const profilePattern = (profile) => `--user-data-dir=${profile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( |$)`;
// "--" first: the pattern itself starts with "--", which pgrep/pkill would otherwise read as an option.
const profileChromeRunning = (profile) => exec('pgrep', ['-f', '--', profilePattern(profile)]).then(() => true, () => false);

/**
 * Stop the Chrome that uses this Bot profile and wait until it is gone. SIGINT is Chrome's orderly shutdown,
 * which writes cookies and the session to disk so logins survive (SIGTERM exits without writing recent
 * cookies); SIGKILL only if it does not exit in time.
 */
async function stopProfileChrome(profile, timeoutMs = 10_000) {
  if (!(await profileChromeRunning(profile))) return;
  const [kc, ka] = asAgent('pkill', ['-INT', '-f', '--', profilePattern(profile)]);
  await exec(kc, ka).catch(() => {});
  for (let waited = 0; waited < timeoutMs && (await profileChromeRunning(profile)); waited += 200) await sleep(200);
  if (await profileChromeRunning(profile)) {
    const [k2, a2] = asAgent('pkill', ['-KILL', '-f', '--', profilePattern(profile)]);
    await exec(k2, a2).catch(() => {});
  }
}

/** Chrome's startup output, bounded and redacted: URL queries, fragments and credentials never reach the log. */
export function redactChromeOutput(text) {
  return String(text)
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, '$1[redacted]@')
    .replace(/([?#])[^\s'")]+/g, '$1[redacted]')
    .replace(/\b(token|key|secret|password|auth)[=:]\s*\S+/gi, '$1=[redacted]');
}

/**
 * Starts (or keeps waiting on) one screen's Chrome until its DevTools endpoint answers.
 * - Chrome picks its own free DevTools port (--remote-debugging-port=0) and prints it ("DevTools listening on
 *   ws://127.0.0.1:<port>/devtools/browser/<id>"). Only that port, read from this Chrome's own output, is used,
 *   and cdpUp(run) checks the answer comes from that browser id: a fixed port per display could be held by
 *   another program on a shared machine, and Playwright would drive that program's Chrome (and lose it).
 * - A Chrome this screen launched that is still alive inside its startup window is waited on, never stopped:
 *   a slow cold start (first boot of a VM on a shared CPU) is not a failure.
 * - A Chrome that answered before and is still running but does not answer now is busy (a loaded machine), not
 *   dead: it is waited on for a full window before it is restarted. Restarting it would close every tab.
 * - The Chrome being replaced is stopped by its own pid, and stop() then clears anything else holding the
 *   profile, so two Chromes never share one profile.
 * - An early exit fails at once with the exit code or signal and the last line Chrome printed.
 * - The wait adapts: a cold first start gets up to coldMs (45 s); later starts get twice the last observed
 *   start time, at least warmMs (20 s) and at most coldMs.
 */
export function chromeStarter({ label, cdpUp, launch, stop, log = () => {}, sleep: wait = sleep, clock = Date.now, coldMs = 45_000, warmMs = 20_000, pollMs = 250, stopMs = 10_000, closing = () => false }) {
  let current = null;
  let lastReadyMs = 0;
  let everUp = false;
  let starting = null;
  const windowMs = () => (everUp ? Math.min(coldMs, Math.max(warmMs, lastReadyMs * 2)) : coldMs);
  const lastLine = (run) => run.output.split('\n').map((l) => l.trim()).filter(Boolean).at(-1)?.slice(0, 300) ?? '';
  const tail = (run) => run.output.split('\n').filter(Boolean).slice(-6).join(' | ').slice(-1200);
  const exitText = (exit) => (exit.signal ? `signal ${exit.signal}` : `code ${exit.code}`);
  const secs = (ms) => Math.round(ms / 1000);
  // When a running Chrome must answer by: its startup window, or a full window from when it stopped answering.
  const deadline = (run) => (run.up ? run.stalledAt + run.stallWindow : run.startedAt + run.window);
  /** Stop a Chrome this screen launched, by its pid (SIGTERM, so it saves its session; SIGKILL if it hangs). */
  const end = async (run) => {
    if (!run || run.exit) return;
    run.stopping = true;
    try { run.proc.kill('SIGTERM'); } catch { /* gone */ }
    for (let waited = 0; !run.exit && waited < stopMs; waited += pollMs) await wait(pollMs);
    if (run.exit) return;
    try { run.proc.kill('SIGKILL'); } catch { /* gone */ }
    for (let waited = 0; !run.exit && waited < 2_000; waited += pollMs) await wait(pollMs);
  };
  const begin = async () => {
    await end(current);
    await stop();
    const run = { startedAt: clock(), cold: !everUp, window: windowMs(), exit: null, output: '', head: '', port: null, browserPath: null, up: false, stalledAt: null, stallWindow: 0, stopping: false };
    const proc = launch();
    run.proc = proc;
    run.pid = proc.pid;
    const keep = (chunk) => {
      // The DevTools port Chrome chose, from its first lines (unredacted, before the bounded diagnostics copy).
      if (!run.port && run.head.length < 16_384) {
        run.head += String(chunk);
        const m = run.head.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)(\/devtools\/browser\/[\w-]+)/);
        if (m && Number(m[1]) > 0 && Number(m[1]) < 65536) { run.port = Number(m[1]); run.browserPath = m[2]; }
      }
      run.output = (run.output + redactChromeOutput(chunk)).slice(-8192);
    };
    proc.stderr?.on('data', keep);
    proc.stdout?.on('data', keep);
    proc.on('error', (e) => { run.exit ??= { code: null, signal: null, error: e.message }; });
    proc.on('exit', (code, signal) => {
      run.exit ??= { code, signal };
      // A Chrome that was working and that nobody here stopped: say so now, with what it printed last.
      if (run.up && !run.stopping && !closing()) log(`Chrome for ${label} exited (${exitText(run.exit)}) while running (pid ${run.pid}). Output: ${tail(run) || '(none)'}`);
    });
    current = run;
    return run;
  };
  const answered = (run) => {
    if (run.up) {
      if (run.stalledAt !== null) log(`Chrome for ${label} answers again after ${clock() - run.stalledAt} ms.`);
    } else {
      lastReadyMs = clock() - run.startedAt;
      log(`Chrome for ${label} ready in ${lastReadyMs} ms${run.cold ? ' (cold start)' : ''}${run.port ? ` (DevTools port ${run.port})` : ''}.`);
    }
    run.up = true;
    run.stalledAt = null;
    everUp = true;
  };
  const attempt = async () => {
    if (current && !current.exit && await cdpUp(current)) { answered(current); return; }
    if (current && !current.exit && current.up && current.stalledAt === null) {
      current.stalledAt = clock();
      current.stallWindow = windowMs();
    }
    const live = current && !current.exit && clock() < deadline(current);
    if (current && !current.exit && !live) log(`Chrome for ${label} did not answer within ${secs(current.up ? current.stallWindow : current.window)} s; restarting it.`);
    let run = live ? current : await begin();
    // A Chrome an earlier call started may already be dead with its exit not yet reported (it crashed or was
    // killed), or stay unreachable for its whole window: that is not this call's failure. Start a fresh one, once.
    let mine = !live;
    if (live) {
      log(run.up ? `Chrome for ${label} is running but not answering (busy?); waiting up to ${secs(deadline(run) - clock())} s for it instead of restarting it.`
        : `Chrome for ${label} is still starting (${secs(clock() - run.startedAt)} s); waiting for it instead of restarting it.`);
    }
    for (;;) {
      if (!run.exit && await cdpUp(run)) { answered(run); return; }
      // Checked after the DevTools poll: the exit may be reported while it runs.
      if (run.exit && !mine) {
        log(`Chrome for ${label} exited (${exitText(run.exit)}) before this call; starting it again.`);
        run = await begin();
        mine = true;
        continue;
      }
      if (run.exit) {
        const reason = run.exit.error ? `could not run (${run.exit.error})` : `exited (${exitText(run.exit)})`;
        log(`Chrome for ${label} ${reason} after ${clock() - run.startedAt} ms. Output: ${tail(run) || '(none)'}`);
        const line = lastLine(run);
        throw new Error(`Chrome ${reason}${line ? `: ${line}` : ''}.`);
      }
      if (clock() >= deadline(run)) {
        if (!mine) {
          log(`Chrome for ${label} did not answer within ${secs(run.up ? run.stallWindow : run.window)} s; restarting it.`);
          run = await begin();
          mine = true;
          continue;
        }
        log(`Chrome for ${label} is running but DevTools did not answer within ${secs(run.window)} s (pid ${run.pid}). Output: ${tail(run) || '(none)'}`);
        const line = lastLine(run);
        throw new Error(`Chrome did not start within ${secs(run.window)} s${line ? `. Last output: ${line}` : ''}.`);
      }
      await wait(pollMs);
    }
  };
  return {
    ensure: () => (starting ??= attempt().finally(() => { starting = null; })),
    get current() { return current; },
    /** The DevTools port of the running Chrome this screen launched, or null. */
    get port() { return current && !current.exit ? current.port : null; },
  };
}

/** Chrome writes shared memory to /dev/shm; a small one (a container default of 64 MB) crashes heavy pages. */
function smallDevShm() {
  try { const s = fs.statfsSync('/dev/shm'); return s.blocks * s.bsize < 512 * 1024 * 1024; } catch { return true; }
}

/**
 * The inodes of listening Unix sockets with this path in /proc/net/unix (abstract names start with "@"), or null
 * if unknown. X servers also listen on the abstract name "@/tmp/.X11-unix/X<n>", which every process sharing the
 * network namespace sees even when its /tmp (and so its lock file and socket file) is private, for example an X
 * server in a container on the same host. X clients, Chrome included, try that abstract name first.
 */
function unixListeners(name) {
  try {
    return fs.readFileSync('/proc/net/unix', 'utf8').split('\n').slice(1).map((line) => line.trim().split(/\s+/))
      .filter((f) => f[7] === name && f[3] === '00010000').map((f) => f[6]);
  } catch { return null; }
}

/** The socket inodes a process holds open, or null if unknown. */
function socketInodes(pid) {
  try {
    const dir = `/proc/${pid}/fd`;
    return new Set(fs.readdirSync(dir).map((fd) => { try { return fs.readlinkSync(`${dir}/${fd}`).match(/^socket:\[(\d+)\]$/)?.[1]; } catch { return null; } }).filter(Boolean));
  } catch { return null; }
}

/**
 * Display numbers for Bot screens: 100 to 299 by default. Low numbers belong to the machine's own desktops and
 * seats (a shared host's session manager reclaims :10 to :20 for its seats, ending any X server found there).
 * SWARM_DISPLAYS=from-to narrows the range (tests aim a foreign X server at the number the companion would take).
 */
export const DISPLAY_RANGE = (() => {
  const m = String(process.env.SWARM_DISPLAYS ?? '').match(/^(\d+)-(\d+)$/);
  const from = m ? Number(m[1]) : 100, to = m ? Number(m[2]) : 299;
  return from >= 1 && to >= from && to < 10_000 ? { from, to } : { from: 100, to: 299 };
})();

/**
 * A display number in [from, to] that isTaken(n) does not reject, starting at a random number and wrapping around,
 * so companions started at the same moment rarely ask for the same one. Null when every number is taken.
 */
export function pickDisplay({ from = DISPLAY_RANGE.from, to = DISPLAY_RANGE.to, random = Math.random, isTaken }) {
  const size = to - from + 1;
  const start = Math.min(size - 1, Math.floor(random() * size));
  for (let i = 0; i < size; i++) {
    const n = from + ((start + i) % size);
    if (!isTaken(n)) return n;
  }
  return null;
}

function freeDisplay(skip = new Set()) {
  const n = pickDisplay({
    isTaken: (n) => usedDisplays.has(n) || skip.has(n) || fs.existsSync(`/tmp/.X11-unix/X${n}`) || fs.existsSync(`/tmp/.X${n}-lock`)
      // An X server whose lock file this process cannot see (its /tmp is private) still holds the abstract socket.
      || !!unixListeners(`@/tmp/.X11-unix/X${n}`)?.length,
  });
  if (n === null) throw new Error('No free display number.');
  return n;
}


/** The pid in an X server's lock file, or null. */
function displayLockPid(n) {
  try { return Number(fs.readFileSync(`/tmp/.X${n}-lock`, 'utf8').trim()) || null; } catch { return null; }
}

/**
 * Start Xvfb on a display no one else holds. Another companion on the same machine (a second Bot computer, or tests
 * running side by side) can pick the same free number at the same moment. The X lock file decides: only the Xvfb whose
 * pid it names owns the display, and the loser exits. (Chrome's DevTools port is chosen by Chrome, not by the display
 * number: see chromeStarter.)
 */
async function claimDisplay(startXvfb) {
  const taken = new Set();
  let failed = 0;
  for (let attempt = 0; attempt < 20; attempt++) {
    const n = freeDisplay(taken);
    taken.add(n);
    usedDisplays.add(n);
    const xvfb = startXvfb(`:${n}`);
    let exited = false;
    xvfb.once('exit', () => { exited = true; });
    const ready = () => !exited && displayLockPid(n) === xvfb.pid && fs.existsSync(`/tmp/.X11-unix/X${n}`);
    for (let i = 0; i < 50 && !exited && !ready(); i++) await sleep(100);
    // Every listener on the display's abstract name must be our own Xvfb's, or X clients would reach another server.
    const ours = () => {
      const listeners = unixListeners(`@/tmp/.X11-unix/X${n}`), held = socketInodes(xvfb.pid);
      return !listeners || !held || listeners.every((inode) => held.has(inode));
    };
    if (ready() && ours()) return { n, xvfb };
    usedDisplays.delete(n);
    const lockedByOther = displayLockPid(n) !== null && displayLockPid(n) !== xvfb.pid;
    try { xvfb.kill('SIGKILL'); } catch { /* gone */ }
    // Another X server holds the display (its lock, or its sockets with -nopn): try another number, at most 20.
    // Xvfb failing with no other server in sight three times means it cannot start at all.
    if (!lockedByOther && !unixListeners(`@/tmp/.X11-unix/X${n}`)?.length && ++failed >= 3) throw new Error('The virtual screen (Xvfb) did not start.');
  }
  throw new Error('No free display number.');
}

async function createScreen(botId) {
  const procs = [];
  // -ac: the Bots' user (a different Unix user) may draw on this display; -nolisten tcp keeps it local.
  const { n, xvfb } = await claimDisplay((display) => {
    // -nopn: exit unless every local socket for the display is ours, rather than run half-reachable.
    const p = spawn('Xvfb', [display, '-screen', '0', `${SCREEN_W}x${SCREEN_H}x24`, '-nolisten', 'tcp', '-nopn', '-ac'], { stdio: 'ignore' });
    p.on('error', () => {});
    return p;
  });
  procs.push(xvfb);
  // A screen whose X server died cannot start Chrome again ("The platform failed to initialize"). Replace it on the
  // next call instead of failing every call after it.
  const life = { closing: false };
  watchXServers();
  xvfb.once('exit', (code, signal) => { if (!life.closing) { log(`Screen :${n} of Bot ${botId} lost its X server; it reopens on the next call. ${xServerLoss(xvfb.pid, code, signal)}`); lostScreens.add(botId); } });
  // Is this screen's X server still running? (Its exit event can arrive after Chrome already failed on it.)
  const xAlive = () => {
    if (xvfb.exitCode !== null || xvfb.signalCode !== null) return false;
    try { return !/^\d+ \(.*\) Z /.test(fs.readFileSync(`/proc/${xvfb.pid}/stat`, 'utf8')); } catch { return false; }
  };
  const display = `:${n}`;
  const env = { ...process.env, DISPLAY: display };
  const start = (cmd, args, e = env) => { const p = spawn(cmd, args, { env: e, stdio: 'ignore' }); p.on('error', () => {}); procs.push(p); return p; };
  try {
    if (have('xfwm4')) start('xfwm4', ['--compositor=off']);
    if (have('xfdesktop')) start('dbus-run-session', ['--', 'xfdesktop', '--disable-wm-check']);
    const botDir = path.join(AGENT_HOME, 'bots', botId);
    const profile = path.join(AGENT_HOME, 'profiles', botId);
    const [mc, ma] = asAgent('mkdir', ['-p', botDir, profile]);
    await exec(mc, ma);
    // Chrome's DevTools endpoint for Playwright: on loopback only, on the port this screen's own Chrome chose, and
    // answered by that same Chrome (its browser id), never by whatever else holds the port after it exited.
    const cdpUp = async (run) => {
      if (!run?.port) return false;
      try {
        const r = await fetch(`http://127.0.0.1:${run.port}/json/version`, { signal: AbortSignal.timeout(1500) });
        return r.ok && String((await r.json())?.webSocketDebuggerUrl ?? '').endsWith(run.browserPath);
      } catch { return false; }
    };
    const smallShm = smallDevShm();
    const chrome = chromeStarter({
      label: botId, cdpUp, log, closing: () => life.closing,
      // A Chrome left behind by an earlier companion (crash or restart) may still hold this profile on another
      // display, and a profile restored on a new machine (an archived VM) keeps a lock naming the old host.
      // Either makes a new Chrome hand off to it or refuse the profile. This profile belongs to this Bot alone.
      stop: async () => {
        await stopProfileChrome(profile);
        const [rc, ra] = asAgent('rm', ['-f', ...['SingletonLock', 'SingletonSocket', 'SingletonCookie'].map((f) => path.join(profile, f))]);
        await exec(rc, ra).catch(() => {});
      },
      launch: () => {
        const [c, a] = asAgent('env', [`DISPLAY=${display}`, CHROME, `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
          '--no-first-run', '--no-default-browser-check', '--password-store=basic', '--disable-features=Translate,MediaRouter', '--hide-crash-restore-bubble',
          '--window-position=0,0', `--window-size=${SCREEN_W},${SCREEN_H}`, '--start-maximized', ...(smallShm ? ['--disable-dev-shm-usage'] : []), ...(NO_SANDBOX ? ['--no-sandbox'] : []), 'about:blank']);
        // stderr is kept (bounded, redacted) so a failed start logs why; stdout carries nothing useful.
        return spawn(c, a, { env, stdio: ['ignore', 'ignore', 'pipe'] });
      },
    });
    // Chrome cannot run on a display whose X server is gone. Nothing ran on the page yet, so the call moves to a
    // new screen (screenFor reopens it) instead of failing.
    const screenLost = () => Object.assign(new Error(`The virtual screen ${display} stopped.`), { screenLost: true });
    const ensureChrome = async () => {
      if (!xAlive()) throw screenLost();
      if (chrome.port && await cdpUp(chrome.current)) return;
      try { await chrome.ensure(); }
      catch (e) {
        for (let i = 0; i < 5 && xAlive(); i++) await sleep(100);
        if (!xAlive()) throw screenLost();
        throw e;
      }
      // Give Chrome the keyboard too: a window manager on a virtual screen doesn't always focus new windows.
      const ids = (await exec('xdotool', ['search', '--onlyvisible', '--class', '[Cc]hrome'], { env }).catch(() => Buffer.from(''))).toString().trim().split('\n').filter(Boolean);
      if (ids.length) await exec('xdotool', ['windowactivate', ids.at(-1)], { env }).catch(() => {});
    };
    let mcp = null;
    let mcpStarting = null;
    // One Playwright per Bot, even when the warm-up and the first task ask at the same moment.
    // Playwright attaches to the DevTools port of the Chrome running now; a restarted Chrome has a new port.
    const getMcp = async () => {
      const endpoint = `http://127.0.0.1:${chrome.port}`;
      if (mcp && !mcp.dead && mcp.endpoint === endpoint) return mcp;
      return (mcpStarting ??= (async () => {
        if (mcp && !mcp.dead) {
          log(`Playwright for ${botId} restarts: Chrome's DevTools endpoint changed (${mcp.endpoint} -> ${endpoint}, Chrome restarted).`);
          mcp.closedHere = true;
          mcp.close();
        }
        const out = path.join(DATA_DIR, 'playwright', botId);
        fs.mkdirSync(out, { recursive: true });
        mcp = await new McpProcess(PLAYWRIGHT_MCP, ['--cdp-endpoint', endpoint, '--output-dir', out, '--image-responses', 'allow',
          '--timeout-settle', String(bounded(process.env.SWARM_BROWSER_SETTLE_MS ?? '150', 150, 0, 2000)),
          ...(process.env.SWARM_BROWSER_FAST !== '0' ? CLOUD_MCP_ARGS : [])], out).init();
        mcp.endpoint = endpoint;
        const started = mcp;
        started.proc.on('exit', (code, signal) => { if (!started.closedHere) log(`Playwright for ${botId} stopped (${signal ? `signal ${signal}` : `code ${code}`}); it restarts on the next call.`); });
        return mcp;
      })().finally(() => { mcpStarting = null; }));
    };
    let browserQueue = Promise.resolve();
    const browser = (tool, args = {}, opts = {}) => {
      const queued = performance.now();
      const p = serialCommand(browserQueue, () => browserCall(tool, args, performance.now() - queued, opts));
      browserQueue = p.catch(() => {});
      return p;
    };
    /**
     * The first call on a Chrome that replaced the one this Bot used last (Chrome or its screen stopped): pages open
     * then are gone. If Chrome restored tabs and the current one is its blank startup tab, select the restored tab
     * holding the Bot's last page, so the call acts there. The returned note tells the Bot what happened.
     */
    const afterRestart = async (mcp, lastUrl) => {
      let picked = null;
      try {
        const listed = await mcp.request('tools/call', { name: 'browser_tabs', arguments: { action: 'list' } }, 20_000);
        picked = restoredTab((listed?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n'), lastUrl);
        if (picked) await mcp.request('tools/call', { name: 'browser_tabs', arguments: { action: 'select', index: picked.index } }, 20_000);
      } catch { /* the call itself reports the browser's state */ }
      log(`Browser of Bot ${botId} restarted since its last call${picked ? `; selected the restored tab ${picked.url}` : ''}.`);
      return `Note: the browser restarted since the last browser action (it was closed, or Chrome or its screen stopped), so pages open then were closed${picked ? `; the restored tab ${picked.url} is now current` : ''}. A form sent just before may not have completed: check the page before sending it again.`;
    };
    const browserCall = async (tool, args = {}, queueMs = 0, { warm = false } = {}) => {
      if (!BROWSER_TOOLS.has(tool)) throw new Error(`Unknown browser tool ${tool}.`);
      if (!PLAYWRIGHT_MCP) throw new Error('The browser tools are not installed on this computer yet (it updates on its next restart). For now, use open_browser and the computer_* tools.');
      const started = performance.now();
      await ensureChrome();
      const mcp = await getMcp();
      const runPid = chrome.current?.pid;
      const before = lastBrowser.get(botId);
      // The warm-up call leaves this to the Bot's own first call, which gets the note.
      const restartNote = !warm && before?.pid && before.pid !== runPid ? await afterRestart(mcp, before.url) : '';
      const readyMs = performance.now() - started;
      const sent = performance.now();
      const r = await mcp.request('tools/call', { name: tool, arguments: args }, 150_000);
      let content = r?.content ?? [];
      // After an action that changes the page, return the updated page too, so the Bot doesn't need
      // another round trip to read it (Playwright saves that snapshot to a file the Bot can't open).
      const mentionsSnapshot = content.some((c) => c.type === 'text' && /- \[Snapshot\]\(/.test(c.text));
      if (!r?.isError && PAGE_CHANGING.has(tool) && mentionsSnapshot) {
        // The action already took a snapshot. Read that exact file rather than making
        // Playwright observe the page a second time. Only its own output directory is readable.
        const out = path.join(DATA_DIR, 'playwright', botId);
        let text = '';
        try {
          const link = content.filter(c => c.type === 'text').map(c => c.text).join('\n').match(/^- \[Snapshot\]\(([^)]+)\)/m)?.[1];
          if (link) {
            const file = fs.realpathSync(path.resolve(out, link));
            const root = fs.realpathSync(out) + path.sep;
            if (file.startsWith(root) && fs.statSync(file).size <= 2 * 1024 * 1024) text = `### Snapshot\n\`\`\`yaml\n${fs.readFileSync(file, 'utf8')}\n\`\`\``;
          }
        } catch { /* a different MCP version may not expose a readable file */ }
        if (!text) {
          const snap = await mcp.request('tools/call', { name: 'browser_snapshot', arguments: {} }, 60_000).catch(() => null);
          text = (snap?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
        }
        if (text) {
          content = content.map((c) => (c.type === 'text' ? { ...c, text: c.text.replace(/- \[Snapshot\]\([^)]*\)\n?/g, '') } : c));
          content.push({ type: 'text', text });
        } else content.push({ type: 'text', text: 'The page snapshot could not be read. Call browser_snapshot before choosing element targets.' });
      } else {
        content = content.map((c) => (c.type === 'text' ? { ...c, text: c.text.replace(/- \[Snapshot\]\([^)]*\)/g, '- Call browser_snapshot to read the page.') } : c));
      }
      const captcha = r?._meta?.swarm ? r._meta.swarm.captcha ?? null : !r?.isError && (PAGE_CHANGING.has(tool) || tool === 'browser_snapshot') ? await detectCaptcha().catch(() => null) : null;
      // The generated Playwright code is noise for the Bot (and costs tokens): keep the result and the page.
      content = content.map((c) => (c.type === 'text' ? { ...c, text: c.text.replace(/### Ran Playwright code\n```js\n[\s\S]*?\n```\n?/g, '').trim() } : c)).filter((c) => c.type !== 'text' || c.text);
      if (!warm) {
        const texts = content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
        const url = texts.match(/^- Loading URL: (\S+)/m)?.[1] ?? texts.match(/^- Page URL: (\S+)/m)?.[1] ?? before?.url ?? null;
        lastBrowser.set(botId, { pid: runPid, url });
      }
      if (restartNote) content.unshift({ type: 'text', text: restartNote });
      return { content, isError: !!r?.isError, captcha, timing: { ...r?._meta?.swarm?.timing, queueMs, readyMs, mcpRoundTripMs: performance.now() - sent, companionMs: performance.now() - started } };
    };
    /** The CAPTCHA (kind, url, title) on the Bot's current page, or null. */
    const detectCaptcha = async () => {
      if (!PLAYWRIGHT_MCP) return null;
      await ensureChrome();
      const res = await (await getMcp()).request('tools/call', { name: 'browser_evaluate', arguments: { function: CAPTCHA_DETECTOR } }, 20_000);
      const text = (res?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
      const json = text.match(/### Result\n([\s\S]*?)(?:\n### |$)/)?.[1];
      const found = json ? JSON.parse(json) : null;
      return found?.kind ? found : null;
    };
    // Warm start: Chrome and Playwright come up in the background, so the first browser action is quick.
    const warm = () => { if (PLAYWRIGHT_MCP) browser('browser_tabs', { action: 'list' }, { warm: true }).catch((e) => log(`Browser warm-up for ${botId}: ${e.message}`)); };
    const openUrl = async (url) => {
      if (PLAYWRIGHT_MCP) return void (await browser('browser_navigate', { url }));
      // An older VM image without Playwright: open the page in the Bot's Chrome directly.
      await ensureChrome();
      const [c, a] = asAgent('env', [`DISPLAY=${display}`, CHROME, `--user-data-dir=${profile}`, ...(NO_SANDBOX ? ['--no-sandbox'] : []), url]);
      spawn(c, a, { env, stdio: 'ignore' }).on('error', () => {});
    };
    const d = new Desktop(makeLinuxBackend({ display, open: openUrl }), { cwd: botDir, env, user: RUN_AS || undefined });
    await d.init();
    log(`Screen ${display} ready for Bot ${botId} (Xvfb pid ${xvfb.pid})${PLAYWRIGHT_MCP ? '' : ' (Playwright not found: browser tools unavailable)'}`);
    return { botId, n, display, profile, procs, life, desktop: d, browser, detectCaptcha, warm, closeBrowser: () => { if (mcp) { mcp.closedHere = true; mcp.close(); } } };
  } catch (e) {
    life.closing = true;
    for (const p of procs.reverse()) { try { p.kill('SIGKILL'); } catch { /* gone */ } }
    usedDisplays.delete(n);
    throw e;
  }
}

function screenFor(botId) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(botId))) throw new Error('bad bot id');
  // A screen still shutting down holds this Bot's profile: reopen only after it is gone.
  const shutting = closingScreens.get(botId);
  if (shutting) return shutting.then(() => screenFor(botId));
  if (lostScreens.delete(botId) && screens.has(botId)) return closeScreen(botId).then(() => screenFor(botId));
  let p = screens.get(botId);
  if (!p) {
    // Low on memory: first close the least recently used idle browser of another Bot.
    p = makeRoomForScreen(botId).catch((e) => log(`Could not free memory: ${e.message}`)).then(() => createScreen(botId));
    screens.set(botId, p);
    screenUse.set(botId, Date.now());
    if (closedScreens.delete(botId)) reportBrowsers();
    p.then((s) => { reportBrowsers(); s.warm?.(); }, () => { if (screens.get(botId) === p) screens.delete(botId); });
  }
  return p;
}

function closeScreen(botId) {
  const p = screens.get(botId);
  if (!p) return closingScreens.get(botId) ?? Promise.resolve();
  screens.delete(botId);
  reportBrowsers();
  const done = shutScreen(botId, p).finally(() => { if (closingScreens.get(botId) === done) closingScreens.delete(botId); });
  closingScreens.set(botId, done);
  return done;
}

async function shutScreen(botId, p) {
  const s = await p.catch(() => null);
  screenLeases.delete(botId);
  if (!s) return;
  if (s.life) s.life.closing = true;
  s.desktop.stopScreencasts();
  s.closeBrowser?.();
  // Let Chrome shut down in order (cookies and session written) before its display goes away.
  await stopProfileChrome(s.profile);
  for (const proc of s.procs.reverse()) { try { proc.kill('SIGTERM'); } catch { /* gone */ } }
  usedDisplays.delete(s.n);
  log(`Closed screen ${s.display} of Bot ${botId} (its browser profile is kept)`);
}

// ---------- closing idle Bot browsers (--multi) ----------
//
// Each Bot's browser (Xvfb, Chrome, Playwright MCP) costs about 400 MB, and a VM has 2 GB. A Bot's screen is
// closed after IDLE_MS without browser use, and the least recently used idle one is closed first when memory
// runs low. Never while it is watched, while that Bot has a request in flight, or while it has a running
// background job; when unsure, it stays open. Chrome shuts down in order (stopProfileChrome), so its profile
// keeps cookies and logins, and the Bot's next browser or screen call reopens it.

/** botId -> last browser or screen use (ms). */
const screenUse = new Map();
/** botId -> requests in flight. */
const screenBusy = new Map();
const screenLeases = new Map();
/** botId -> last use, for screens closed while idle: still listed in Settings, with logins kept. */
const closedScreens = new Map();
/** botId -> a screen shutting down (its Chrome still holds the profile). */
const closingScreens = new Map();
/** Requests that use (or would start) the Bot's browser or screen. */
const BROWSER_USE = new Set(['browser', 'captcha', 'open', 'click', 'drag', 'type', 'key', 'scroll', 'screenshot']);
/** Before starting another screen, keep at least this much memory free (MB; 0 = never close for memory). */
const MIN_FREE_MB = Math.max(0, Number(process.env.SWARM_BROWSER_MIN_FREE_MB ?? 450) || 0);
const LRU_MIN_IDLE_MS = Math.max(0, Number(process.env.SWARM_BROWSER_LRU_MIN_IDLE_SEC ?? 60) * 1000);

/** Free memory (MB) for new processes: MemAvailable, or less if a cgroup limit is closer. Null if unknown. */
export function memoryAvailableMb(meminfo = process.env.SWARM_MEMINFO || '/proc/meminfo') {
  let free = null;
  try { const kb = Number(fs.readFileSync(meminfo, 'utf8').match(/^MemAvailable:\s+(\d+)/m)?.[1]); if (Number.isFinite(kb)) free = kb / 1024; } catch { /* unknown */ }
  if (!process.env.SWARM_MEMINFO) {
    try {
      const max = fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim();
      const cur = Number(fs.readFileSync('/sys/fs/cgroup/memory.current', 'utf8').trim());
      if (/^\d+$/.test(max) && Number.isFinite(cur)) free = Math.min(free ?? Infinity, (Number(max) - cur) / 1048576);
    } catch { /* no cgroup limit */ }
  }
  return free;
}

/** May this Bot's screen be closed now? Only if nobody watches it, nothing is in flight and no job runs. */
async function screenCanClose(botId) {
  const p = screens.get(botId);
  if (!p || (screenBusy.get(botId) ?? 0) > 0 || (screenLeases.get(botId) ?? 0) > Date.now()) return false;
  const s = await Promise.race([p.catch(() => null), sleep(50).then(() => null)]);
  if (!s || s.desktop.viewers.size) return false;
  try {
    const { jobs } = await jobRunner.list({ botId });
    if (jobs.some((j) => j.state === 'running' || j.state === 'starting')) return false;
  } catch { return false; }
  // Checked again: a request or viewer may have arrived while the jobs were listed.
  return screens.get(botId) === p && !(screenBusy.get(botId) ?? 0) && !s.desktop.viewers.size;
}

/** Close a Bot's screen to save memory (logins kept), if it may be closed. */
async function closeIdleScreen(botId, why) {
  if (!(await screenCanClose(botId))) return false;
  const last = screenUse.get(botId) ?? Date.now();
  log(`Closing Bot ${botId}'s browser (${why}); its logins are kept`);
  closedScreens.set(botId, last);
  await closeScreen(botId);
  reportBrowsers();
  return true;
}

async function sweepIdleScreens() {
  if (!IDLE_MS) return;
  for (const botId of [...screens.keys()]) {
    if (Date.now() - (screenUse.get(botId) ?? Date.now()) >= IDLE_MS) await closeIdleScreen(botId, `idle ${Math.round(IDLE_MS / 60_000 * 10) / 10} min`).catch(() => false);
  }
}

/** Low on memory before starting a screen: close the least recently used idle screen of another Bot. */
async function makeRoomForScreen(forBotId) {
  if (!MIN_FREE_MB) return;
  const free = memoryAvailableMb();
  if (free === null || free >= MIN_FREE_MB) return;
  const candidates = [...screens.keys()].filter((b) => b !== forBotId && Date.now() - (screenUse.get(b) ?? Date.now()) >= LRU_MIN_IDLE_MS)
    .sort((a, b) => (screenUse.get(a) ?? 0) - (screenUse.get(b) ?? 0));
  for (const botId of candidates) if (await closeIdleScreen(botId, `low memory: ${Math.round(free)} MB free`)) return;
}

if (MULTI && process.platform !== 'linux') {
  console.error('--multi runs on Linux (a cloud VM with Xvfb).');
  process.exit(2);
}

// ---------- browsers by Bot ----------

const browsers = new Map(); // botId -> Promise<BotBrowser>
let socket = null;
let binaryFrames = false;

const send = (msg) => {
  if (commandSignal()?.aborted) return;
  if (socket?.readyState !== WebSocket.OPEN) return;
  // Drop obsolete video under congestion so it cannot queue seconds of stale frames
  // in front of action replies. RPC responses and input acknowledgements are never dropped.
  if (msg.event === 'frame') {
    if (socket.bufferedAmount > 256 * 1024) return;
    if (binaryFrames) {
      const bot = Buffer.from(msg.botId);
      const header = Buffer.from([0x53, 0x57, 0x46, 0x31, bot.length]); // SWF1 + one-byte Bot ID length
      socket.send(Buffer.concat([header, bot, Buffer.isBuffer(msg.data) ? msg.data : Buffer.from(msg.data, 'base64')]));
      return;
    }
    if (Buffer.isBuffer(msg.data)) msg = { ...msg, data: msg.data.toString('base64') };
  }
  socket.send(JSON.stringify(msg));
};
const reportBrowsers = () => send({ event: 'browsers', bots: MULTI ? [...screens.keys()] : desktop ? [...desktop.used.keys()] : [...browsers.keys()],
  // --multi: screens closed while idle stay listed (with when they were last used); their logins are kept.
  ...(MULTI ? { closed: [...closedScreens].filter(([botId]) => !screens.has(botId)).map(([botId, lastUsedAt]) => ({ botId, lastUsedAt })) } : {}) });

function browserFor(botId) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(botId))) throw new Error('bad bot id');
  let p = browsers.get(botId);
  if (!p) {
    const b = new BotBrowser(
      botId,
      (id, data) => send({ event: 'frame', botId: id, data }),
      () => { if (browsers.get(botId) === p) { browsers.delete(botId); reportBrowsers(); } },
    );
    p = b.start().then(() => b);
    browsers.set(botId, p);
    p.then(() => { log(`Opened a browser for Bot ${botId}`); reportBrowsers(); }, (e) => { log(`Could not open a browser for Bot ${botId}: ${e.message}`); b.close(); if (browsers.get(botId) === p) browsers.delete(botId); });
  }
  return p.then((b) => { b.lastUsed = Date.now(); return b; });
}

async function closeBrowser(botId) {
  const p = browsers.get(botId);
  if (!p) return;
  browsers.delete(botId);
  reportBrowsers();
  try { (await p).close(); } catch { /* never started */ }
}

const METHODS = {
  screenshot: async (b) => b.screenshot(),
  open: async (b, p) => b.open(String(p.url ?? '')),
  click: async (b, p) => b.click(p),
  drag: async (b, p) => b.drag(p),
  type: async (b, p) => b.type(String(p.text ?? '')),
  key: async (b, p) => b.key(String(p.keys ?? '')),
  scroll: async (b, p) => b.scroll(p),
  'screencast.start': async (b) => b.startScreencast(),
  'screencast.stop': async (b) => b.stopScreencast(),
};

// Full desktop: every Bot shares this computer's screen.
const DESKTOP_METHODS = {
  screenshot: (d) => d.screenshot(),
  open: (d, p) => d.open(String(p.url ?? '')),
  click: (d, p) => d.click(p),
  drag: (d, p) => d.drag(p),
  type: (d, p) => d.type(String(p.text ?? '')),
  key: (d, p) => d.key(String(p.keys ?? '')),
  scroll: (d, p) => d.scroll(p),
  shell: (d, p) => d.shell(String(p.command ?? ''), Number(p.timeout) || 120),
  open_app: (d, p) => d.openApp(String(p.app ?? '')),
  list_apps: (d) => d.listApps(),
  'file.put': (d, p) => {
    if (!LOCAL_DEVICE || process.platform !== 'darwin') throw new Error('Copying files from Swarm is only available on the Swarm Mac app.');
    const data = Buffer.from(String(p.data ?? ''), 'base64');
    if (data.length > MAX_PUT_BYTES) throw new Error('That file is too large to copy (limit 10 MB).');
    return { path: putFileExclusive(path.join(os.homedir(), 'Downloads', 'Swarm'), p.name, data) };
  },
  'screencast.start': (d, p) => d.startScreencast(p.botId, p.mode),
  'screencast.stop': (d, p) => d.stopScreencast(p.botId),
  // Swarm Mac app only: which official CLIs are installed and signed in, and their own sign-in in Terminal.
  'cli.status': async () => {
    if (!LOCAL_DEVICE || process.platform !== 'darwin') throw new Error('CLI status is only available on the Swarm Mac app.');
    return (await import('./mac-cli.mjs')).cliStatus();
  },
  'cli.login': async (d, p) => {
    if (!LOCAL_DEVICE || process.platform !== 'darwin') throw new Error('Signing in from Swarm is only available on the Swarm Mac app.');
    const provider = String(p.provider ?? '');
    if (provider !== 'claude' && provider !== 'codex') throw new Error('Unknown CLI.');
    return (await import('./mac-cli.mjs')).openLogin(provider);
  },
};

async function handleDesktop(msg) {
  const { id, method, params = {} } = msg;
  let tracked = null;
  const received = performance.now();
  try {
    let result;
    if (MULTI && method === 'browser.keepalive') {
      for (const botId of Array.isArray(params.botIds) ? params.botIds : []) {
        if (/^[A-Za-z0-9_-]{1,64}$/.test(botId)) screenLeases.set(botId, Date.now() + 90_000);
      }
      return;
    }
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(params.botId))) throw new Error('bad bot id');
    if (MULTI) {
      // Each Bot has its own screen; nothing is shared between Bots but the shell's machine.
      if (method === 'input') { const sp = screens.get(params.botId); if (sp) (await sp).desktop.input(params); return; }
      if (method !== 'close' && !method.startsWith('job.')) {
        // Counted before any await, so an idle close can never race a request that just arrived.
        tracked = params.botId;
        screenBusy.set(tracked, (screenBusy.get(tracked) ?? 0) + 1);
        if (BROWSER_USE.has(method) && !params.peek && !params.viewer) screenUse.set(tracked, Date.now());
      }
      // Watching and thumbnails never start a closed (or never opened) browser: only the Bot's own use does.
      if ((method === 'screencast.start' || params.peek || params.viewer) && !screens.has(params.botId)) {
        throw new Error("This Bot's browser is closed. It opens again when the Bot uses it; its logins are kept.");
      }
      if (method.startsWith('job.')) {
        // Background jobs don't need the Bot's screen; they run under its folder as the Bots' user.
        const fn = { 'job.start': jobRunner.start, 'job.status': jobRunner.status, 'job.tail': jobRunner.tail, 'job.cancel': jobRunner.cancel, 'job.list': jobRunner.list }[method];
        if (!fn) throw new Error(`Unknown method ${method}`);
        result = await fn(params);
        if (method === 'job.start' || method === 'job.cancel') log(`${params.botId} ${method} ${params.jobId}${method === 'job.start' ? ` ${String(params.command).slice(0, 80)}` : ''}`);
        if (id !== undefined) send({ id, result });
        return;
      }
      if (method === 'close') {
        // Reset from Swarm: close it now and forget it (it no longer shows as closed while idle).
        closedScreens.delete(params.botId);
        result = await closeScreen(params.botId);
        reportBrowsers();
      } else if (method === 'captcha') result = { captcha: await (await screenFor(params.botId)).detectCaptcha() };
      else if (method === 'browser') {
        const tool = String(params.tool ?? '');
        const args = params.args && typeof params.args === 'object' ? params.args : {};
        // A screen whose X server died fails before the tool runs: reopen the screen and run the call there, once.
        result = await (await screenFor(params.botId)).browser(tool, args).catch(async (e) => {
          if (!e?.screenLost) throw e;
          log(`${e.message} Reopening the screen of Bot ${params.botId} for this call.`);
          lostScreens.add(params.botId);
          return (await screenFor(params.botId)).browser(tool, args);
        });
        log(`${params.botId} ${tool}`);
      }
      else if (method === 'screencast.stop' && !screens.has(params.botId)) result = {};
      else if (DESKTOP_METHODS[method]) {
        const d = (await screenFor(params.botId)).desktop;
        result = await DESKTOP_METHODS[method](d, params);
        if (!['screenshot', 'screencast.start', 'screencast.stop'].includes(method)) log(`${params.botId} ${method}${method === 'open' ? ` ${params.url}` : method === 'key' ? ` ${params.keys}` : method === 'shell' ? ` ${String(params.command).slice(0, 80)}` : ''}`);
      } else throw new Error(`Unknown method ${method}`);
      if (result && (method === 'browser' || method === 'screenshot')) result.timing = { ...result.timing, companionTotalMs: performance.now() - received };
      if (id !== undefined) send({ id, result: result ?? {} });
      return;
    }
    if (method === 'input') return desktop.input(params);
    if (method === 'close') {
      desktop.stopScreencast(params.botId);
      await localBrowser?.close(params.botId);
      if (desktop.used.delete(params.botId)) reportBrowsers();
    } else if (method === 'browser') {
      const resultForBrowser = () => localBrowser.call(params.botId, String(params.tool ?? ''), params.args && typeof params.args === 'object' ? params.args : {});
      desktop.used.set(params.botId, Date.now());
      reportBrowsers();
      result = await desktop.serial(resultForBrowser);
    } else if (method === 'captcha') {
      result = { captcha: await desktop.serial(() => localBrowser.captcha(params.botId)) };
    } else if (DESKTOP_METHODS[method]) {
      if (!params.peek && !method.startsWith('screencast.') && !method.startsWith('cli.')) {
        const first = !desktop.used.has(params.botId);
        desktop.used.set(params.botId, Date.now());
        if (first) reportBrowsers();
      }
      result = await DESKTOP_METHODS[method](desktop, params);
      if (!['screenshot', 'screencast.start', 'screencast.stop', 'list_apps', 'cli.status'].includes(method)) log(`${params.botId} ${method}${method === 'open' ? ` ${params.url}` : method === 'open_app' ? ` ${params.app}` : method === 'key' ? ` ${params.keys}` : method === 'shell' ? ` ${String(params.command).slice(0, 80)}` : ''}`);
    } else throw new Error(`Unknown method ${method}`);
    if (id !== undefined) send({ id, result: result ?? {} });
  } catch (e) {
    if (id !== undefined) send({ id, error: String(e?.message ?? e) });
  } finally {
    if (tracked) { const n = (screenBusy.get(tracked) ?? 1) - 1; if (n > 0) screenBusy.set(tracked, n); else screenBusy.delete(tracked); }
    // A finished request counts as use too, so a long action (a slow page) starts its idle time at its end.
    if (tracked && BROWSER_USE.has(method) && !params.peek && !params.viewer && screens.has(tracked)) screenUse.set(tracked, Date.now());
  }
}

async function handle(msg) {
  if (desktop || MULTI) return handleDesktop(msg);
  const { id, method, params = {} } = msg;
  try {
    let result;
    if (method === 'close') result = await closeBrowser(params.botId);
    else if (method === 'input') { const b = await browsers.get(params.botId); if (b) await b.input(params); return; }
    else if (METHODS[method]) {
      checkCommand();
      const signal = commandSignal();
      const cancel = () => { void closeBrowser(params.botId); };
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        const b = await browserFor(params.botId);
        checkCommand();
        result = await METHODS[method](b, params);
      } finally { signal?.removeEventListener('abort', cancel); }
      if (method !== 'screenshot' && method !== 'screencast.start' && method !== 'screencast.stop') log(`${params.botId} ${method}${method === 'open' ? ` ${params.url}` : method === 'key' ? ` ${params.keys}` : ''}`);
    } else throw new Error(`Unknown method ${method}`);
    if (id !== undefined) send({ id, result: result ?? {} });
  } catch (e) {
    if (id !== undefined) send({ id, error: String(e?.message ?? e) });
  }
}

// Close browsers nobody has used for a while (keeps this PC light). 0 = never.
// Cloud VMs: each idle Bot's whole screen closes (sweepIdleScreens), so more Bots fit in the VM's memory.
if (IS_MAIN && MULTI && IDLE_MS) setInterval(() => { void sweepIdleScreens().catch((e) => log(`Idle browser check failed: ${e.message}`)); }, Math.min(IDLE_SWEEP_MS, IDLE_MS)).unref();
if (IS_MAIN && !MULTI && IDLE_MS) setInterval(async () => {
  if (desktop) {
    const before = desktop.used.size;
    for (const [botId, t] of desktop.used) if (!desktop.viewers.has(botId) && Date.now() - t > IDLE_MS) { desktop.used.delete(botId); await localBrowser?.close(botId); }
    if (desktop.used.size !== before) reportBrowsers();
    return;
  }
  for (const [botId, p] of browsers) {
    const b = await p.catch(() => null);
    if (b && !b.screencasting && Date.now() - b.lastUsed > IDLE_MS) { log(`Closing idle browser for Bot ${botId}`); await closeBrowser(botId); }
  }
}, 60_000).unref();

// ---------- connection to Swarm ----------

/**
 * The Swarm Mac app can run Swarm's CLI bridge in this process, so Bots' replies come from Claude Code or Codex
 * signed in with the user's own plan on this Mac. Swarm sends a bridge pairing over this authenticated connection;
 * the CLIs keep their own sign-in, which Swarm never reads.
 */
const macBridge = {
  controller: null,
  async start(server, token) {
    if (!LOCAL_DEVICE) return;
    this.stop();
    if (String(server).replace(/\/+$/, '') !== SERVER) { log('Ignored a CLI bridge for a different server.'); return; }
    const controller = new AbortController();
    this.controller = controller;
    try {
      const [{ startBridge }, { cliStatus }] = await Promise.all([import('./cli-bridge.mjs'), import('./mac-cli.mjs')]);
      const status = await cliStatus().catch(() => ({}));
      if (controller.signal.aborted) return;
      log('Claude Code and Codex on this Mac now answer for your Bots, with your own plans.');
      await startBridge({ server: SERVER, token, codexPath: status.codex?.path || undefined, claudePath: status.claude?.path || undefined, signal: controller.signal, log: (m) => log(`CLI bridge: ${m}`) });
    } catch (e) {
      if (!controller.signal.aborted) log(`CLI bridge stopped: ${e?.message ?? e}`);
    }
  },
  stop() {
    this.controller?.abort(new Error('CLI bridge stopped'));
    this.controller = null;
  },
};

const wsUrl = `${SERVER.replace(/^http/, 'ws')}/api/companion${LOCAL_DEVICE ? '/local' : ''}`;
const agentActivity = IS_MAIN ? new AgentActivity({ file: STATUS_FILE }) : null;
if (agentActivity) setInterval(() => agentActivity.expire(), 5_000).unref();
let stopping = false;
let connectionCommands = null;
const remoteControl = new RemoteControlGate(!flag('no-remote-control'), (allowed) => {
  if (!LOCAL_DEVICE) return;
  if (!allowed) {
    if (desktop) { desktop.pendingInput.length = 0; desktop.stopScreencast('__desktop'); }
    agentActivity?.setController(null);
  }
  if (agentActivity) { agentActivity.remoteControl = allowed; agentActivity.write(); }
  send({ type: 'remote-control', allowed });
});
if (agentActivity) { agentActivity.remoteControl = remoteControl.allowed; agentActivity.write(); }
if (IS_MAIN && NATIVE_COMMANDS) {
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    buffer += chunk;
    if (buffer.length > 4096) { buffer = ''; remoteControl.set(false); return; }
    let end;
    while ((end = buffer.indexOf('\n')) !== -1) {
      const message = nativeControlMessage(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
      if (message?.type === 'remote-control') remoteControl.set(message.allowed);
      if (message?.type === 'prepare-quit') {
        // Ordinary Quit goes offline without setting the persistent Stop latch.
        // A saved-grant relaunch still sends resume:false and cannot lift a phone Stop.
        if (agentActivity) { agentActivity.quitting = true; agentActivity.write(); }
        void shutdown(0, { notify: false });
      }
    }
  });
  process.stdin.on('end', () => { if (!stopping) void shutdown(0); });
}
let backoff = 1000;
/** After timers ran late: the ping waiting for Swarm's answer on the current connection, if any. */
let wakeCheck = null;
let wakePings = 0;
const WAKE_ANSWER_MS = 3_000;

function connect() {
  if (stopping) return;
  const controller = new AbortController();
  connectionCommands = controller;
  const botCommands = new Map();
  const requests = new Map();
  const ws = new WebSocket(wsUrl);
  socket = ws;
  let welcomed = false;
  ws.onopen = () => {
    ws.send(JSON.stringify({ type: 'hello', token: TOKEN, version: VERSION, name: os.hostname(), platform: `${process.platform}-${process.arch}`, headless: DESKTOP || MULTI ? false : !HEADED, desktop: DESKTOP && !MULTI, mode: MULTI ? 'multi' : DESKTOP ? 'desktop' : 'browser', capabilities: { shell: DESKTOP || MULTI, browser: MULTI ? !!PLAYWRIGHT_MCP : !!localBrowser?.available, ...(LOCAL_DEVICE ? { halt: true, cli: true } : {}) }, ...(LOCAL_DEVICE ? { resume: !RESTARTED, remoteControl: remoteControl.allowed } : {}), width: MULTI ? SCREEN_W : desktop?.shotWidth ?? W, height: MULTI ? SCREEN_H : desktop ? Math.round((desktop.logical.h * desktop.shotWidth) / desktop.logical.w) : H }));
    if (LOCAL_DEVICE) ws.send(JSON.stringify({ type: 'remote-control', allowed: remoteControl.allowed }));
  };
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString()); } catch { return; }
    if (msg.type === 'pong') {
      if (wakeCheck && wakeCheck.ws === ws && msg.id === wakeCheck.id) {
        clearTimeout(wakeCheck.timer);
        log(`Timers ran ${wakeCheck.late} (this process was paused or starved, or the clock was set); Swarm still answers on this connection, so it stays open.`);
        wakeCheck = null;
      }
      return;
    }
    if (msg.type === 'welcome') {
      binaryFrames = msg.binaryFrames === true;
      backoff = 1000;
      if (MULTI && msg.mode !== 'multi') {
        console.error('This Swarm server is not set up for cloud VMs (COMPUTER_PROVIDER=cloudvm); --multi is refused.');
        shutdown(1);
        return;
      }
      if (MULTI) log(`Connected to ${SERVER}. Cloud VM ready: one screen per Bot.`);
      else if (DESKTOP && msg.mode !== 'desktop') {
        console.error('This Swarm server gives Bots a browser only (COMPUTER_PROVIDER=local). Start the companion without --desktop, or set COMPUTER_PROVIDER=desktop on the server.');
        shutdown(1);
        return;
      }
      else if (DESKTOP) log(`Connected to ${SERVER}. Your Bots can now use this computer's desktop (${desktop.b.name}, ${desktop.logical.w}x${desktop.logical.h}) and a shell. Press Ctrl+C to stop.`);
      else log(`Connected to ${SERVER}. Your Bots can now use a browser on this PC${HEADED ? '' : ' (headless; watch it from Swarm)'}. Press Ctrl+C to stop.`);
      welcomed = true;
      agentActivity?.setConnected(true);
      reportBrowsers();
      return;
    }
    if (msg.event === 'agent-activity') {
      if (socket === ws && welcomed) agentActivity?.event(msg);
      return;
    }
    if (LOCAL_DEVICE && msg.event === 'controller') {
      if (socket === ws && welcomed) agentActivity?.setController(remoteControl.allowed && msg.active === true ? String(msg.name ?? 'your phone') : null);
      return;
    }
    if (LOCAL_DEVICE && msg.event === 'halt') {
      // Stop from a linked phone: the same as Stop on this Mac. Nothing more runs until the user connects again here.
      if (socket !== ws || !welcomed) return;
      log(`Stopped from ${String(msg.name ?? 'your phone').slice(0, 60)}. Choose Connect this Mac in Swarm to continue.`);
      if (agentActivity) agentActivity.reason = 'halted';
      macBridge.stop();
      void shutdown(3, { notify: false });
      return;
    }
    if (LOCAL_DEVICE && msg.event === 'cli-bridge') {
      if (socket !== ws || !welcomed) return;
      if (msg.stop === true) macBridge.stop();
      else if (typeof msg.token === 'string' && typeof msg.server === 'string') void macBridge.start(msg.server, msg.token);
      return;
    }
    if (msg.method === 'cancel') {
      requests.get(msg.params?.id)?.abort(new Error('Request stopped'));
      return;
    }
    if (msg.method) {
      if (socket !== ws || controller?.signal.aborted || stopping || (controller && !welcomed)) return;
      if (LOCAL_DEVICE && !remoteControl.permits(msg)) {
        if (msg.id !== undefined) send({ id: msg.id, error: 'Control from your phone is turned off on this Mac.' });
        return;
      }
      // Suppress responses from an obsolete socket, including after a reconnect.
      if (controller) {
        const botId = msg.params?.botId;
        let bot = botCommands.get(botId);
        if (msg.method === 'close') {
          bot?.abort(new Error('Local Bot control closed'));
          botCommands.delete(botId);
          void runCommand(controller.signal, () => handle(msg));
        } else {
          if (!bot) { bot = new AbortController(); botCommands.set(botId, bot); }
          const request = new AbortController();
          if (msg.id !== undefined) requests.set(msg.id, request);
          void runCommand(AbortSignal.any([controller.signal, bot.signal, request.signal, ...(LOCAL_DEVICE && remoteControl.isRemote(msg) ? [remoteControl.commands.signal] : [])]), () => handle(msg))
            .finally(() => { requests.delete(msg.id); });
        }
      } else void handle(msg);
    }
  };
  ws.onclose = (ev) => {
    if (wakeCheck?.ws === ws) { clearTimeout(wakeCheck.timer); wakeCheck = null; }
    controller?.abort(new Error('Local desktop control disconnected'));
    const cleanup = localBrowser?.closeAll();
    if (desktop) desktop.pendingInput.length = 0;
    if (socket === ws) {
      socket = null;
      binaryFrames = false;
      agentActivity?.setConnected(false);
      desktop?.stopScreencasts();
      for (const pending of screens.values()) void pending.then(s => s.desktop.stopScreencasts(), () => {});
      for (const pending of browsers.values()) void pending.then(b => b.stopScreencast(), () => {}).catch(() => {});
    }
    if (stopping) return;
    if (ev.code === 4401) { if (agentActivity) agentActivity.reason = 'rejected'; console.error('Swarm rejected the pairing token. Get a new command from Settings → Computer → Connect your PC.'); shutdown(1); return; }
    if (ev.code === 4403) { if (agentActivity) agentActivity.reason = 'refused'; console.error(ev.reason || 'Swarm refused this companion.'); shutdown(1); return; }
    if (ev.code === 4409) { if (agentActivity) agentActivity.reason = 'replaced'; console.error('Another companion connected with this account, so this one is stopping.'); shutdown(1); return; }
    log(`Disconnected (${ev.code}${ev.reason ? ` ${ev.reason}` : ''}). Reconnecting in ${Math.round(backoff / 1000)}s…`);
    // Complete cleanup before accepting another local connection/profile session.
    setTimeout(() => { void Promise.resolve(cleanup).then(connect); }, backoff);
    backoff = Math.min(backoff * 2, MULTI ? 2_000 : 30_000);
  };
  ws.onerror = () => { /* onclose follows */ };
}

// A cloud VM that was suspended, or a Mac that slept, wakes with a dead connection: notice the clock
// jump and reconnect now instead of waiting for the server's ping to time out.
if (IS_MAIN && reconnectsOnWake({ multi: MULTI, localDevice: LOCAL_DEVICE })) {
  // Timers that ran late mean a wake from sleep or suspend (the connection is likely dead), or only that this process
  // was paused or starved for a while (the connection is fine, and closing it would fail every action in flight).
  // A cloud VM companion asks Swarm over the same connection first and reconnects only if it does not answer in
  // time. The native Mac reconnects at once, as before.
  watchForWake((gap, monotonicGap) => {
    if (!socket || stopping || wakeCheck) return;
    if (!MULTI) {
      log('Woke up after a pause; reconnecting.');
      backoff = 1000;
      agentActivity?.setConnected(false);
      try { socket.close(); } catch { /* */ }
      return;
    }
    const ws = socket;
    const late = `${(gap / 1000).toFixed(1)} s apart (monotonic clock: ${(monotonicGap / 1000).toFixed(1)} s)`;
    const id = ++wakePings;
    const reconnect = (why) => {
      if (wakeCheck?.id === id) { clearTimeout(wakeCheck.timer); wakeCheck = null; }
      if (socket !== ws || stopping) return;
      log(`Woke up after a pause (a 1 s timer ran ${late}) and ${why}; reconnecting.`);
      backoff = 1000;
      agentActivity?.setConnected(false);
      try { ws.close(); } catch { /* */ }
    };
    if (ws.readyState !== WebSocket.OPEN) return reconnect('the connection was not open');
    wakeCheck = { id, ws, late, timer: setTimeout(() => reconnect(`Swarm did not answer within ${WAKE_ANSWER_MS / 1000} s`), WAKE_ANSWER_MS) };
    try { ws.send(JSON.stringify({ type: 'ping', id })); } catch { reconnect('the connection could not send'); }
  });
}

async function shutdown(code = 0, { notify = LOCAL_DEVICE } = {}) {
  if (stopping) return;
  stopping = true;
  // Stop on the Mac (the indicator, Control+Option+Command+Esc, Disconnect or Quit): tell Swarm first, so it
  // ends every phone session and refuses phone input until the user connects again on this Mac.
  if (notify && code === 0 && socket?.readyState === WebSocket.OPEN) {
    try { socket.send(JSON.stringify({ event: 'stopped', reason: 'local' })); } catch { /* closing */ }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  macBridge.stop();
  connectionCommands?.abort(new Error('Local desktop control stopped'));
  desktop?.stopScreencasts();
  if (desktop) desktop.pendingInput.length = 0;
  await localBrowser?.closeAll();
  await Promise.all([...screens.keys()].map((botId) => closeScreen(botId).catch(() => {})));
  for (const botId of [...browsers.keys()]) await closeBrowser(botId).catch(() => {});
  try { socket?.close(); } catch { /* */ }
  agentActivity?.clear();
  process.exit(code);
}
if (IS_MAIN) {
  process.on('SIGINT', () => { log('Stopping…'); void shutdown(0); });
  process.on('SIGTERM', () => void shutdown(0));

  if (PARENT_PID) {
    setInterval(() => {
      try { process.kill(PARENT_PID, 0); } catch { log('Parent app stopped; stopping too.'); void shutdown(0); }
    }, LOCAL_DEVICE ? 500 : 3000).unref();
  }

  if (MULTI) log(`Swarm companion ${VERSION} · CLOUD VM: one screen per Bot${RUN_AS ? ` · Bots run as ${RUN_AS}` : ''} · files in ${AGENT_HOME}`);
  else if (DESKTOP) log(`Swarm companion ${VERSION} · FULL DESKTOP: Bots can see this screen, use the mouse and keyboard, and run shell commands as ${os.userInfo().username}`);
  else log(`Swarm companion ${VERSION} · Chrome: ${CHROME} · profiles: ${path.join(DATA_DIR, 'profiles')}${ALLOW_PRIVATE ? ' · local network ALLOWED' : ''}`);
  connect();
}
