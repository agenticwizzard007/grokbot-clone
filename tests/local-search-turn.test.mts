// Real turn loop and CLI adapter; scripted model decisions and fixture-only providers.
// Counts demonstrate the guided flow, not the behavior or latency of a live model.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { startFakeModel, msg, call } from './parity/fixtures/fake-model.mts';
import type { FetchedResource } from '../server/src/agent/web-fetch.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'local-search-turn-'));
const model = await startFakeModel();
const bridgeServer = createServer();
bridgeServer.listen(0, '127.0.0.1'); await once(bridgeServer, 'listening');
const bridgeUrl = `ws://127.0.0.1:${(bridgeServer.address() as any).port}/api/cli-bridge`;
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1',
  DB_PATH: path.join(temp, 'test.db'), FILES_DIR: path.join(temp, 'files'), SESSION_SECRET: 'local-turn-fixture',
  COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '', INKBOX_TUNNEL: '0', ADMIN_EMAILS: '',
  DIRECT_API_KEY: 'fixture', DIRECT_BASE_URL: model.url, DIRECT_MODEL: 'fixture', LLM_PROVIDER: 'direct', OPENROUTER_API_KEY: '',
  GOOGLE_PLACES_API_KEY: '', BRAVE_SEARCH_API_KEY: '', SEARCH_PROVIDER: 'bing',
});
const { db } = await import('../server/src/db.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
const { createBot } = await import('../server/src/bots.js');
const { enqueue, settleAgentJobs } = await import('../server/src/agent/loop.js');
const { listRows } = await import('../server/src/store.js');
const { toolMap } = await import('../server/src/agent/tools.js');
const { createResearchClient } = await import('../server/src/agent/research-tools.js');
const { createCliPairing, selectCli, setCliRuntime } = await import('../server/src/cli/store.js');
const { attachCliSocket, refreshCli, disconnectCli } = await import('../server/src/cli/bridge.js');
const { setCodexModelReader } = await import('../server/src/cli/codex-models.js');
setCodexModelReader(async () => { throw new Error('Fixture catalog only'); });
attachCliSocket(bridgeServer);

const prompt = '3 pharmacies open now near Dubai Mall with ratings';
const baselinePolicy = fs.readFileSync(new URL('fixtures/research/local-routing-base.txt', import.meta.url), 'utf8');
const fixture = JSON.parse(fs.readFileSync(new URL('fixtures/research/local-pharmacies.json', import.meta.url), 'utf8'));
const nearby = fixture.places.filter((p: any) => p.displayName.text.startsWith('Fixture Mall'));
const response = (url: string, body: unknown): FetchedResource => ({ url, status: 200, contentType: 'application/json',
  body: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)), truncated: false });
const evidence = nearby.map((p: any, i: number) => ({ name: p.displayName.text, rating: i === 2 ? null : p.rating,
  hours: i === 1 ? null : 'Listed 24 hours; current opening status unverified', url: `https://fixture.example.test/pharmacy-${i}` }));
let toolCalls: string[] = [];
const client = createResearchClient({ config: () => ({ searchProvider: 'bing' }), fetch: async (url, options) => {
  await delay(10);
  if (url.includes('nominatim')) return response(url, [{ lat: '25.1972', lon: '55.2796' }]);
  if (url.includes('overpass')) return response(url, { elements: [...fixture.places.slice(0, 2), ...nearby].map((p: any, i: number) => ({
    type: 'node', id: i + 1, lat: p.location.latitude, lon: p.location.longitude, tags: { name: p.displayName.text, amenity: 'pharmacy' },
  })) });
  assert.equal(new URL(url).hostname, 'www.bing.com', 'no browser or per-place page reads');
  const query = new URL(url).searchParams.get('q')!;
  const named = evidence.filter(p => query.includes(p.name));
  if (!named.length) return response(url, '<li class="b_algo"><h2><a href="https://fixture.example.test/directory">Dubai pharmacies directory</a></h2><div class="b_caption"><p>Pharmacies in Dubai; branch ratings and hours unavailable.</p></div></li>');
  return response(url, `<ol>${named.map(p => `<li class="b_algo"><h2><a href="${p.url}">${p.name}</a></h2><div class="b_caption"><p>${p.rating ?? 'Rating unverified'}; ${p.hours ?? 'Hours unverified'}; Dubai Mall</p></div></li>`).join('')}</ol>`);
} });
const originals = new Map(['find_places', 'search_web'].map(name => [name, toolMap.get(name)!.impl]));
toolMap.get('find_places')!.impl = async a => {
  toolCalls.push('find_places');
  return { output: JSON.stringify(await client.findPlaces(a)), summary: 'Fixture places' };
};
toolMap.get('search_web')!.impl = async a => {
  toolCalls.push('search_web');
  return { output: JSON.stringify(await client.searchWeb(a)), summary: 'Fixture enrichment' };
};

