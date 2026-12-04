// Live activity from subscription CLI runs: the official Codex and Claude Code
// binaries (local model endpoint, see tests/fixtures/real-cli-provider.mjs) call
// Swarm tools over MCP; each call must appear as persisted, replayable activity
// and stream over SSE as an `activity` event. Local fixtures only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const root = process.cwd(), tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'live-activity-cli-'));
async function port() { const s = http.createServer().listen(0, '127.0.0.1'); await once(s, 'listening'); const n = s.address().port; await new Promise(r => s.close(r)); return n; }
const apiPort = await port(), origin = `http://127.0.0.1:${apiPort}`;
const env = { PATH: process.env.PATH, SWARM_TEST_REAL_CLI: '1', NODE_ENV: 'test', SWARM_ROLE: 'standalone', DEV_LOGIN: '1', DB_PATH: path.join(tmp, 'db'), FILES_DIR: path.join(tmp, 'files'), CLI_PROFILES_DIR: path.join(tmp, 'profiles'), SESSION_SECRET: 'local-only', COMPUTER_PROVIDER: 'local', PORT: String(apiPort), APP_URL: origin, SERVER_URL: origin, XAI_API_KEY: 'fixture', XAI_BASE_URL: 'https://model.fixture/v1', DIRECT_API_KEY: '', LLM_PROVIDER: 'direct', COMPOSIO_API_KEY: 'fixture', INKBOX_TUNNEL: '0' };
let log = '';
const server = spawn(process.execPath, ['--import', 'tsx', 'tests/fixtures/cli-apps-server.mts'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
for (const s of [server.stdout, server.stderr]) s.on('data', b => { log += b; });
async function until(fn, label) { for (let n = 0; n < 600; n++) { if (await fn()) return; await new Promise(r => setTimeout(r, 100)); } throw Error(`Timed out: ${label}`); }
try {
  await until(() => fetch(`${origin}/api/health`).then(r => r.ok, () => false), 'server');
  for (const provider of ['codex', 'claude']) {
    const login = await fetch(`${origin}/api/auth/dev`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ email: `activity-${provider}@example.test`, name: 'Fixture account' }) });
    const headers = { cookie: login.headers.getSetCookie().map(c => c.split(';')[0]).join('; '), origin, 'content-type': 'application/json' };
    const { bots } = await (await fetch(`${origin}/api/bots`, { headers })).json();
    const bot = bots.find(b => b.isPrimary);
    await fetch(`${origin}/api/bots/${bot.id}/setup/skip`, { method: 'POST', headers });
    assert.equal((await fetch(`${origin}/api/fixture/cli`, { method: 'POST', headers, body: JSON.stringify({ botId: bot.id, provider }) })).status, 200);
    // Listen to the app's SSE stream while the CLI runs.
    const streamed = [];
    const controller = new AbortController();
    const sse = fetch(`${origin}/api/events`, { headers, signal: controller.signal }).then(async response => {
      const reader = response.body.getReader(); let buffer = '';
      for (;;) {
        const { value, done } = await reader.read(); if (done) return;
        buffer += Buffer.from(value).toString();
        let at; while ((at = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, at); buffer = buffer.slice(at + 2);
          const data = frame.split('\n').find(line => line.startsWith('data: '));
          if (data) { const event = JSON.parse(data.slice(6)); if (event.type === 'activity') streamed.push(event.event); }
        }
      }
    }).catch(() => {});
    assert.equal((await fetch(`${origin}/api/bots/${bot.id}/messages`, { method: 'POST', headers, body: JSON.stringify({ text: 'Create a fixture task.' }) })).status, 200);
    await until(async () => (await (await fetch(`${origin}/api/activity?after=0`, { headers })).json()).events.some(e => e.botId === bot.id && e.tool === 'create_task' && e.status === 'done'), `${provider} create_task activity`);
    await until(async () => streamed.some(e => e.tool === 'create_task' && e.status === 'done'), `${provider} streamed activity`);
    controller.abort(); await sse;
    const { events } = await (await fetch(`${origin}/api/bots/${bot.id}/activity`, { headers })).json();
    const task = events.find(e => e.tool === 'create_task');
    assert.equal(task.app, 'Tasks'); assert.equal(task.status, 'done'); assert.ok(task.durationMs >= 0); assert.ok(task.runId);
    assert.match(task.args, /title: Local fixture task/);
    assert.ok(task.result, 'the tool output is attached');
    assert.ok(streamed.filter(e => e.tool === 'create_task').some(e => e.status === 'running' || e.status === 'queued'), 'the running state streamed before completion');
    console.log(`PASS ${provider}: CLI tool call persisted and streamed as live activity`);
  }
} catch (error) { console.error(log.split('\n').slice(-40).join('\n')); throw error; }
finally { server.kill(); }
