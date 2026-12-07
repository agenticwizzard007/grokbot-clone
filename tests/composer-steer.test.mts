// S18: steer or queue from the composer (MPR-13.5, PAR-52; flags turn_steer, enter_steers).
// The D6 key mapping and request modes (pure), the bubble tag copy, and the GET /api/bots hint the
// composer reads. tests/composer-steer-ui.mjs drives the real composer. Run: npm run test:composer-steer
import assert from 'node:assert/strict';
import { after, beforeEach, describe, it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { enterIntent, requestMode, STEER_TAGS } from '../web/src/lib/steerKeys.ts';
import type { ComposerFlags } from '../web/src/lib/steerFlags.ts';

const flags = (turnSteer: ComposerFlags['turnSteer'], enterSteers: ComposerFlags['enterSteers'] = 'off'): ComposerFlags => ({ turnSteer, enterSteers });
const key = (k: Partial<{ key: string; shift: boolean; mod: boolean; composing: boolean }> = {}) => ({ key: 'Enter', shift: false, mod: false, composing: false, ...k });

describe('D6 key mapping', () => {
  it('flags off or log: Enter without Shift sends, exactly as main', () => {
    for (const f of [flags('off'), flags('off', 'on'), flags('log', 'on')]) {
      for (const coarse of [false, true]) for (const running of [false, true]) {
        assert.equal(enterIntent(key(), { flags: f, coarse, running }), 'send');
        assert.equal(enterIntent(key({ mod: true }), { flags: f, coarse, running }), 'send');
        assert.equal(enterIntent(key({ shift: true }), { flags: f, coarse, running }), null);
        assert.equal(enterIntent(key({ composing: true }), { flags: f, coarse, running }), null);
        assert.equal(enterIntent(key({ key: 'a' }), { flags: f, coarse, running }), null);
      }
    }
  });

  it('hardware keyboard, enter_steers on: Enter steers, Cmd or Ctrl+Enter queues; idle both send', () => {
    const f = flags('on', 'on');
    assert.equal(enterIntent(key(), { flags: f, coarse: false, running: true }), 'steer');
    assert.equal(enterIntent(key({ mod: true }), { flags: f, coarse: false, running: true }), 'queue');
    assert.equal(enterIntent(key({ shift: true }), { flags: f, coarse: false, running: true }), null);
    assert.equal(enterIntent(key(), { flags: f, coarse: false, running: false }), 'send');
    assert.equal(enterIntent(key({ mod: true }), { flags: f, coarse: false, running: false }), 'send');
  });

  it('enter_steers off keeps Enter queueing; Cmd or Ctrl+Enter steers', () => {
    const f = flags('on', 'off');
    assert.equal(enterIntent(key(), { flags: f, coarse: false, running: true }), 'queue');
    assert.equal(enterIntent(key({ mod: true }), { flags: f, coarse: false, running: true }), 'steer');
  });

  it('coarse pointer: Return inserts a newline in every state', () => {
    for (const enterSteers of ['on', 'off'] as const) for (const running of [false, true]) {
      assert.equal(enterIntent(key(), { flags: flags('on', enterSteers), coarse: true, running }), null);
    }
    assert.equal(enterIntent(key({ mod: true }), { flags: flags('on', 'on'), coarse: true, running: true }), 'queue');
  });

  it('request modes: idle sends omit the mode, as on main', () => {
    for (const intent of ['send', 'steer', 'queue'] as const) {
      assert.equal(requestMode(intent, flags('off'), true), undefined);
      assert.equal(requestMode(intent, flags('on', 'on'), false), undefined);
    }
    assert.equal(requestMode('steer', flags('on'), true), 'steer');
    assert.equal(requestMode('queue', flags('on'), true), 'queue');
    assert.equal(requestMode('send', flags('on'), true), 'queue');
    // Log: the server only records "would steer" and takes main's path.
    assert.equal(requestMode('steer', flags('log'), true), 'steer');
    assert.equal(requestMode('send', flags('log'), true), 'steer');
    assert.equal(requestMode('queue', flags('log'), true), undefined);
  });

  it('bubble tags read the B12.2 copy', () => {
    assert.deepEqual(STEER_TAGS, { pending: 'Queued', applied: 'Steered', converted: 'Sent as a new message', dropped: null });
  });
});

describe('GET /api/bots composer hint', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'composer-steer-'));
  Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', DEV_LOGIN: '1', SWARM_NO_SCHEDULER: '1',
    DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'), SESSION_SECRET: 'composer-steer-fixture',
    COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: 'fixture', DIRECT_API_KEY: 'fixture', OPENROUTER_API_KEY: '', LLM_PROVIDER: 'direct', INKBOX_TUNNEL: '0' });
  process.env.SWARM_FLAG_TURN_STEER = 'off'; process.env.SWARM_FLAG_ENTER_STEERS = 'off';
  const { db } = await import('../server/src/db.js');
  (await import('../server/src/agent/subagents.js')).initSubagents();
  (await import('../server/src/agent/rooms.js')).initRooms();
  const { api } = await import('../server/src/routes.js');
  const { createBot } = await import('../server/src/bots.js');
  const { setOverride } = await import('../server/src/lib/flags.js');
  const { settleAgentJobs } = await import('../server/src/agent/loop.js');
  const app = new Hono().route('/api', api);
  const login = await app.request('/api/auth/dev', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'composer-steer@example.test', name: 'Steer account' }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const { user } = await (await app.request('/api/auth/me', { headers: { cookie } })).json() as any;
  const bot = createBot(user.id, { name: 'Steer bot' });
  db.prepare("INSERT INTO turn_steers(id,user_id,bot_id,job_id,text,status,created_at) VALUES('stz_a',?,?,'job_a','also check pricing','applied',?)").run(user.id, bot.id, Date.now());
  db.prepare("INSERT INTO turn_steers(id,user_id,bot_id,job_id,text,status,created_at) VALUES('stz_b',?,?,'job_a','and the docs','converted',?)").run(user.id, bot.id, Date.now() + 1);
  const bots = async () => { const res = await app.request('/api/bots', { headers: { cookie } }); return { res, text: await res.text() }; };
  const live = (body: any) => body.live.find((l: any) => l.botId === bot.id);

  after(async () => { await settleAgentJobs(); db.close(); fs.rmSync(temp, { recursive: true, force: true }); });
  beforeEach(() => { setOverride(user.id, 'turn_steer', null); setOverride(user.id, 'enter_steers', null); });

  it('both flags off: the response is main\'s (no composer key, no steers)', async () => {
    const { res, text } = await bots();
    assert.equal(res.status, 200);
    const body = JSON.parse(text);
    assert.equal('composer' in body, false);
    assert.equal(live(body).steers, undefined);
    assert.match(res.headers.get('server-timing') ?? '', /^bots;dur=/);
  });

  it('turn_steer on: the modes and each Bot\'s steer statuses after a restart', async () => {
    setOverride(user.id, 'turn_steer', 'on');
    let body = JSON.parse((await bots()).text);
    assert.deepEqual(body.composer, { turnSteer: 'on', enterSteers: 'off' });
    assert.deepEqual(live(body).steers, [{ id: 'stz_a', status: 'applied' }, { id: 'stz_b', status: 'converted' }]);
    setOverride(user.id, 'enter_steers', 'on');
    const { res, text } = await bots();
    body = JSON.parse(text);
    assert.deepEqual(body.composer, { turnSteer: 'on', enterSteers: 'on' });
    assert.match(res.headers.get('content-type') ?? '', /application\/json/);
    assert.match(res.headers.get('server-timing') ?? '', /^bots;dur=/);
  });

  it('log mode reports the mode but adds no steers', async () => {
    setOverride(user.id, 'turn_steer', 'log');
    const body = JSON.parse((await bots()).text);
    assert.deepEqual(body.composer, { turnSteer: 'log', enterSteers: 'off' });
    assert.equal(live(body).steers, undefined);
  });
});
