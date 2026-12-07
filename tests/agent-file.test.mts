import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { z } from 'zod';
import { stringify, parse as parseYaml } from 'yaml';
import type { AgentFile } from '../server/src/agent-file/schema.js';
import type { FlowModel, FlowNode } from '../server/src/flow/model-types.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-agent-file-'));
Object.assign(process.env, { DB_PATH: path.join(temp, 'test.db'), FILES_DIR: path.join(temp, 'files'), SESSION_SECRET: 'agent-file-test-only', COMPUTER_PROVIDER: 'local', SWARM_ROLE: 'standalone', COMPOSIO_API_KEY: '', SWARM_NO_SCHEDULER: '1' });
const { db } = await import('../server/src/db.js');
await import('../server/src/db-config.js');
const { initSubagents } = await import('../server/src/agent/subagents.js');
const { initRooms } = await import('../server/src/agent/rooms.js');
initSubagents(); initRooms();
const { exportAgent, importAgent, previewAgent } = await import('../server/src/agent-file/service.js');
const { agentFileSchema } = await import('../server/src/agent-file/schema.js');
const { encodeAgentZip, readZip, parseAgentUpload, validateAgentFile, writeZip, crc32, MAX_UPLOAD } = await import('../server/src/agent-file/archive.js');
const { saveMcpServer } = await import('../server/src/mcp/store.js');
const { getFlow, recordFlowConnections } = await import('../server/src/flow/cache.js');
const { createBot } = await import('../server/src/bots.js');
const { agentFileApi } = await import('../server/src/agent-file/routes.js');
const { Hono } = await import('hono');
const app = new Hono().route('/api', agentFileApi);
const owner = 'account-source-fixture', other = 'account-destination-fixture';
const time = Date.now();
for (const id of [owner, other]) {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(id, `${id}@example.com`, 'Tester', time);
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES(session_hash(?),?,?,?)').run(`${id}-session`, id, time, time + 3600000);
}
const bot = createBot(owner, { name: 'Researcher', description: 'Research public facts.', label: 'Research', instructions: 'Research facts.\nCite sources.\nReport uncertainty.', model: 'test-model', effort: 'high', avatarShape: 'blob', avatarColor: 'blue', mode: 'teammate', brief: {
  purpose: 'Research public facts.', responsibilities: ['Cite sources'], success_criteria: ['Every claim has evidence'], working_principles: ['State uncertainty'], out_of_scope: ['No purchases'], context_summary: 'Use public sources.', shared_resources: ['Public documentation'], handoff_notes: ['Ask Editor to review'], communication_style: 'Concise factual prose.', action_boundaries: 'Ask before publishing.', open_questions: [], workflows: [{ name: 'Research', trigger: 'A topic arrives', steps: ['Find evidence', 'Draft a summary'], output: 'A sourced brief' }],
} });
const teammate = createBot(owner, { name: 'Editor' });
const foreign = createBot(other, { name: 'Foreign' });
await import('../server/src/handoffs/db.js');
await import('../server/src/routines/checks.js');
const secretMarkers = ['hidden-provider-trigger-fixture', 'hidden-config-secret-fixture', 'hidden-connection-fixture', 'hidden-mcp-token-fixture', 'hidden-mcp-header-fixture', 'hidden-mcp-env-fixture', 'hidden-url-query-fixture', 'hidden-setup-source-fixture', 'hidden-revision-evidence-fixture', 'hidden-chat-cookie-fixture', 'hidden-session-fixture', 'hidden-companion-fixture', 'hidden-composio-session-fixture', 'hidden-auth-config-fixture', 'hidden-vault-fixture', 'hidden-phone-chat-fixture'];
db.prepare('UPDATE bot_setups SET source=? WHERE bot_id=?').run(JSON.stringify({ messages: [{ text: secretMarkers[7] }] }), bot.id);
for (const [id, name] of [['sk-a', 'Evidence'], ['sk-b', 'Review']]) {
  db.prepare('INSERT INTO skills(id,bot_id,name,description,body,revision,scope,project_id,created_at) VALUES(?,?,?,?,?,3,?,?,?)').run(id, bot.id, name, 'Reusable procedure.', `Use ${name.toLowerCase()} carefully.`, id === 'sk-a' ? 'project' : 'private', id === 'sk-a' ? 'project-private-fixture' : null, time);
  db.prepare('INSERT INTO knowledge_skill_revisions(skill_id,bot_id,revision,snapshot,action,actor,evidence,created_at) VALUES(?,?,3,?,?,?,?,?)').run(id, bot.id, JSON.stringify({ body: secretMarkers[8] }), 'update', owner, JSON.stringify([secretMarkers[8]]), time);
}
db.prepare("INSERT INTO knowledge_grants(user_id,bot_id,source_bot_id,kind,source_id,project_id) VALUES(?,?,?,'skills','sk-a','project-private-fixture')").run(owner, teammate.id, bot.id);
for (const [id, text, source] of [['mem-a', 'Prefer concise answers.', 'chat'], ['mem-b', 'Documentation changes frequently.', 'learned']]) db.prepare('INSERT INTO memories(id,bot_id,text,source,created_at) VALUES(?,?,?,?,?)').run(id, bot.id, text, source, time);
db.prepare("INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES('routine-schedule',?,'Morning report','Report public updates.','0 9 * * 1-5','Europe/London',1,?)").run(bot.id, time);
db.prepare("INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,trigger_id,trigger_config,created_at) VALUES('routine-event',?,'Repository event','Summarize changes.','event:GITHUB_PULL_REQUEST_EVENT','UTC',1,?,?,?)").run(bot.id, secretMarkers[0], JSON.stringify({ repository: 'public/docs', branch: 'main', secret: secretMarkers[1], connectionId: secretMarkers[2], headers: { Authorization: secretMarkers[4] }, nested: { token: secretMarkers[1] } }), time);
db.prepare("UPDATE routines SET checks=? WHERE id='routine-schedule'").run(JSON.stringify([{ source: 'app_new', connectionId: secretMarkers[2], toolSlug: 'GITHUB_LIST_COMMITS', arguments: { branch: 'main', auth_config: secretMarkers[13] } }, { source: 'routine_runs', routineId: 'routine-event' }]));
db.prepare("INSERT INTO handoff_links(id,user_id,from_bot_id,to_bot_id,mode,trigger,template,auto_approve_loops,created_at,updated_at) VALUES('link-fixture',?,?,?,'auto','any_run','Review the research.',1,?,?)").run(owner, bot.id, teammate.id, time, time);
recordFlowConnections(owner, [{ id: 'github', name: 'GitHub' }]);
const mcpServer = saveMcpServer(owner, { name: 'Research MCP', transport: 'http', url: `https://mcp.example.com/api?token=${secretMarkers[6]}`, bearerToken: secretMarkers[3], headers: { Authorization: secretMarkers[4] }, env: { PRIVATE_VALUE: secretMarkers[5] }, botIds: [bot.id] });
await import('../server/src/mcp/oauth.js');
const oauthMarker = 'hidden-mcp-oauth-fixture'; secretMarkers.push(oauthMarker);
db.prepare('INSERT INTO mcp_oauth(connection_id,user_id,revision,secret) VALUES(?,?,1,?)').run(mcpServer.id, owner, oauthMarker);
db.prepare('INSERT INTO mcp_oauth_attempts(state_hash,user_id,connection_id,revision,session_hash,secret,expires_at) VALUES(?,?,?,1,session_hash(?),?,?)').run('oauth-state-fixture', owner, mcpServer.id, `${owner}-session`, oauthMarker, time + 60000);
// Seed credential, identity and private history stores. None is an export source.
db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES(?,1,100,100,?,?,?)').run(bot.id, 'message', JSON.stringify({ type: 'message', role: 'user', text: secretMarkers[9] }), time);
db.prepare('INSERT INTO companion_tokens(token_hash,user_id,created_at) VALUES(?,?,?)').run(secretMarkers[11], owner, time);
db.prepare('INSERT INTO composio_sessions(user_id,session_id,key_fingerprint) VALUES(?,?,?)').run(owner, secretMarkers[12], secretMarkers[13]);
db.prepare('INSERT INTO server_settings(key,value,updated_by,updated_at) VALUES(?,?,?,?)').run('api-key-fixture', secretMarkers[10], owner, time);
db.prepare('INSERT INTO login_attempts(id,provisional_user_id,connected_account_id,created_at) VALUES(?,?,?,?)').run('login-fixture', owner, secretMarkers[2], time);
await import('../server/src/vault/store.js');
db.prepare("INSERT INTO vault_items(id,user_id,type,label,sealed,created_at,updated_at) VALUES('vault-fixture',?,'note',?,?,?,?)").run(owner, secretMarkers[14], secretMarkers[14], time, time);
await import('../server/src/messaging/store.js');
db.prepare("INSERT INTO messaging_links(user_id,channel,transport,status,phone,chat_ref,line_number,created_at,updated_at) VALUES(?,'sms','fixture','connected',?,?,?, ?,?)").run(owner, '+14155550123', secretMarkers[15], '+14155550456', time, time);
const { setCheckins } = await import('../server/src/proactive.js');
setCheckins(owner, { enabled: true, times: ['09:15'], timezone: 'Europe/London', quietHours: [{ start: '22:00', end: '07:00' }] });
const cookie = (id = owner) => ({ cookie: `swarm_session=${id}-session` });
const upload = (data: Uint8Array | string, account = owner, preview = false, extra: Record<string,string> = {}) => app.request(`/api/bots/import${preview ? '?preview=1' : ''}`, { method: 'POST', headers: { ...cookie(account), 'content-type': 'application/octet-stream', ...extra }, body: typeof data === 'string' ? data : new Uint8Array(data) });
const count = () => (db.prepare('SELECT count(*) n FROM bots').get() as any).n;
after(async () => { await new Promise(resolve => setTimeout(resolve, 600)); db.close(); fs.rmSync(temp, { recursive: true, force: true }); });

