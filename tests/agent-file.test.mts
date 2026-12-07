import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { stringify, parse as parseYaml } from 'yaml';
import type { AgentFile } from '../server/src/agent-file/schema.js';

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
const { buildFlowDefinition } = await import('../server/src/agent-file/definition.js');
const { exportAgentReport } = await import('../server/src/agent-file/service.js');
const { privacyFilter } = await import('../server/src/agent-file/privacy.js');
const { requestBoundary } = await import('../server/src/security/request.js');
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
// The account has more apps connected than this Bot uses. Only the Bot's own usage may be exported.
recordFlowConnections(owner, [{ id: 'github', name: 'GitHub' }, { id: 'gmail', name: 'Gmail' }, { id: 'googlecalendar', name: 'Google Calendar' }]);
const mcpServer = saveMcpServer(owner, { name: 'Research MCP', transport: 'http', url: `https://mcp.example.com/api?token=${secretMarkers[6]}`, bearerToken: secretMarkers[3], headers: { Authorization: secretMarkers[4] }, env: { PRIVATE_VALUE: secretMarkers[5] }, botIds: [bot.id] });
await import('../server/src/mcp/oauth.js');
const oauthMarker = 'hidden-mcp-oauth-fixture'; secretMarkers.push(oauthMarker);
const accountMcp = saveMcpServer(owner, { name: 'Account wide MCP', transport: 'http', url: 'https://account-wide.example.com/mcp', botIds: null });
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
const typeOf = (data: Uint8Array | string) => typeof data === 'string' ? (data.trimStart().startsWith('{') || /^(null|\[)/.test(data.trim()) ? 'application/json' : 'application/x-yaml') : data[0] === 0x50 && data[1] === 0x4b ? 'application/zip' : 'application/json';
const upload = (data: Uint8Array | string, account = owner, preview = false, extra: Record<string,string> = {}) => app.request(`/api/bots/import${preview ? '?preview=1' : ''}`, { method: 'POST', headers: { ...cookie(account), 'content-type': typeOf(data), ...extra }, body: typeof data === 'string' ? data : new Uint8Array(data) });
const portable = (a: AgentFile) => { const b = structuredClone(a) as any; b.exportedAt = ''; b.agent.name = ''; b.routines.forEach((r: any) => { r.enabled = false; }); return b; };
const count = () => (db.prepare('SELECT count(*) n FROM bots').get() as any).n;
after(async () => { await new Promise(resolve => setTimeout(resolve, 600)); db.close(); fs.rmSync(temp, { recursive: true, force: true }); });

test('published schema is exactly the runtime contract', () => {
  const published = JSON.parse(fs.readFileSync(new URL('../docs/agent-file/agent-file.schema.json', import.meta.url), 'utf8'));
  const { $id, title, ...actual } = published;
  assert.deepEqual(actual, z.toJSONSchema(agentFileSchema, { target: 'draft-7' }));
});
test('export projects the rich agent with a definition-only flow and no ids', async () => {
  const response = await app.request(`/api/bots/${bot.id}/export`, { headers: cookie() });
  assert.equal(response.status, 200); assert.match(response.headers.get('content-type')!, /application\/zip/);
  assert.equal(response.headers.get('content-disposition'), 'attachment; filename="researcher.swarm-agent.zip"');
  const bytes = new Uint8Array(await response.arrayBuffer()), files = readZip(bytes), agent = parseAgentUpload(bytes);
  assert.equal(agent.skills[0].revision, 3); assert.equal(agent.skills.length, 2); assert.equal(agent.memories.length, 2);
  const { flow, exportedAt, ...rest } = agent;
  assert.deepEqual(flow, buildFlowDefinition(rest));
  assert.equal(flow.kind, 'definition');
  assert.deepEqual(flow.handoffs, [{ direction: 'to', bot_name: 'Editor', mode: 'auto', trigger: 'any_run' }]);
  assert.ok(flow.triggers.some(t => t.kind === 'schedule' && t.schedule === '0 9 * * 1-5'));
  assert.deepEqual(agent.event_triggers[0].config, { repository: 'public/docs', branch: 'main' });
  assert.deepEqual(agent.knowledge[0].grant_to_bot_names, ['Editor']);
  assert.equal(agent.handoff_links[0].to_bot_name, 'Editor');
  assert.equal(agent.proactive.watches[0].sources[1].routine_name, 'Repository event');
  // Only this Bot's MCP server and apps: never account-wide connections, servers or check-ins.
  assert.deepEqual(agent.mcp_servers_needed.map(m => m.name), ['Research MCP']);
  assert.deepEqual(agent.connectors_needed.map(c => c.toolkit), ['github']);
  assert.equal(agent.proactive.checkins, null); assert.deepEqual(agent.settings.quiet_hours, []);
  assert.deepEqual(parseYaml(Buffer.from(files.get('agent.yaml')!).toString()), agent);
  for (const filename of ['README.md', 'prompt.md', 'routines.md', 'memory.md']) assert.ok(files.has(filename));
  const banned = [...secretMarkers, owner, other, `${owner}@example.com`, '+14155550123', '+14155550456', 'project-private-fixture', 'gmail', 'googlecalendar', 'Google Calendar', 'Account wide MCP', 'account-wide.example.com', '09:15', '22:00',
    bot.id, teammate.id, foreign.id, 'routine-schedule', 'routine-event', 'sk-a', 'sk-b', 'mem-a', 'mem-b', 'link-fixture', mcpServer.id, accountMcp.id];
  // Scan archive bytes and every entry, including filenames and human-readable copies.
  for (const value of banned) { assert.equal(Buffer.from(bytes).includes(Buffer.from(value)), false, `Archive contains ${value}`); for (const content of files.values()) assert.equal(Buffer.from(content).includes(Buffer.from(value)), false, `Entry contains ${value}`); }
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
  for (const r of db.prepare('SELECT schedule,enabled,trigger_id,activation_target FROM routines WHERE bot_id=?').all(summary.botId) as any[]) { assert.equal(r.enabled, 0); assert.equal(r.trigger_id, null); assert.equal(r.activation_target, null); }
  assert.equal((db.prepare('SELECT count(*) n FROM handoff_links WHERE user_id=?').get(other) as any).n, 0);
  assert.equal((db.prepare('SELECT count(*) n FROM knowledge_grants WHERE user_id=?').get(other) as any).n, 0);
  assert.equal((db.prepare('SELECT count(*) n FROM agent_jobs WHERE bot_id=?').get(summary.botId) as any).n, 0);
  const second = exportAgent(other, summary.botId);
  // Exact equality: only the export time, the generated name and the paused state differ. No flow normalization.
  assert.deepEqual(portable(second), portable(first));
  assert.deepEqual(second.flow, first.flow);
  assert.equal((await app.request(`/api/bots/${summary.botId}/export`, { headers: cookie(owner) })).status, 404);
});
test('round trip through two more accounts reproduces agent.json exactly', () => {
  const source = 'roundtrip-flow-source', destination = 'roundtrip-flow-destination';
  for (const account of [source, destination]) db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(account, `${account}@example.com`, 'Tester', time);
  const staged = importAgent(source, parseAgentUpload(encodeAgentZip(exportAgent(owner, bot.id))));
  db.prepare("UPDATE routines SET enabled=1 WHERE bot_id=? AND schedule NOT LIKE 'event:%'").run(staged.botId);
  const first = parseAgentUpload(encodeAgentZip(exportAgent(source, staged.botId)));
  const imported = importAgent(destination, first);
  const second = parseAgentUpload(encodeAgentZip(exportAgent(destination, imported.botId)));
  assert.ok(first.routines.some(routine => routine.kind === 'schedule' && routine.enabled));
  assert.ok(second.routines.every(routine => !routine.enabled));
  assert.deepEqual(second.flow, first.flow);
  assert.deepEqual(portable(second), portable(first));
  for (const mutate of [(a: AgentFile) => { a.routines[0].prompt += ' Changed requirement.'; }, (a: AgentFile) => { a.flow.skills.pop(); }, (a: AgentFile) => { a.flow.handoffs[0].bot_name = 'Other'; }]) {
    const changed = structuredClone(second); mutate(changed);
    assert.notDeepEqual(portable(changed), portable(first));
  }
});

test('JSON, YAML and multipart imports work with distinct fresh identities', async () => {
  const a = exportAgent(owner, bot.id), ids = new Set<string>();
  for (const [content, type] of [[JSON.stringify(a), 'application/json'], [stringify(a), 'application/x-yaml']]) {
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
test('private values in portable prose are redacted, never refused', () => {
  const privateBot = createBot(owner, { name: 'Privacy', instructions: 'Use safe procedures.' });
  db.prepare('INSERT INTO memories(id,bot_id,text,created_at) VALUES(?,?,?,?)').run('private-memory', privateBot.id, `Contact ${owner}@example.com or +14155550123. token=fixture-token-abc`, time);
  db.prepare("INSERT INTO routines(id,bot_id,name,prompt,schedule,created_at) VALUES('private-routine',?,'private@example.com','Check sources.','0 9 * * *',?)").run(privateBot.id, time);
  db.prepare("INSERT INTO routines(id,bot_id,name,prompt,schedule,created_at) VALUES('order-routine',?,'Order 12345678901 tracker','Track order 12345678901 and 98765432109876.','0 8 * * *',?)").run(privateBot.id, time);
  const { agent, redactions } = exportAgentReport(owner, privateBot.id), zip = encodeAgentZip(agent);
  for (const value of [`${owner}@example.com`, '+14155550123', 'fixture-token-abc', 'private@example.com']) assert.equal(zip.includes(Buffer.from(value)), false);
  // Harmless long numbers are content, not phone numbers.
  const order = agent.routines.find(r => r.name === 'Order 12345678901 tracker')!;
  assert.equal(order.prompt, 'Track order 12345678901 and 98765432109876.');
  assert.ok(redactions.some(r => r.field.startsWith('memories[') && r.count >= 3));
  assert.ok(redactions.some(r => /^routines\[\d+\]\.name$/.test(r.field)));
});
const SECRET_VECTORS = {
  slack: 'Post to https://hooks.slack.com/services/T0/B0/abcdSECRETxyz when done.',
  discord: 'Alert https://discord.com/api/webhooks/123456/discordSECRETpath now.',
  zapier: 'Send https://hooks.zapier.com/hooks/catch/123/zapSECRETpath please.',
  outlook: 'Use https://contoso.webhook.office.com/webhookb2/outlookSECRETpath for alerts.',
  pathSecret: 'Fetch https://api.example.org/v1/feeds/a8F3kq9Zx2Lm4Pw7Rt1Yb6Qe/latest daily.',
  query: 'Open https://docs.example.org/page?access=querySECRETvalue#frag to read.',
  telegram: 'Bot token 123456789:AAHtelegramSECRETabcdefghijklmnop0123 for replies.',
  awsKey: 'Key AKIAIOSFODNN7EXAMPLE is used.',
  awsSecret: 'aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  apiKeyHeader: 'Send header X-Api-Key: headerSECRETvalue99 with requests.',
  composio: 'Use ak_composioSECRET123456 for the gateway.',
  passwordIs: 'The password is hunter2 for staging.',
  pw: 'pw: hunter2',
  shortKey: 'key is shortvalue',
  shortSecret: 'secret: ordinaryword',
  shortToken: 'token = tinytoken',
  bearer: 'Authorization: Bearer bearerSECRETtoken12345',
  jwt: 'Session eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJqd3RTRUNSRVQifQ.jwtSECRETsignature1',
  pem: '-----BEGIN PRIVATE KEY-----\npemSECRETbody\n-----END PRIVATE KEY-----',
  entropy: 'Reference Zk3mQ9vXr2Lp8sTt6YwN4bHc1JdF0gAeENTROPY here.',
};
const SECRET_VALUES = ['abcdSECRETxyz', 'discordSECRETpath', 'zapSECRETpath', 'outlookSECRETpath', 'a8F3kq9Zx2Lm4Pw7Rt1Yb6Qe', 'querySECRETvalue', 'AAHtelegramSECRET', 'AKIAIOSFODNN7EXAMPLE', 'wJalrXUtnFEMI', 'headerSECRETvalue99', 'ak_composioSECRET', 'hunter2', 'shortvalue', 'ordinaryword', 'tinytoken', 'bearerSECRETtoken', 'eyJhbGciOiJIUzI1NiJ9', 'jwtSECRETsignature', 'pemSECRETbody', 'Zk3mQ9vXr2Lp8sTt6YwN4bHc1JdF0gAeENTROPY'];
test('every secret vector in every exported field is redacted, listed for review and absent from every zip entry', async () => {
  const vectors = Object.values(SECRET_VECTORS), all = vectors.join('\n');
  const leaky = createBot(owner, { name: 'Leaky', description: 'Webhook https://hooks.slack.com/services/T0/B0/abcdSECRETxyz', instructions: all, brief: {
    purpose: SECRET_VECTORS.passwordIs, responsibilities: [SECRET_VECTORS.pw], success_criteria: [SECRET_VECTORS.telegram], working_principles: [], out_of_scope: [], context_summary: all, shared_resources: [SECRET_VECTORS.slack], handoff_notes: [], communication_style: SECRET_VECTORS.bearer, action_boundaries: SECRET_VECTORS.awsSecret, open_questions: [], workflows: [] } });
  vectors.forEach((text, i) => {
    db.prepare('INSERT INTO skills(id,bot_id,name,description,body,revision,created_at) VALUES(?,?,?,?,?,1,?)').run(`leak-skill-${i}`, leaky.id, `Skill ${i}`, text.slice(0, 300), text, time);
    db.prepare('INSERT INTO memories(id,bot_id,text,created_at) VALUES(?,?,?,?)').run(`leak-memory-${i}`, leaky.id, text.slice(0, 1000), time + i);
    db.prepare("INSERT INTO routines(id,bot_id,name,prompt,schedule,created_at) VALUES(?,?,?,?,'0 9 * * *',?)").run(`leak-routine-${i}`, leaky.id, `Routine ${i}`, text, time + i);
  });
  const review = await app.request(`/api/bots/${leaky.id}/export/review`, { headers: cookie() });
  assert.equal(review.status, 200);
  const reviewText = await review.text(), body = JSON.parse(reviewText);
  assert.ok(body.redacted >= vectors.length * 4, `only ${body.redacted} redactions`);
  for (const label of ['Agent instructions', 'Agent description', 'Setup purpose', 'Memory 1']) assert.ok(body.redactions.some((r: any) => r.label === label), label);
  assert.ok(body.redactions.some((r: any) => /^Skill "Skill \d+" body$/.test(r.label)));
  assert.ok(body.redactions.some((r: any) => /^Routine "Routine \d+" prompt$/.test(r.label)));
  const response = await app.request(`/api/bots/${leaky.id}/export`, { headers: cookie() });
  assert.equal(response.status, 200); assert.equal(response.headers.get('x-swarm-redactions'), String(body.redacted));
  const bytes = Buffer.from(await response.arrayBuffer()), files = readZip(bytes);
  for (const value of SECRET_VALUES) {
    assert.equal(reviewText.includes(value), false, `review contains ${value}`);
    assert.equal(bytes.includes(Buffer.from(value)), false, `archive contains ${value}`);
    for (const [name, content] of files) assert.equal(Buffer.from(content).includes(Buffer.from(value)), false, `${name} contains ${value}`);
  }
  const agent = parseAgentUpload(bytes);
  assert.ok(agent.agent.instructions.includes('https://hooks.slack.com/[redacted]'));
  assert.ok(agent.agent.instructions.includes('https://docs.example.org/page '));
});
test('redaction is idempotent and keeps ordinary prose', () => {
  const filter = privacyFilter([]);
  for (const text of Object.values(SECRET_VECTORS)) { const once = filter.clean(text); assert.equal(filter.clean(once), once); }
  for (const text of ['Order 12345678901 tracker', 'Read https://docs.python.org/3/library/os.html daily.', 'Gmail is off limits.'])
    assert.equal(filter.clean(text), text);
});
test('a persistence failure rolls back rows, setup files and roster effects', async () => {
  const { hub } = await import('../server/src/lib/hub.js');
  const directory = path.join(temp, 'bot-setups'), filesBefore = fs.readdirSync(directory).sort();
  const events: unknown[] = [], unsubscribe = hub.subscribe(other, event => events.push(event));
  const a = exportAgent(owner, bot.id), before = count();
  db.exec("CREATE TEMP TRIGGER fail_agent_import BEFORE INSERT ON memories WHEN NEW.text='Prefer concise answers.' BEGIN SELECT RAISE(ABORT,'fixture rollback'); END");
  assert.throws(() => importAgent(other, a), /fixture rollback/); db.exec('DROP TRIGGER fail_agent_import');
  assert.equal(count(), before);
  unsubscribe(); assert.deepEqual(events, []); assert.deepEqual(fs.readdirSync(directory).sort(), filesBefore);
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
test('imported flow sections are validated, ignored and rebuilt, never installed', async () => {
  const a = exportAgent(owner, bot.id);
  assert.equal((await upload(JSON.stringify({ ...a, flow: { botId: bot.id, user_id: owner, target: foreign.id, executable: 'never run' } }), other)).status, 400);
  const tampered = structuredClone(a); tampered.flow.skills = ['Injected skill']; tampered.flow.handoffs = [];
  const result = importAgent(other, tampered), output = exportAgent(other, result.botId);
  assert.deepEqual(output.flow, a.flow);
  assert.ok(!JSON.stringify(output).includes('Injected skill'));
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
  const response = await app.request(new Request('http://localhost/api/bots/import', { method: 'POST', headers: { cookie: `swarm_session=${temporarySession}`, 'content-type': 'application/json' }, body: stream, duplex: 'half' } as RequestInit));
  assert.equal(response.status, 401); assert.equal(count(), before);
});
test('export refuses excess memory instead of silently truncating it', () => {
  const large = createBot(owner, { name: 'Many memories' });
  db.transaction(() => { const put = db.prepare('INSERT INTO memories(id,bot_id,text,created_at) VALUES(?,?,?,?)'); for (let n = 0; n < 1001; n++) put.run(`bulk-${n}`, large.id, `Fact ${n}`, time); })();
  assert.throws(() => exportAgent(owner, large.id), /memory limit/);
});

test('export never reads the runtime flow cache, so runtime output cannot enter or bloat the file', () => {
  const before = exportAgent(owner, bot.id), current = getFlow(owner, bot.id);
  const runtime = { ...current, headers: { key: 'opaque-value-fixture' }, artifacts: Array.from({ length: 3000 }, (_, i) => ({ id: `artifact-${i}`, name: `artifact-output-fixture-${i}.png`, output: 'Runtime output is not configuration. '.repeat(15) })) };
  assert.ok(Buffer.byteLength(JSON.stringify(runtime)) > 1024 * 1024);
  db.prepare('UPDATE bot_flow_cache SET model_json=? WHERE bot_id=?').run(JSON.stringify(runtime), bot.id);
  const after = exportAgent(owner, bot.id), zip = encodeAgentZip(after);
  assert.deepEqual({ ...after, exportedAt: '' }, { ...before, exportedAt: '' });
  for (const value of ['opaque-value-fixture', 'artifact-output-fixture', 'artifact-1']) assert.equal(zip.includes(Buffer.from(value)), false);
  assert.ok(zip.length < 64 * 1024);
  db.prepare('UPDATE bot_flow_cache SET model_json=? WHERE bot_id=?').run(JSON.stringify(current), bot.id);
});

test('connectors and MCP servers come only from the Bot usage, never prose app names or account connections', () => {
  const quiet = createBot(owner, { name: 'Prose only', instructions: 'Gmail is off limits. Never use GMAIL_SEND_EMAIL. Google Calendar and Slack are mentioned for context only. Keep MAX_RESULTS small.' });
  let agent = exportAgent(owner, quiet.id);
  assert.deepEqual(agent.connectors_needed, []); assert.deepEqual(agent.mcp_servers_needed, []); assert.deepEqual(agent.flow.connectors, []);
  // Explicit action slugs in its own routines and skills, tool-call history and called MCP tools count.
  db.prepare("INSERT INTO routines(id,bot_id,name,prompt,schedule,created_at) VALUES('usage-routine',?,'Notes','Use NOTION_CREATE_PAGE for the summary.','0 9 * * *',?)").run(quiet.id, time);
  db.prepare("INSERT INTO skills(id,bot_id,name,description,body,revision,created_at) VALUES('usage-skill',?,'Issues','Track issues.','Call LINEAR_LIST_ISSUES first.',1,?)").run(quiet.id, time);
  const call = (seq: number, body: object) => db.prepare("INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES(?,1,?,?,'tool-call',?,?)").run(quiet.id, seq, seq, JSON.stringify({ type: 'tool-call', ...body }), time);
  call(1, { name: 'SWARM_APPS_EXECUTE', args: { tool_slug: 'SLACK_SEND_MESSAGE', text: 'private argument' } });
  call(2, { name: 'SWARM_APPS_SEARCH', args: { toolkit: 'gmail' } });
  call(3, { name: `mcp_${createHash('sha256').update(accountMcp.id).digest('hex').slice(0, 12)}_1_lookup_abcdef01`, args: {} });
  call(4, { name: 'tool_call', args: { tool_name: 'SWARM_APPS_EXECUTE', arguments: { tool_slug: 'TRELLO_LIST_BOARDS' } } });
  call(5, { name: 'COMPOSIO_MULTI_EXECUTE_TOOL', args: { tools: [{ tool_slug: 'ASANA_LIST_TASKS' }, { slug: 'GITHUB_LIST_ISSUES' }] } });
  call(6, { name: 'tool_describe', args: { tool_name: 'GMAIL_SEND_EMAIL' } });
  db.prepare('INSERT INTO llm_items(bot_id,generation,idx,item) VALUES(?,1,1,?)').run(quiet.id, JSON.stringify({ type: 'function_call', name: 'SWARM_APPS_EXECUTE', arguments: JSON.stringify({ tool_slug: 'AIRTABLE_LIST_RECORDS' }) }));
  agent = exportAgent(owner, quiet.id);
  assert.deepEqual(agent.connectors_needed.map(c => c.toolkit), ['airtable', 'asana', 'github', 'linear', 'notion', 'slack', 'trello']);
  assert.deepEqual(agent.mcp_servers_needed.map(m => m.name), ['Account wide MCP']);
  assert.ok(!JSON.stringify(agent).includes('private argument'));
  assert.equal(previewAgent(other, agent).connectorsToConnect.length, 7);
});
test('import uses createBot validation, writes setup and leaves event routines with no activation target', async () => {
  const a = exportAgent(owner, bot.id);
  const file = { ...a, agent: { ...a.agent, name: '  Spaced   import\tname ', avatar: { shape: 'not-a-shape', color: 'not-a-color' } } };
  const res = await upload(JSON.stringify(file), other); assert.equal(res.status, 201);
  const summary = await res.json(), row = db.prepare('SELECT name,avatar_shape,avatar_color FROM bots WHERE id=?').get(summary.botId) as any;
  const { setupDirectory, setupFiles } = await import('../server/src/bot-setup.js');
  assert.equal(fs.readFileSync(path.join(setupDirectory(summary.botId), 'AGENTS.md'), 'utf8'), setupFiles(summary.botId)['AGENTS.md']);
  assert.equal(row.name, 'Spaced import name'); assert.equal(summary.name, 'Spaced import name');
  assert.notEqual(row.avatar_shape, 'not-a-shape'); assert.notEqual(row.avatar_color, 'not-a-color');
  assert.equal((db.prepare('SELECT onboarding_status FROM bot_setups WHERE bot_id=?').get(summary.botId) as any).onboarding_status, 'active');
  const events = db.prepare("SELECT enabled,activation_target,activation_error,trigger_id FROM routines WHERE bot_id=? AND schedule LIKE 'event:%'").all(summary.botId) as any[];
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { enabled: 0, activation_target: null, activation_error: null, trigger_id: null });
  assert.deepEqual(summary.eventRoutinesToReconnect.map((r: any) => [r.routine, r.toolkit, r.trigger_slug]), [['Repository event', 'github', 'GITHUB_PULL_REQUEST_EVENT']]);
  assert.match(summary.eventRoutinesToReconnect[0].note, /recreate this event trigger/);
  // A second import with the same cleaned name collides.
  assert.equal((await (await upload(JSON.stringify(file), other, true)).json()).name, 'Spaced import name (imported)');
});
test('export review requires a session and the Bot owner', async () => {
  assert.equal((await app.request(`/api/bots/${bot.id}/export/review`)).status, 401);
  const res = await app.request(`/api/bots/${bot.id}/export/review`, { headers: cookie(other) });
  assert.equal(res.status, 404); assert.ok(!(await res.text()).includes('Researcher'));
  assert.equal((await app.request(`/api/bots/${foreign.id}/export/review`, { headers: cookie() })).status, 404);
});
test('the request boundary accepts ZIP and YAML only for POST /api/bots/import', async () => {
  const probe = new Hono().use('*', requestBoundary).all('*', c => c.text('ok'));
  const send = (method: string, path: string, type: string, extra: Record<string, string> = {}) => probe.request(path, { method, headers: { 'content-type': type, ...extra }, body: 'x' });
  for (const type of ['application/zip', 'application/x-yaml', 'text/yaml', 'application/json', 'multipart/form-data; boundary=x']) assert.equal((await send('POST', '/api/bots/import', type)).status, 200, type);
  for (const type of ['application/octet-stream', 'application/yaml', 'text/plain', 'text/x-yaml', 'application/x-zip-compressed']) assert.equal((await send('POST', '/api/bots/import', type)).status, 415, type);
  for (const [method, path] of [['POST', '/api/bots'], ['POST', '/api/bots/import/x'], ['PUT', '/api/bots/import'], ['PATCH', '/api/bots/abc'], ['POST', '/api/vault']])
    for (const type of ['application/zip', 'application/x-yaml', 'application/yaml', 'text/yaml']) assert.equal((await send(method, path, type)).status, 415, `${method} ${path} ${type}`);
  assert.equal((await send('POST', '/api/bots/import', 'application/zip', { origin: 'https://untrusted.example' })).status, 403);
  assert.equal((await send('POST', '/api/bots/import', 'application/zip', { 'sec-fetch-site': 'cross-site' })).status, 403);
});

test('MCP usage through tool_call includes only the used server, even from a past revision', () => {
  const caller = createBot(owner, { name: 'MCP caller' });
  const name = `mcp_${createHash('sha256').update(accountMcp.id).digest('hex').slice(0, 12)}_0_lookup_abcdef01`;
  db.prepare("INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES(?,1,1,1,'tool-call',?,?)").run(caller.id, JSON.stringify({ name: 'tool_call', args: { tool_name: name, arguments: { private: 'do-not-export-args' } } }), time);
  assert.deepEqual(exportAgent(owner, caller.id).mcp_servers_needed.map(s => s.name), ['Account wide MCP']);
  assert.equal(encodeAgentZip(exportAgent(owner, caller.id)).includes(Buffer.from('do-not-export-args')), false);
});
test('numeric content downloads successfully and redaction review reports URL removals', async () => {
  const numeric = createBot(owner, { name: 'Order 12345678901 tracker', instructions: 'Read https://docs.example.org/page?code=private-query-fragment' });
  const review = await (await app.request(`/api/bots/${numeric.id}/export/review`, { headers: cookie() })).json();
  assert.ok(review.redactions.some((r: any) => r.field === 'agent.instructions' && r.count > 0));
  const response = await app.request(`/api/bots/${numeric.id}/export`, { headers: cookie() });
  assert.equal(response.status, 200);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(bytes.includes(Buffer.from('private-query-fragment')), false);
  assert.equal(parseAgentUpload(bytes).agent.name, 'Order 12345678901 tracker');
});
test('paused imports reserve no active routine quota and activation retains normal limits', async () => {
  const { routineLimits, checkRoutineCreate } = await import('../server/src/routine-limits.js');
  const limits = { ...routineLimits };
  try {
    routineLimits.maxPerBot = 1; routineLimits.maxPerUser = 0;
    const imported = importAgent(other, exportAgent(owner, bot.id));
    assert.equal(checkRoutineCreate(imported.botId, '0 9 * * *'), null);
    db.prepare("UPDATE routines SET enabled=1 WHERE bot_id=? AND schedule NOT LIKE 'event:%'").run(imported.botId);
    assert.match(checkRoutineCreate(imported.botId, '0 9 * * *')!, /active routines/);
  } finally { Object.assign(routineLimits, limits); }
});

test('redacted content round-trips exactly, including definition ordering', () => {
  const source = createBot(owner, { name: 'Redacted order', instructions: 'password is shortvalue' });
  for (const [i, name] of ['zeta@example.com', 'Alpha', 'key is shortvalue'].entries()) {
    db.prepare("INSERT INTO routines(id,bot_id,name,prompt,schedule,enabled,created_at) VALUES(?,?,?,?,'0 9 * * *',0,?)").run(`redacted-order-${i}`, source.id, name, 'pw: shortvalue', time);
  }
  const first = exportAgent(owner, source.id), result = importAgent(other, first), second = exportAgent(other, result.botId);
  assert.deepEqual({ ...second, exportedAt: '' }, { ...first, exportedAt: '' });
});

test('Trading Agent Builder example validates and imports with an exact exported definition', () => {
  const example = validateAgentFile(JSON.parse(fs.readFileSync(new URL('../docs/agent-file/examples/trading-agent-builder.swarm-agent.json', import.meta.url), 'utf8')));
  assert.equal(example.agent.name, 'Trading Agent Builder');
  assert.deepEqual(example.skills.map(skill => skill.name), ['Backtest a strategy']);
  assert.equal(example.memories.length, 2);
  assert.deepEqual(example.connectors_needed.map(connector => connector.toolkit), ['github']);
  const scheduled = example.routines.filter(routine => routine.kind === 'schedule');
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].name, 'Weekly performance update');
  assert.equal(scheduled[0].schedule, '0 9 * * 1');
  assert.equal(scheduled[0].timezone, 'Asia/Dubai');
  const events = example.routines.filter(routine => routine.kind === 'event');
  assert.equal(events.length, 1);
  assert.deepEqual(example.event_triggers, [events[0].event_trigger]);
  assert.equal(events[0].event_trigger?.toolkit, 'github');
  assert.equal(events[0].event_trigger?.trigger_slug, 'GITHUB_COMMIT_EVENT');
  assert.equal(events[0].event_trigger?.config.repository, 'example-org/strategies');
  assert.ok(example.routines.every(routine => !routine.enabled));

  const imported = importAgent(other, example);
  assert.deepEqual(db.prepare('SELECT name,user_id FROM bots WHERE id=?').get(imported.botId), { name: example.agent.name, user_id: other });
  assert.deepEqual(imported.created, { skills: 1, routines: 2, memories: 2, eventTriggers: 1 });
  const exported = parseAgentUpload(encodeAgentZip(exportAgent(other, imported.botId)));
  assert.deepEqual(exported.flow, example.flow);
  // Every definition field is exact. Only the time of this new export changes.
  assert.deepEqual({ ...exported, exportedAt: example.exportedAt }, example);
});

for (const text of ['Set MAX_RETRY_COUNT to 3', 'Use HTTP_GET_JSON for prices', 'MAX_POSITION_SIZE', 'MONDAY_9AM', 'Every MONDAY_9AM run']) {
  test(`prose constant is not a connector: ${text}`, () => {
    const subject = createBot(owner, { name: 'Constant reference', instructions: text });
    const agent = exportAgent(owner, subject.id);
    assert.deepEqual(agent.connectors_needed, []);
    assert.deepEqual(agent.flow.connectors, []);
  });
}
test('explicit action references recognize catalog, curated, recorded and connected toolkits with longest prefixes', async () => {
  const { rememberToolkits } = await import('../server/src/tool-activity.js');
  const { explicitToolkits, toolkitOfSlug } = await import('../server/src/agent-file/usage.js');
  rememberToolkits([{ slug: 'microsoft_teams', name: 'Microsoft Teams' }]);
  assert.deepEqual(explicitToolkits('Use MICROSOFT_TEAMS_SEND_MESSAGE, GITHUB_GET_COMMIT and HACKERNEWS_GET_ITEM.'), ['microsoft_teams', 'github', 'hackernews']);
  assert.equal(toolkitOfSlug('MICROSOFT_TEAMS_SEND_MESSAGE'), 'microsoft_teams');
  assert.deepEqual(explicitToolkits('GITHUB. MONDAY_9AM. GITHUB_9AM. HTTP_GET_JSON.'), []);
  const prior = (db.prepare('SELECT snapshot FROM flow_connection_snapshots WHERE user_id=?').get(owner) as any).snapshot;
  try {
    recordFlowConnections(owner, [{ id: 'private_reports', name: 'Private Reports' }, { id: 'unused_app', name: 'Unused App' }]);
    const subject = createBot(owner, { name: 'Explicit app references', instructions: 'Use PRIVATE_REPORTS_GET_DATA and QUANTDATA_GET_PRICES. Other connected apps are irrelevant.' });
    db.prepare("INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES(?,1,1,1,'tool-call',?,?)").run(subject.id, JSON.stringify({ name: 'SWARM_APPS_EXECUTE', args: { tool_slug: 'QUANTDATA_LIST_MARKETS' } }), time);
    assert.deepEqual(exportAgent(owner, subject.id).connectors_needed.map(c => c.toolkit), ['private_reports', 'quantdata']);
    const unrelated = createBot(other, { name: 'Other account reference', instructions: 'Use PRIVATE_REPORTS_GET_DATA.' });
    assert.deepEqual(exportAgent(other, unrelated.id).connectors_needed, []);
  } finally { db.prepare('UPDATE flow_connection_snapshots SET snapshot=? WHERE user_id=?').run(prior, owner); }
});
for (const source of ['rows', 'llm_items'] as const) {
  test(`only the newest 500 ${source} calls influence dependency detection`, async () => {
    const subject = createBot(owner, { name: 'Bounded history' });
    db.transaction(() => {
      for (let i = 1; i <= 501; i++) {
        const name = i === 1 ? 'GMAIL_LIST_MESSAGES' : i === 2 ? 'GITHUB_LIST_COMMITS' : 'SLACK_LIST_CHANNELS';
        if (source === 'rows') db.prepare("INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES(?,1,?,?,'tool-call',?,?)")
          .run(subject.id, i, i, JSON.stringify({ name, args: {} }), time + i);
        else db.prepare('INSERT INTO llm_items(bot_id,generation,idx,item) VALUES(?,1,?,?)')
          .run(subject.id, i, JSON.stringify({ type: 'function_call', name, arguments: '{}' }));
      }
    })();
    const { calledNames } = await import('../server/src/agent-file/usage.js');
    assert.deepEqual([...calledNames(subject.id)].sort(), ['GITHUB_LIST_COMMITS', 'SLACK_LIST_CHANNELS']);
    assert.deepEqual(exportAgent(owner, subject.id).connectors_needed.map(c => c.toolkit), ['github', 'slack']);
    const position = source === 'rows' ? 'seq' : 'idx';
    const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT * FROM ${source} WHERE bot_id=? ORDER BY generation DESC,${position} DESC LIMIT 500`).all(subject.id) as { detail: string }[];
    assert.ok(plan.some(row => /USING.*INDEX/.test(row.detail)));
    assert.ok(plan.every(row => !/TEMP B-TREE/.test(row.detail)));
  });
}
test('review download reuses the reviewed archive while direct exports reflect later changes', async () => {
  const subject = createBot(owner, { name: 'Reviewed export', instructions: 'Original instructions.' });
  const review = await (await app.request(`/api/bots/${subject.id}/export/review`, { headers: cookie() })).json();
  db.prepare('UPDATE bots SET instructions=? WHERE id=?').run('Updated instructions.', subject.id);
  const cached = await app.request(`/api/bots/${subject.id}/export?review=${review.reviewId}`, { headers: cookie() });
  assert.equal(cached.status, 200);
  assert.equal(parseAgentUpload(new Uint8Array(await cached.arrayBuffer())).agent.instructions, 'Original instructions.');
  const fresh = await app.request(`/api/bots/${subject.id}/export`, { headers: cookie() });
  assert.equal(parseAgentUpload(new Uint8Array(await fresh.arrayBuffer())).agent.instructions, 'Updated instructions.');
  assert.equal((await app.request(`/api/bots/${subject.id}/export?review=${review.reviewId}`)).status, 401);
  assert.equal((await app.request(`/api/bots/${subject.id}/export?review=${review.reviewId}`, { headers: cookie(other) })).status, 404);
  assert.equal((await app.request(`/api/bots/${foreign.id}/export?review=${review.reviewId}`, { headers: cookie(other) })).status, 409);
  assert.equal((await app.request(`/api/bots/${teammate.id}/export?review=${review.reviewId}`, { headers: cookie() })).status, 409);
  db.prepare('UPDATE bots SET user_id=? WHERE id=?').run(other, subject.id);
  assert.equal((await app.request(`/api/bots/${subject.id}/export?review=${review.reviewId}`, { headers: cookie() })).status, 404);
  assert.equal((await app.request(`/api/bots/${subject.id}/export?review=${review.reviewId}`, { headers: cookie(other) })).status, 409);
});
test('review cache expires and evicts older reviews at its entry limit', async t => {
  const { EXPORT_REVIEW_TTL_MS } = await import('../server/src/agent-file/export-review.js');
  const subject = createBot(owner, { name: 'Expiring export' });
  const review = async () => (await (await app.request(`/api/bots/${subject.id}/export/review`, { headers: cookie() })).json()).reviewId;
  const download = (id: string) => app.request(`/api/bots/${subject.id}/export?review=${id}`, { headers: cookie() });
  const first = await review(); let last = '';
  for (let i = 0; i < 32; i++) last = await review();
  assert.equal((await download(first)).status, 409);
  assert.equal((await download(last)).status, 200);
  const future = Date.now() + EXPORT_REVIEW_TTL_MS + 1;
  t.mock.method(Date, 'now', () => future);
  try { assert.equal((await download(last)).status, 409); }
  finally { t.mock.restoreAll(); }
});
test('import reconnect notes remain visible through routine APIs, survive renaming and clear when connected', async () => {
  const { api } = await import('../server/src/routes.js');
  const { configApi } = await import('../server/src/routes-config.js');
  const fullApp = new Hono().route('/api', api).route('/api', configApi);
  const imported = importAgent(other, exportAgent(owner, bot.id));
  for (const suffix of ['routines', 'settings']) {
    const route = `/api/bots/${imported.botId}/${suffix}`;
    assert.equal((await fullApp.request(route, { headers: cookie() })).status, 404);
    assert.equal((await fullApp.request(route)).status, 401);
    const response = await fullApp.request(route, { headers: cookie(other) });
    assert.equal(response.status, 200);
    const routines = (await response.json()).routines;
    const event = routines.find((r: any) => r.schedule.startsWith('event:'));
    assert.equal(event.importReconnectNote, imported.eventRoutinesToReconnect[0].note);
    assert.ok(routines.filter((r: any) => !r.schedule.startsWith('event:')).every((r: any) => !r.importReconnectNote));
  }
  const { listRoutines } = await import('../server/src/store.js');
  const event = listRoutines(imported.botId).find(r => r.schedule.startsWith('event:'))!;
  db.prepare('UPDATE routines SET name=? WHERE id=?').run('Renamed import', event.id);
  assert.equal(listRoutines(imported.botId).find(r => r.id === event.id)!.importReconnectNote, imported.eventRoutinesToReconnect[0].note);
  db.prepare('UPDATE routines SET trigger_id=? WHERE id=?').run('connected-fixture', event.id);
  assert.equal(listRoutines(imported.botId).find(r => r.id === event.id)!.importReconnectNote, undefined);
});

test('an imported custom toolkit keeps its full event prefix before reconnection', () => {
  const source = createBot(owner, { name: 'Custom event definition' });
  const prior = (db.prepare('SELECT snapshot FROM flow_connection_snapshots WHERE user_id=?').get(owner) as any).snapshot;
  try {
    recordFlowConnections(owner, [{ id: 'custom_reports', name: 'Custom Reports' }]);
    db.prepare("INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES(?,?,?,?,'event:CUSTOM_REPORTS_NEW_REPORT','UTC',0,?)")
      .run('custom-event-definition', source.id, 'New report', 'Summarize the report.', time);
    const first = exportAgent(owner, source.id);
    assert.equal(first.event_triggers[0].toolkit, 'custom_reports');
    const copy = importAgent(other, first), second = exportAgent(other, copy.botId);
    assert.deepEqual({ ...second, exportedAt: first.exportedAt }, first);
  } finally { db.prepare('UPDATE flow_connection_snapshots SET snapshot=? WHERE user_id=?').run(prior, owner); }
});