function script(policy: string) {
  const guided = policy.includes('one web-search enrichment step');
  let rounds = 0, candidates: any[] = [], searches: any[] = [];
  return {
    get rounds() { return rounds; },
    accept(name: string, output: string) {
      const result = JSON.parse(output);
      if (name === 'find_places') {
        candidates = result.unverified_places ?? result.places;
        assert.equal(candidates.length, 3);
        assert.ok(candidates.every(p => p.distance_m <= 1500 && !p.name.includes('Business Bay')));
        if (guided) assert.equal(result.enrichment.queries.length, 3);
      } else searches.push(...result.results);
    },
    async next(): Promise<{ name: string; args: any } | { text: string }> {
      await delay(10); // Fixed model response latency in both scripts.
      const round = rounds++;
      // The base simulation follows broad discovery, places, then three individual enrichments.
      // It is an illustrative script based on the saved base prompt, not a recorded live trace.
      if (!guided && round === 0) return { name: 'search_web', args: { query: prompt } };
      if (round === (guided ? 0 : 1)) return { name: 'find_places', args: {
        query: 'pharmacies', near: fixture.near, scope: 'nearby', limit: 3, open_now: true,
      } };
      if (guided ? round === 1 : round >= 2 && round <= 4) {
        const names = guided ? candidates.map(p => p.name) : [candidates[round - 2].name];
        return { name: 'search_web', args: { query: `${names.map(n => JSON.stringify(n)).join(' OR ')} ${fixture.near} ratings opening hours` } };
      }
      assert.ok(searches.length, 'must enrich before answering on the no-key path');
      return { text: candidates.map((p, i) => {
        const source = searches.find(s => s.title === p.name);
        assert.ok(source, `Missing named evidence for ${p.name}`);
        return `${i + 1}. ${p.name}, ${Math.round(p.distance_m)} m: ${source.snippet} [Source](${source.url}). Open now unverified.`;
      }).join('\n') };
    },
  };
}

let activeScript: ReturnType<typeof script>;
let cliGenerations = 0, cliError: unknown;
const sockets: WebSocket[] = [];
async function connectCodex(userId: string) {
  const ws = new WebSocket(bridgeUrl); sockets.push(ws);
  const pending = new Map<string, (value: any) => void>();
  let welcomed!: () => void;
  const welcome = new Promise<void>(resolve => welcomed = resolve);
  const respond = (id: string, result: any) => ws.send(JSON.stringify({ id, result }));
  ws.on('message', async raw => {
    const rpc = JSON.parse(raw.toString());
    if (rpc.type === 'welcome') { welcomed(); return; }
    if (rpc.type === 'tool_result') { pending.get(rpc.callId)?.(rpc); return; }
    if (rpc.method === 'status') return respond(rpc.id, { codex: { installed: true, authenticated: true, subscription: true }, claude: { installed: false, authenticated: false, subscription: false } });
    if (rpc.method === 'catalog') return respond(rpc.id, { models: [{ id: 'codex/default', name: 'Fixture Codex', vision: true }], defaultModel: 'codex/default' });
    if (rpc.method !== 'generate') return;
    try {
      cliGenerations++;
      assert.equal(rpc.params.webSearch, true, 'exercise Codex native search enabled');
      assert.match(rpc.params.prompt, /Do not start native web search before find_places/);
      assert.match(rpc.params.prompt, /one web-search enrichment step/);
      assert.ok(rpc.params.nativeTools.some((t: any) => t.name === 'find_places'));
      assert.ok(!rpc.params.nativeTools.some((t: any) => t.name === 'search_web'));
      while (true) {
        const step = await activeScript.next();
        if ('text' in step) { respond(rpc.id, { text: JSON.stringify({ text: step.text, tool_calls: [] }) }); break; }
        const id = `step${activeScript.rounds}`;
        if (step.name === 'find_places') {
          const result = new Promise<any>(resolve => pending.set(id, resolve));
          ws.send(JSON.stringify({ id: rpc.id, type: 'tool_call', call: { id, name: step.name, arguments: step.args } }));
          const reply = await result;
          assert.ok(!reply.error && !reply.result.isError && !reply.result.stop, JSON.stringify(reply));
          activeScript.accept(step.name, reply.result.output);
        } else {
          toolCalls.push('web_search');
          ws.send(JSON.stringify({ id: rpc.id, type: 'search', search: { id, status: 'in_progress', query: step.args.query } }));
          const result = await client.searchWeb(step.args);
          activeScript.accept(step.name, JSON.stringify(result));
          ws.send(JSON.stringify({ id: rpc.id, type: 'search', search: { id, status: 'completed', query: step.args.query } }));
        }
      }
    } catch (error) { cliError = error; ws.send(JSON.stringify({ id: rpc.id, error: String(error) })); }
  });
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'hello', version: 1, token: createCliPairing(userId), device: 'Fixture',
    nativeMcp: true, nativeWebSearch: true, noGenerationDeadline: true, codexExecOnly: true, codexUltra: true }));
  await welcome; await refreshCli(userId); setCliRuntime(userId, 'bridge'); selectCli(userId, 'codex');
}