test('published schema is exactly the runtime contract', () => {
  const published = JSON.parse(fs.readFileSync(new URL('../docs/agent-file/agent-file.schema.json', import.meta.url), 'utf8'));
  const { $id, title, ...actual } = published;
  assert.deepEqual(actual, z.toJSONSchema(agentFileSchema, { target: 'draft-7' }));
});
test('export projects the rich agent and preserves getFlow JSON exactly', async () => {
  const response = await app.request(`/api/bots/${bot.id}/export`, { headers: cookie() });
  assert.equal(response.status, 200); assert.match(response.headers.get('content-type')!, /application\/zip/);
  assert.equal(response.headers.get('content-disposition'), 'attachment; filename="researcher.swarm-agent.zip"');
  const bytes = new Uint8Array(await response.arrayBuffer()), files = readZip(bytes), agent = parseAgentUpload(bytes);
  assert.equal(agent.skills[0].revision, 3); assert.equal(agent.skills.length, 2); assert.equal(agent.memories.length, 2);
  assert.deepEqual(agent.flow, getFlow(owner, bot.id));
  assert.deepEqual(agent.event_triggers[0].config, { repository: 'public/docs', branch: 'main' });
  assert.deepEqual(agent.knowledge[0].grant_to_bot_names, ['Editor']);
  assert.equal(agent.handoff_links[0].to_bot_name, 'Editor');
  assert.equal(agent.proactive.watches[0].sources[1].routine_name, 'Repository event');
  assert.equal(agent.mcp_servers_needed[0].host, 'mcp.example.com');
  assert.deepEqual(parseYaml(Buffer.from(files.get('agent.yaml')!).toString()), agent);
  for (const filename of ['README.md', 'prompt.md', 'routines.md', 'memory.md']) assert.ok(files.has(filename));
  const banned = [...secretMarkers, owner, other, `${owner}@example.com`, '+14155550123', '+14155550456', 'project-private-fixture'];
  // Scan archive bytes and every entry, including filenames and human-readable copies.
  for (const value of banned) { assert.equal(Buffer.from(bytes).includes(Buffer.from(value)), false, 'Archive contains a private fixture'); for (const content of files.values()) assert.equal(Buffer.from(content).includes(Buffer.from(value)), false, 'Entry contains a private fixture'); }
});
test('export denies anonymous and cross-account requests without revealing content', async () => {
  for (const headers of [{}, cookie(other)]) {
    const res = await app.request(`/api/bots/${bot.id}/export`, { headers });
    assert.equal(res.status, Object.keys(headers).length ? 404 : 401);
    assert.ok(!(await res.text()).includes('Research public facts'));
  }
  assert.throws(() => exportAgent(other, bot.id), /not found/);
});
test('preview is read-only and name collisions are scoped to the session', async () => {
  const before = count(), agent = exportAgent(owner, bot.id), res = await upload(JSON.stringify(agent), owner, true);
  assert.equal(res.status, 200); const summary = await res.json(); assert.equal(summary.name, 'Researcher (imported)'); assert.equal(summary.botId, undefined); assert.equal(count(), before);
  assert.equal(previewAgent(other, agent).name, 'Researcher');
});
test('cross-account round trip preserves portable content and creates only paused work', async () => {
  const first = exportAgent(owner, bot.id), originalCount = count();
  const response = await upload(encodeAgentZip(first), other); assert.equal(response.status, 201);
  const summary = await response.json(); assert.equal(count(), originalCount + 1);
  assert.equal((db.prepare('SELECT user_id FROM bots WHERE id=?').get(summary.botId) as any).user_id, other);
  assert.deepEqual(summary.created, { skills: 2, routines: 2, memories: 2, eventTriggers: 1 });
  assert.equal(summary.pausedRoutines.length, 2); assert.ok(summary.skipped.some((s: any) => s.section === 'handoffs'));
  for (const r of db.prepare('SELECT schedule,enabled,trigger_id,activation_target FROM routines WHERE bot_id=?').all(summary.botId) as any[]) { assert.equal(r.enabled, 0); assert.equal(r.trigger_id, null); assert.equal(r.activation_target, r.schedule.startsWith('event:') ? 0 : null); }
  assert.equal((db.prepare('SELECT count(*) n FROM handoff_links WHERE user_id=?').get(other) as any).n, 0);
  assert.equal((db.prepare('SELECT count(*) n FROM knowledge_grants WHERE user_id=?').get(other) as any).n, 0);
  assert.equal((db.prepare('SELECT count(*) n FROM agent_jobs WHERE bot_id=?').get(summary.botId) as any).n, 0);
  const second = exportAgent(other, summary.botId);
  // This fixture has live connections, messaging and handoffs that import intentionally
  // leaves pending. Compare their portable requirements here; the next round-trip
  // test compares the complete flow with matching pending integration context.
  const portable = (a: any) => { const b = structuredClone(a); delete b.exportedAt; delete b.flow; b.agent.name = ''; b.routines.forEach((r: any) => r.enabled = false); return b; };
  assert.deepEqual(portable(second), portable(first));
  assert.notEqual((second.flow as any).botId, (first.flow as any).botId);
  assert.equal((second.flow as any).botId, summary.botId);
  assert.deepEqual(second.flow, getFlow(other, summary.botId));
  const flowRoutines = (second.flow as any).lanes.find((l: any) => l.id === 'triggers').nodes.filter((n: any) => ['routine', 'event'].includes(n.kind));
  assert.equal(flowRoutines.length, 2);
  assert.ok(flowRoutines.every((n: any) => n.state === 'disabled'));
  assert.equal((await app.request(`/api/bots/${summary.botId}/export`, { headers: cookie(owner) })).status, 404);
});
/** Keep flow semantics; normalize only fresh identity, cache and paused-runtime fields. */
function normalizedRoundTrip(agent: AgentFile) {
  const result = structuredClone(agent), flow = result.flow as unknown as FlowModel;
  const identities = new Map([[flow.botId, 'portable-agent']]);
  const generatedResource = (node: FlowNode) => ['routine', 'event', 'skill'].includes(node.kind);
  for (const lane of flow.lanes) for (const node of lane.nodes) if (generatedResource(node)) {
    const resourceId = node.id.split(':').slice(2).join(':');
    assert.ok(resourceId, 'The generated resource reference must be present');
    identities.set(resourceId, encodeURIComponent(`${node.kind}:${node.label}:${node.detail ?? ''}`));
  }
  const references = (value: string) => [...identities].reduce((text, [id, stable]) => text.split(id).join(stable), value);
  const { botId, version, generatedAt, inputsHash, ...stableFlow } = flow;
  assert.ok(botId && Number.isInteger(version) && Number.isFinite(generatedAt) && inputsHash);
  for (const lane of stableFlow.lanes) {
    for (const node of lane.nodes) {
      node.id = references(node.id);
      node.target.hash = references(node.target.hash);
      if (node.target.focus) node.target.focus = references(node.target.focus);
      if (node.kind === 'routine' || node.kind === 'event') {
        assert.ok(['ok', 'disabled'].includes(node.state), 'Unexpected routine state must not be hidden');
        assert.ok(node.badge === undefined || node.badge === 'Paused');
        node.state = 'disabled'; node.badge = 'Paused';
      }
    }
    // These collections sort on generated IDs (and, for routines, enabled state).
    // Keep the positions and order of authored steps and all other nodes intact.
    const resources = lane.nodes.filter(generatedResource).sort((a, b) => a.id.localeCompare(b.id));
    let at = 0;
    lane.nodes = lane.nodes.map(node => generatedResource(node) ? resources[at++] : node);
  }
  const repeats = agent.routines.some(r => r.kind === 'schedule' && r.enabled);
  assert.deepEqual(stableFlow.loopBack, repeats ? { kind: 'repeats', label: 'Repeats' } : { kind: 'waits', label: 'Waits for the next trigger' });
  stableFlow.loopBack = { kind: 'waits', label: 'Waits for the next trigger' };
  result.flow = stableFlow as unknown as AgentFile['flow'];
  result.exportedAt = '';
  result.agent.name = '';
  result.routines.forEach(routine => { routine.enabled = false; });
  return result;
}

