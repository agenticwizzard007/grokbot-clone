import fs from 'node:fs';
import { db } from '../../server/src/db.js';
import { createBot } from '../../server/src/bots.js';
import { appendRow } from '../../server/src/store.js';
import { recordToolResult } from '../../server/src/activity/events.js';
import '../../server/src/usage.js';
import '../../server/src/accounts.js';
import type { ToolCallBody } from '../../server/src/types.js';
const now = Date.now(), userId = 'layout-owner', jobId = 'tool-details-run';
db.prepare('INSERT INTO users(id,email,name,created_at,timezone) VALUES(?,?,?,?,?)').run(userId, 'details@example.test', 'Tool details fixture', now, 'America/New_York');
db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES(session_hash(?),?,?,?)').run('layout-test-token', userId, now, now + 3600_000);
const bot = createBot(userId, { name: 'Tool inspector', isPrimary: true });
appendRow(bot.id, 'message', { type: 'message', role: 'user', text: 'Inspect the test page.', jobId });
const start = Date.UTC(2026, 11, 7, 12, 0);
function step(name: string, label: string, args?: unknown, extra: Partial<ToolCallBody> = {}) {
  return appendRow(bot.id, 'tool-call', { type: 'tool-call', callId: label, name, label, status: 'done', args, startedAt: start, completedAt: start + 1250, jobId, ...extra });
}
const browser = step('browser_navigate', 'Open test page', { url: 'https://example.test/docs?token=synthetic-secret', password: 'synthetic-secret', api_key: 'synthetic-secret', Authorization: `Bearer ${'x'.repeat(25)}`, cookie: 'sid=synthetic-secret' }, { reason: 'Check the documentation' });
recordToolResult(userId, bot.id, browser.generation, browser.seq, { url: 'https://example.test/docs', actions: [{ action: 'click', url: 'https://example.test/next' }, { action: 'type' }], password: 'synthetic-secret', text: `Visible full output. ${'Long result line.\n'.repeat(1200)}` }, { artifactId: 'tool-image', filename: 'test-page.png', mimeType: 'image/png', href: '', width: 640, height: 360 });
step('shell', 'Failed command', { command: 'fixture-only' }, { status: 'error', summary: 'Fixture command failed, password=synthetic-secret' });
const fallback = step('read_file', 'Older transcript step', { path: 'notes.txt', text: `${'Full input line. '.repeat(100)}END OF INPUT`, password: 'synthetic-secret' });
db.prepare('DELETE FROM activity_events WHERE bot_id=? AND seq=?').run(bot.id, fallback.seq);
const old = step('list_files', 'Legacy saved arguments');
const oldEvent = JSON.parse((db.prepare('SELECT data FROM activity_events WHERE bot_id=? AND seq=?').get(bot.id, old.seq) as any).data);
oldEvent.argsDetail = '{"path":"older shortened input…'; delete oldEvent.argsTruncated;
db.prepare('UPDATE activity_events SET data=? WHERE bot_id=? AND seq=?').run(JSON.stringify(oldEvent), bot.id, old.seq);
for (let n = 0; n < 2; n++) {
  const row = step('web_search', `Search reference ${n + 1}`, { query: 'fixture' });
  recordToolResult(userId, bot.id, row.generation, row.seq, 'unreferenced-observation');
}
step('shell', 'Retried command', { command: 'fixture-only' });
appendRow(bot.id, 'message', { type: 'message', role: 'assistant', text: 'The test page is ready.', jobId });
db.prepare("INSERT INTO usage_events(user_id,bot_id,job_id,kind,provider,model,input_tokens,output_tokens,cost_usd,cost_source,created_at) VALUES(?,?,?,'chat','fixture','fixture',120,30,0.001,'provider',?)").run(userId, bot.id, jobId, now);
fs.writeFileSync(process.env.PHONE_QA_FIXTURE_FILE!, JSON.stringify({ userId, bot }));
db.close();
