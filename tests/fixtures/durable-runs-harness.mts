import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

export async function fixture(timeout = '4000', flags: Record<string, string> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'durable-run-'));
  const socket = net.createServer(); socket.listen(0, '127.0.0.1'); await once(socket, 'listening');
  const port = (socket.address() as any).port; await new Promise<void>(r => socket.close(() => r()));
  const base = `http://127.0.0.1:${port}`;
  const env = { PATH: process.env.PATH, NODE_ENV: 'test', SWARM_ROLE: 'standalone', DEV_LOGIN: '1', SWARM_DRAIN_TIMEOUT_MS: timeout,
    DB_PATH: `${root}/app.db`, FILES_DIR: `${root}/files`, CLI_PROFILES_DIR: `${root}/profiles`, FIXTURE_DIR: root,
    SESSION_SECRET: 'durable-fixture-only', PORT: String(port), APP_URL: base, SERVER_URL: base, COMPUTER_PROVIDER: 'local',
    SWARM_NO_SCHEDULER: '1', MEMORY_CONSOLIDATE_IDLE_MINUTES: '0', WHATSAPP_DISABLED: '1', INKBOX_TUNNEL: '0',
    LLM_PROVIDER: 'direct', DIRECT_MODEL: 'fixture', DIRECT_API_KEY: 'fixture', DIRECT_BASE_URL: `${base}/mock`, COMPOSIO_API_KEY: '', ...flags };
  let server: ChildProcess, logs = '', cookie = '';
  const calls = () => fs.existsSync(`${root}/dispatches`) ? fs.readFileSync(`${root}/dispatches`, 'utf8').trim().split('\n') : [];
  async function until(check: () => any, label: string) {
    for (let i = 0; i < 250; i++) { if (await check()) return; await new Promise(r => setTimeout(r, 40)); }
    throw new Error(`Timed out: ${label}\n${logs}`);
  }
  async function start() {
    server = spawn(process.execPath, ['--import', 'tsx', 'tests/fixtures/durable-runs-server.mts'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const out of [server.stdout, server.stderr]) out!.on('data', data => { logs += data.toString(); });
    await until(() => fetch(`${base}/api/health`).then(r => r.ok, () => false), 'server ready');
  }
  async function stop(signal: NodeJS.Signals = 'SIGKILL') {
    if (server.exitCode !== null || server.signalCode !== null) return;
    const exited = once(server, 'exit'); server.kill(signal); await exited;
  }
  async function request(url: string, data?: unknown, withCookie = true) {
    const response = await fetch(`${base}/api${url}`, { method: data === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...(withCookie ? { cookie } : {}) }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    return response;
  }
  await start();
  const login = await request('/auth/dev', { email: 'fixture@example.test', name: 'Fixture' });
  assert.equal(login.status, 200); cookie = login.headers.get('set-cookie')!.split(';')[0];
  const created = await request('/bots', { name: 'Durable fixture' });
  assert.equal(created.status, 200); const { bot } = await created.json() as any;
  const db = new Database(env.DB_PATH);
  db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(Date.now(), bot.id);
  async function send(text: string) { const r = await request(`/bots/${bot.id}/messages`, { text }); assert.equal(r.status, 200); return (await r.json() as any).jobIds[0]; }
  const job = (id: string) => db.prepare('SELECT * FROM agent_jobs WHERE id=?').get(id) as any;
  const rows = () => (db.prepare('SELECT body FROM rows WHERE bot_id=? ORDER BY seq').all(bot.id) as any[]).map(r => JSON.parse(r.body));
  return { root, base, db, bot, start, stop, send, until, request, calls, job, rows, logs: () => logs,
    signal: (signal: NodeJS.Signals) => server.kill(signal), exited: () => server.exitCode !== null || server.signalCode !== null, exitCode: () => server.exitCode,
    cleanup: async () => { await stop(); db.close(); fs.rmSync(root, { recursive: true, force: true }); } };
}