test('round trip compares the complete flow after normalizing metadata and paused status', () => {
  const source = 'roundtrip-flow-source', destination = 'roundtrip-flow-destination';
  for (const account of [source, destination]) db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(account, `${account}@example.com`, 'Tester', time);
  // Both accounts have the same pending integration context. This retains the rich
  // portable requirements without pretending import reconnects apps or creates links.
  const staged = importAgent(source, parseAgentUpload(encodeAgentZip(exportAgent(owner, bot.id))));
  db.prepare("UPDATE routines SET enabled=1 WHERE bot_id=? AND schedule NOT LIKE 'event:%'").run(staged.botId);
  const first = parseAgentUpload(encodeAgentZip(exportAgent(source, staged.botId)));
  const imported = importAgent(destination, first);
  const second = parseAgentUpload(encodeAgentZip(exportAgent(destination, imported.botId)));
  assert.deepEqual(first.flow, getFlow(source, staged.botId));
  assert.deepEqual(second.flow, getFlow(destination, imported.botId));
  assert.notEqual((first.flow as unknown as FlowModel).botId, (second.flow as unknown as FlowModel).botId);
  assert.ok(first.routines.some(routine => routine.kind === 'schedule' && routine.enabled));
  assert.ok(first.routines.filter(routine => routine.kind === 'event').every(routine => !routine.enabled));
  assert.ok(second.routines.every(routine => !routine.enabled));
  assert.deepEqual(normalizedRoundTrip(second), normalizedRoundTrip(first));
  assert.equal((second.flow as unknown as FlowModel).lanes.find(lane => lane.id === 'steps')!.nodes.filter(node => node.kind === 'skill').length, 2);

  // Guard the assertion itself: meaningful flow and portable-content regressions
  // must still fail instead of disappearing inside the normalization.
  for (const mutate of [
    (a: AgentFile) => { a.routines[0].prompt += ' Changed requirement.'; },
    (a: AgentFile) => { (a.flow as unknown as FlowModel).lanes[0].nodes[0].detail = 'A different schedule'; },
    (a: AgentFile) => { (a.flow as unknown as FlowModel).lanes.find(lane => lane.id === 'steps')!.nodes[0].label = 'A different action'; },
    (a: AgentFile) => { (a.flow as unknown as FlowModel).lanes.find(lane => lane.id === 'steps')!.nodes.pop(); },
    (a: AgentFile) => { (a.flow as unknown as FlowModel).lanes[0].nodes[0].target.hash += '/wrong-destination'; },
  ]) {
    const changed = structuredClone(second); mutate(changed);
    assert.notDeepEqual(normalizedRoundTrip(changed), normalizedRoundTrip(first));
  }
});

