#!/usr/bin/env node
// Local demo server for the iPhone screenshot run (.github/workflows/ios-ci.yml, job "screenshots").
// Seeds a throwaway SQLite database with tests/fixtures/ios-screenshots.seed.mts and serves the
// built web app (web/dist) from the API on 127.0.0.1. It never reads hosted credentials or the
// production database: the environment is built from scratch, every outbound fetch to a
// non-local host is answered with an empty JSON body, and the Google and Apple values below are
// placeholders that only make the sign-in buttons visible (they are never sent anywhere).
//
//   npm run build -w web && node scripts/apple-screenshot-server.mjs [--port 8787] [--info .context/ios-demo.json] [--scenario <name>]
//
// Writes { base, session, chat, toolChat } to the --info file once the server answers, then keeps running
// until it receives SIGINT or SIGTERM. With --scenario <name> it seeds the parity scenario
// tests/fixtures/parity-scenarios/<name>.mts instead and writes { base, session, scenario, fragment, expect }.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const option = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const root = path.resolve(import.meta.dirname, '..');
const port = Number(option('--port', '8787'));
const info = path.resolve(option('--info', path.join(root, '.context/ios-demo.json')));
const scenario = option('--scenario', null);
if (scenario !== null) {
  assert.match(String(scenario), /^[a-z0-9][a-z0-9-]{0,62}$/, '--scenario takes a scenario name such as smoke');
  assert.ok(fs.existsSync(path.join(root, 'tests/fixtures/parity-scenarios', `${scenario}.mts`)), `No parity scenario tests/fixtures/parity-scenarios/${scenario}.mts`);
}
assert.ok(fs.existsSync(path.join(root, 'web/dist/index.html')), 'Build the web app first: npm run build -w web');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-ios-demo-'));
const base = `http://127.0.0.1:${port}`;
const fixtureFile = path.join(temp, 'fixture.json');
const env = {
  PATH: process.env.PATH, HOME: temp, NODE_ENV: 'test', PHONE_QA_FIXTURE_FILE: fixtureFile,
  DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'), CLI_PROFILES_DIR: path.join(temp, 'profiles'),
  SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1', SESSION_SECRET: 'ios-screenshot-demo', COMPUTER_PROVIDER: 'local',
  INKBOX_TUNNEL: '0', WHATSAPP_DISABLED: '1', PORT: String(port), APP_URL: base, SERVER_URL: base,
  // Placeholders: they only switch on the sign-in buttons for the sign-in screenshot.
  GOOGLE_CLIENT_ID: 'demo-google-client', GOOGLE_CLIENT_SECRET: 'demo-google-secret',
  APPLE_TEAM_ID: 'DEMOTEAM00', APPLE_KEY_ID: 'DEMOKEY000', APPLE_PRIVATE_KEY: 'demo-placeholder', APPLE_IOS_CLIENT_ID: 'so.swarms.app',
};
const preload = path.join(temp, 'offline.mjs');
fs.writeFileSync(preload, `const fetchLocal = globalThis.fetch; globalThis.fetch = (input, init) => { const u = new URL(input instanceof Request ? input.url : input); if (['127.0.0.1', 'localhost'].includes(u.hostname)) return fetchLocal(input, init); return Promise.resolve(Response.json({ data: [], items: [] })); };`);

const children = [];
const logs = [];
function start(argv) {
  const child = spawn(process.execPath, argv, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  for (const stream of [child.stdout, child.stderr]) stream.on('data', d => { logs.push(String(d)); process.stderr.write(d); });
  return child;
}
let cleanup;
const stop = () => { cleanup?.(); for (const c of children) c.kill(); fs.rmSync(temp, { recursive: true, force: true }); };
process.on('SIGINT', () => { stop(); process.exit(0); });
process.on('SIGTERM', () => { stop(); process.exit(0); });

const seeding = start(scenario === null
  ? ['--import', 'tsx', 'tests/fixtures/ios-screenshots.seed.mts']
  : ['--import', 'tsx', 'tests/fixtures/parity-scenarios/seed.mts', scenario]);
assert.equal((await once(seeding, 'exit'))[0], 0, logs.join(''));
const server = start(['--import', preload, '--import', 'tsx', 'server/src/index.ts']);
let ok = false;
for (let i = 0; i < 600 && !ok; i++) {
  assert.equal(server.exitCode, null, logs.join(''));
  ok = await fetch(base).then(r => r.ok && r.headers.get('content-type')?.includes('text/html')).catch(() => false);
  if (!ok) await new Promise(r => setTimeout(r, 100));
}
if (!ok) { stop(); throw new Error(`Demo server did not start: ${logs.join('')}`); }
// Runtime fixtures (for example a paired test computer) serve every client, including native.
// Only local demo connections are created; production credentials never enter this process.
if (scenario !== null) {
  const { tsImport } = await import('tsx/esm/api');
  const { loadScenario } = await tsImport('../tests/fixtures/parity-scenarios/registry.mts', import.meta.url);
  const definition = await loadScenario(scenario);
  try { cleanup = await definition.setup?.(base); }
  catch (error) { stop(); throw error; }
}
const fixture = JSON.parse(fs.readFileSync(fixtureFile, 'utf8'));
fs.mkdirSync(path.dirname(info), { recursive: true });
const written = scenario === null
  ? { base, session: fixture.session, chat: fixture.chat, toolChat: fixture.toolChat }
  : { base, session: fixture.session, scenario: fixture.scenario, fragment: fixture.fragment, expect: fixture.expect };
// Written to a temporary name first, so a reader polling for the file never sees half of it.
fs.writeFileSync(`${info}.tmp`, JSON.stringify(written, null, 2) + '\n');
fs.renameSync(`${info}.tmp`, info);
console.log(`Demo server ready at ${base} (info: ${path.relative(root, info)})`);