after(async () => {
  await settleAgentJobs();
  for (const [name, impl] of originals) toolMap.get(name)!.impl = impl;
  for (const ws of sockets) ws.terminate();
  await model.close();
  await new Promise<void>(resolve => bridgeServer.close(() => resolve()));
  db.close(); fs.rmSync(temp, { recursive: true, force: true });
});

for (const path of ['api', 'codex'] as const) test(`${path}: no-key local turn uses places then one enrichment step within three model rounds`, { timeout: 30000 }, async t => {
  const measurements: any[] = [];
  for (const mode of ['base-script', 'guided'] as const) {
    const userId = `${path}-${mode}`;
    db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(userId, `${userId}@example.test`, 'Fixture', Date.now());
    const bot = createBot(userId, { name: 'Quinn fixture', isPrimary: true });
    db.prepare("UPDATE bot_setups SET onboarding_status='active' WHERE bot_id=?").run(bot.id);
    toolCalls = []; cliGenerations = 0; cliError = undefined;
    const policy = mode === 'base-script' ? baselinePolicy : fs.readFileSync(new URL('../server/src/agent/prompt.ts', import.meta.url), 'utf8');
    activeScript = script(policy);
    if (path === 'codex') await connectCodex(userId);
    const seen = new Set<string>();
    model.use(async body => {
      assert.match(JSON.stringify(body.input), /one web-search enrichment step/);
      for (const item of body.input ?? []) if (item.type === 'function_call_output' && !seen.has(item.call_id)) {
        seen.add(item.call_id);
        const request = body.input.find((i: any) => i.type === 'function_call' && i.call_id === item.call_id);
        activeScript.accept(request.name, item.output);
      }
      const step = await activeScript.next();
      if ('name' in step) assert.ok(body.tools.some((t: any) => t.name === step.name), 'tool offered to API model');
      return { output: ['text' in step ? msg(step.text) : call(step.name, step.args)] };
    });
    enqueue(bot.id, { type: 'user', text: prompt });
    await settleAgentJobs();
    assert.equal(cliError, undefined);
    const rows = listRows(bot.id, { limit: 500 }).map(r => r.body as any);
    const answer = rows.filter(r => r.type === 'message' && r.role === 'assistant').at(-1)?.text;
    assert.ok(answer, JSON.stringify(rows.filter(r => r.type === 'notice')));
    assert.equal(answer.split('\n').length, 3);
    assert.doesNotMatch(answer, /Business Bay/);
    assert.match(answer, /Rating unverified/);
    assert.match(answer, /Hours unverified/);
    assert.equal(answer.match(/Open now unverified/g)?.length, 3);
    assert.equal(rows.filter(r => r.type === 'tool-call').length, mode === 'guided' ? 2 : 5);
    assert.equal(activeScript.rounds, mode === 'guided' ? 3 : 6);
    if (path === 'api') assert.equal(model.requests.length, activeScript.rounds);
    else { assert.equal(model.requests.length, 0); assert.equal(cliGenerations, 1, 'model decisions happen inside a single CLI generation'); }
    if (mode === 'guided') {
      assert.equal(toolCalls[0], 'find_places');
      assert.equal(toolCalls.length, 2);
      const search = rows.find(r => r.type === 'tool-call' && /search/.test(r.name));
      for (const p of nearby) assert.ok(search.args.query.includes(p.displayName.text));
      assert.ok(search.args.query.includes(fixture.near));
    }
    measurements.push({ mode, model_round_trips: activeScript.rounds, cli_generations: cliGenerations,
      tool_calls: [...toolCalls] });
    if (path === 'codex') disconnectCli(userId);
  }
  t.diagnostic(JSON.stringify({ path, simulated: true, measurements }));
});