test('JSON, YAML and multipart imports work with distinct fresh identities', async () => {
  const a = exportAgent(owner, bot.id), ids = new Set<string>();
  for (const [content, type] of [[JSON.stringify(a), 'application/json'], [stringify(a), 'application/yaml']]) {
    const res = await app.request('/api/bots/import', { method: 'POST', headers: { ...cookie(), 'content-type': type }, body: content }); assert.equal(res.status, 201, await res.clone().text()); ids.add((await res.json()).botId);
  }
  const form = new FormData(); form.set('file', new File([encodeAgentZip(a)], 'agent.zip'));
  const response = await app.request('/api/bots/import', { method: 'POST', headers: cookie(), body: form }); assert.equal(response.status, 201, await response.clone().text()); ids.add((await response.json()).botId); assert.equal(ids.size, 3);
});
test('import and preview require sessions and reject cross-account ownership injection', async () => {
  const a = exportAgent(owner, bot.id), before = count();
  for (const preview of [false, true]) {
    const url = '/api/bots/import' + (preview ? '?preview=1' : '');
    assert.equal((await app.request(url, { method: 'POST', body: JSON.stringify(a) })).status, 401);
    assert.equal((await upload(JSON.stringify(a), other, preview, { 'x-swarm-import-account': owner })).status, 409);
    for (const field of ['user_id', 'botId', 'id']) assert.equal((await upload(JSON.stringify({ ...a, [field]: foreign.id }), owner, preview)).status, 400);
  }
  assert.equal(count(), before);
});
test('invalid documents, versions, schedules, timezones and unknown properties create nothing', async () => {
  const a = exportAgent(owner, bot.id), before = count();
  const bad = [null, [], {}, { ...a, version: 2 }, { ...a, agent: { ...a.agent, token: 'fixture' } }, { ...a, skills: [{ ...a.skills[0], revision: 0 }] }, { ...a, routines: [{ ...a.routines.find(r => r.kind === 'schedule'), schedule: 'not cron' }] }, { ...a, routines: [{ ...a.routines[0], timezone: 'not/a-zone' }] }];
  for (const value of bad) assert.equal((await upload(JSON.stringify(value))).status, 400);
  for (const text of ['broken: [', 'a: &a [*a]', 'a: !!js/function function() {}']) assert.equal((await upload(text)).status, 400);
  assert.equal(count(), before);
});
test('archive traversal, duplicate paths, missing document, CRC corruption and excess files are rejected', () => {
  const json = JSON.stringify(exportAgent(owner, bot.id));
  for (const unsafe of ['../agent.json', '/agent.json', 'skills/../../bad.md', 'skills\\bad.md', 'C:/bad']) assert.throws(() => readZip(writeZip({ 'agent.json': json, [unsafe]: 'bad' })));
  assert.throws(() => readZip(writeZip({ 'agent.json': json, 'AGENT.JSON': json })));
  assert.throws(() => parseAgentUpload(writeZip({ 'readme.md': 'missing' })));
  assert.throws(() => readZip(writeZip(Object.fromEntries(Array.from({ length: 129 }, (_, i) => [`file-${i}`, 'x'])))));
  const corrupt = writeZip({ 'agent.json': json }); corrupt[45] ^= 1; assert.throws(() => readZip(corrupt));
});
function deflatedZip(body: string, declared = Buffer.byteLength(body)) {
  const name = Buffer.from('agent.json'), bytes = Buffer.from(body), compressed = deflateRawSync(bytes), crc = crc32(bytes);
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50); local.writeUInt16LE(8, 8); local.writeUInt32LE(crc, 14); local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(declared, 22); local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50); central.writeUInt16LE(8, 10); central.writeUInt32LE(crc, 16); central.writeUInt32LE(compressed.length, 20); central.writeUInt32LE(declared, 24); central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(46 + name.length, 12); end.writeUInt32LE(30 + name.length + compressed.length, 16);
  return Buffer.concat([local, name, compressed, central, name, end]);
}
test('zip bombs, forged sizes, oversized uploads and deeply nested JSON are rejected', async () => {
  assert.throws(() => readZip(deflatedZip('a'.repeat(1000000))), /expansion/);
  assert.throws(() => readZip(deflatedZip('a'.repeat(1000000), 100)), /oversized/);
  assert.equal((await upload(new Uint8Array(MAX_UPLOAD + 1))).status, 413);
  let nested: any = {}; for (let i = 0; i < 40; i++) nested = { child: nested };
  assert.throws(() => validateAgentFile({ ...exportAgent(owner, bot.id), flow: nested }), /complex/);
  assert.deepEqual(parseAgentUpload(deflatedZip(JSON.stringify(exportAgent(owner, bot.id)))).agent.name, 'Researcher');
});
test('contradictory JSON and YAML and symlink entries are rejected', () => {
  const a = exportAgent(owner, bot.id);
  assert.throws(() => parseAgentUpload(writeZip({ 'agent.json': JSON.stringify(a), 'agent.yaml': stringify({ ...a, agent: { ...a.agent, name: 'Different' } }) })), /disagree/);
  const zip = writeZip({ 'agent.json': JSON.stringify(a) }), at = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])); zip.writeUInt32LE(0xa0000000, at + 38); assert.throws(() => readZip(zip));
});
test('private values in portable prose are redacted; unsafe flow text fails closed', () => {
  const privateBot = createBot(owner, { name: 'Privacy', instructions: 'Use safe procedures.' });
  db.prepare('INSERT INTO memories(id,bot_id,text,created_at) VALUES(?,?,?,?)').run('private-memory', privateBot.id, `Contact ${owner}@example.com or +14155550123. token=fixture-token-abc`, time);
  const zip = encodeAgentZip(exportAgent(owner, privateBot.id));
  for (const value of [`${owner}@example.com`, '+14155550123', 'fixture-token-abc']) assert.equal(zip.includes(Buffer.from(value)), false);
  db.prepare("INSERT INTO routines(id,bot_id,name,prompt,schedule,created_at) VALUES('private-routine',?,'private@example.com','Check sources.','0 9 * * *',?)").run(privateBot.id, time);
  assert.throws(() => exportAgent(owner, privateBot.id), /flow contains private/);
});
test('a persistence failure rolls back every newly imported row', () => {
  const a = exportAgent(owner, bot.id), before = count();
  db.exec("CREATE TEMP TRIGGER fail_agent_import BEFORE INSERT ON memories WHEN NEW.text='Prefer concise answers.' BEGIN SELECT RAISE(ABORT,'fixture rollback'); END");
  assert.throws(() => importAgent(other, a), /fixture rollback/); db.exec('DROP TRIGGER fail_agent_import');
  assert.equal(count(), before);
});

test('ZIP64 and encrypted archives are rejected, and reordered equivalent YAML is accepted', () => {
  const a = exportAgent(owner, bot.id), text = JSON.stringify(a);
  const zip64 = writeZip({ 'agent.json': text }), directory = zip64.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  zip64.writeUInt16LE(45, directory + 6); assert.throws(() => readZip(zip64), /ZIP64/);
  const encrypted = writeZip({ 'agent.json': text }); encrypted.writeUInt16LE(1, 6); encrypted.writeUInt16LE(1, directory + 8); assert.throws(() => readZip(encrypted));
  const reordered = Object.fromEntries(Object.entries(a).reverse());
  assert.deepEqual(parseAgentUpload(writeZip({ 'agent.json': text, 'agent.yaml': stringify(reordered) })), a);
});
test('hostnames, event consistency and unsupported filter fields are validated', () => {
  const a = exportAgent(owner, bot.id);
  for (const host of ['localhost', '127.0.0.1', '10.0.0.1', 'private.internal', 'public.com/path', 'public.com?token=value', 'user:pass@public.com']) {
    assert.throws(() => validateAgentFile({ ...a, mcp_servers_needed: [{ name: 'Imported', host, transport: 'http' }] }), /public hostnames/);
  }
  const event = a.routines.find(r => r.kind === 'event')!;
  assert.throws(() => validateAgentFile({ ...a, routines: [{ ...event, event_trigger: null }] }), /schedule/);
  assert.throws(() => validateAgentFile({ ...a, event_triggers: [{ ...a.event_triggers[0], config: { auth: 'fixture' } }] }), /does not match/);
});
test('opaque flow references are never installed or resolved in another account', () => {
  const a = exportAgent(owner, bot.id), result = importAgent(other, { ...a, flow: { botId: bot.id, user_id: owner, target: foreign.id, executable: 'never run' } });
  const output = exportAgent(other, result.botId);
  assert.equal((output.flow as any).botId, result.botId);
  assert.ok(!JSON.stringify(output).includes('never run'));
  assert.equal((db.prepare('SELECT count(*) n FROM agent_jobs WHERE bot_id=?').get(result.botId) as any).n, 0);
});
test('invalid multipart uploads and cross-site submissions do not write', async () => {
  const a = JSON.stringify(exportAgent(owner, bot.id)), before = count();
  for (const form of [new FormData(), (() => { const f = new FormData(); f.append('file', new File([a], 'a.json')); f.append('file', new File([a], 'b.json')); return f; })()]) {
    assert.equal((await app.request('/api/bots/import', { method: 'POST', headers: cookie(), body: form })).status, 400);
  }
  assert.equal((await upload(a, owner, false, { origin: 'https://untrusted.example' })).status, 403);
  assert.equal((await upload(a, owner, true, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal(count(), before);
});
test('revoking a session during a streamed upload prevents creation', async () => {
  const a = Buffer.from(JSON.stringify(exportAgent(owner, bot.id))), before = count(), temporarySession = 'revoked-import-fixture';
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES(session_hash(?),?,?,?)').run(temporarySession, owner, time, time + 3600000);
  let pull = 0;
  const stream = new ReadableStream({ pull(controller) {
    if (!pull++) controller.enqueue(a.subarray(0, 1));
    else { db.prepare('DELETE FROM auth_sessions WHERE token=session_hash(?)').run(temporarySession); controller.enqueue(a.subarray(1)); controller.close(); }
  } });
  const response = await app.request(new Request('http://localhost/api/bots/import', { method: 'POST', headers: { cookie: `swarm_session=${temporarySession}`, 'content-type': 'application/octet-stream' }, body: stream, duplex: 'half' } as RequestInit));
  assert.equal(response.status, 401); assert.equal(count(), before);
});
test('export refuses excess memory instead of silently truncating it', () => {
  const large = createBot(owner, { name: 'Many memories' });
  db.transaction(() => { const put = db.prepare('INSERT INTO memories(id,bot_id,text,created_at) VALUES(?,?,?,?)'); for (let n = 0; n < 1001; n++) put.run(`bulk-${n}`, large.id, `Fact ${n}`, time); })();
  assert.throws(() => exportAgent(owner, large.id), /memory limit/);
});

test('flow cache additions cannot smuggle secret fields into an export', () => {
  const current = getFlow(owner, bot.id);
  db.prepare('UPDATE bot_flow_cache SET model_json=? WHERE bot_id=?').run(JSON.stringify({ ...current, headers: { key: 'opaque-value-fixture' } }), bot.id);
  assert.throws(() => exportAgent(owner, bot.id), /flow contains private/);
  db.prepare('UPDATE bot_flow_cache SET model_json=? WHERE bot_id=?').run(JSON.stringify(current), bot.id);
});
