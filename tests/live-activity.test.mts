// Live activity: redaction, tool descriptions, persisted snapshots, replay cursor and live step.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'live-activity-'));
Object.assign(process.env, {
  DB_PATH: path.join(root, 'test.db'), FILES_DIR: path.join(root, 'files'), DEV_LOGIN: '1',
  SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1', SESSION_SECRET: 'live-activity-fixture',
  COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '', DIRECT_API_KEY: 'fixture',
  OPENROUTER_API_KEY: '', LLM_PROVIDER: 'direct', INKBOX_TUNNEL: '0',
});
mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network request'); });
const { db } = await import('../server/src/db.js');
const { createBot } = await import('../server/src/bots.js');
const { appendRow, updateRow, getLive, setLive } = await import('../server/src/store.js');
const { hub } = await import('../server/src/lib/hub.js');
const { redactText, redactValue, REDACTED } = await import('../server/src/activity/redact.js');
const { describeTool, resultText } = await import('../server/src/activity/describe.js');
const { recordToolResult, activityAfter, botActivity } = await import('../server/src/activity/events.js');
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run('owner', 'owner@example.test', 'QA account', Date.now());
after(() => { mock.restoreAll(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });

test('redacts secrets by key name', () => {
  const out = redactValue({
    api_key: 'abc123456789', apiKey: 'x', token: 't', access_token: 'a', refresh_token: 'r', password: 'hunter2', client_secret: 's',
    Authorization: 'Bearer abc.def.ghi', cookie: 'sid=1', private_key: 'k', auth_code: '123456', verification_code: '999999', otp: '1234',
    connection_string: 'Server=x;Password=y', headers: { 'X-Api-Key': 'zzz', 'Set-Cookie': 'a=b' },
    owner: 'octo', repo: 'swarm', state: 'open', max_tokens: 100, query: 'open pull requests', key: 'Escape',
  }) as Record<string, any>;
  for (const key of ['api_key', 'apiKey', 'token', 'access_token', 'refresh_token', 'password', 'client_secret', 'Authorization', 'cookie', 'private_key', 'auth_code', 'verification_code', 'otp', 'connection_string']) assert.equal(out[key], REDACTED, key);
  assert.equal(out.headers['X-Api-Key'], REDACTED);
  assert.equal(out.headers['Set-Cookie'], REDACTED);
  assert.deepEqual([out.owner, out.repo, out.state, out.max_tokens, out.query, out.key], ['octo', 'swarm', 'open', 100, 'open pull requests', 'Escape']);
});

test('redacts secrets by value pattern', () => {
  const samples = [
    'Authorization: Bearer sk-live-abcdefghijklmnop1234',
    'curl -H "Authorization: token ghp_abcdefghijklmnopqrstuvwxyz0123456789"',
    'key ghp_abcdefghijklmnopqrstuvwxyz0123456789 here',
    'github_pat_11ABCDEFGHIJKLMNOPQRST_abcdefghijklmnop',
    'slack xoxb-1234567890-abcdefghij',
    'aws AKIAABCDEFGHIJKLMNOP',
    'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    'postgres://admin:s3cretPass@db.example.test:5432/app',
    'https://example.test/callback?code=abc123&state=ok',
    'password=hunter2 and api_key: sk-abcdefghijklmnopqrstuvwx',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----',
    'Cookie: session=abc; theme=dark',
    'sk-ant-api03-abcdefghijklmnopqrstuvwxyz',
  ];
  const secrets = ['sk-live-abcdefghijklmnop1234', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'github_pat_11ABCDEFGHIJKLMNOPQRST_abcdefghijklmnop', 'xoxb-1234567890-abcdefghij',
    'AKIAABCDEFGHIJKLMNOP', 'eyJhbGciOiJIUzI1NiJ9', 's3cretPass', 'abc123', 'hunter2', 'sk-abcdefghijklmnopqrstuvwx', 'MIIEowIBAAKCAQEA', 'session=abc', 'sk-ant-api03'];
  const out = samples.map(redactText).join('\n');
  for (const secret of secrets) assert.ok(!out.includes(secret), `leaked ${secret}: ${out}`);
  assert.match(out, /postgres:\/\/admin:\[redacted\]@db\.example\.test/);
  assert.match(out, /state=ok/);
  assert.equal(redactText('List open pull requests in octo/swarm'), 'List open pull requests in octo/swarm');
});

test('describes Composio, shell and Swarm tools for people', () => {
  const gh = describeTool('SWARM_APPS_EXECUTE', { connectionId: 'c', tool_slug: 'GITHUB_LIST_PULL_REQUESTS', arguments: { owner: 'octo', repo: 'swarm', token: 'ghp_x' } }, 'Using a connected app');
  assert.equal(gh.app, 'GitHub'); assert.equal(gh.appSlug, 'github'); assert.equal(gh.source, 'composio');
  assert.equal(gh.action, 'List pull requests'); assert.equal(gh.stepText, 'Calling GitHub: list pull requests');
  assert.match(gh.args, /owner: octo/); assert.match(gh.args, /token: \[redacted\]/); assert.ok(!gh.argsDetail!.includes('ghp_x'));
  const gmail = describeTool('GMAIL_FETCH_EMAILS', { max_results: 5 }, '');
  assert.equal(gmail.app, 'Gmail'); assert.equal(gmail.stepText, 'Calling Gmail: fetch emails');
  const shell = describeTool('shell', { command: 'curl -H "Authorization: Bearer sk-abcdefghijklmnopqrstuvwx" https://api.example.test' }, 'Running a command');
  assert.equal(shell.app, 'Shell'); assert.ok(!shell.args.includes('sk-abcdef')); assert.match(shell.stepText, /^Running: /);
  assert.equal(describeTool('create_task', { title: 'x' }, 'Creating a task').app, 'Tasks');
  assert.equal(describeTool('SWARM_APPS_SEARCH', { toolkit: 'github', query: 'pull requests' }, '').stepText, 'Searching GitHub actions');
  const result = resultText(JSON.stringify({ items: [{ title: 'Fix' }], token: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789' }));
  assert.ok(result.text && !result.text.includes('ghp_') && result.text.includes('"title": "Fix"'));
  assert.deepEqual(resultText('x'.repeat(20_000)).truncated, true);
});

test('tool rows persist snapshots with an advancing replay cursor and drive the live step', async () => {
  const botId = createBot('owner', { name: 'QA Test Bot' }).id;
  const seen: any[] = [];
  const off = hub.subscribe('owner', ev => { if (ev.type === 'activity') seen.push(ev.event); });
  setLive(botId, { isRunning: true, startedAt: Date.now() - 10, activity: { kind: 'thinking', since: Date.now() } });
  await new Promise(r => setImmediate(r));
  const startCursor = activityAfter('owner', 0).at(-1)?.id ?? 0;
  const args = { connectionId: 'c', tool_slug: 'GITHUB_LIST_PULL_REQUESTS', arguments: { owner: 'octo', repo: 'swarm', api_key: 'sk-abcdefghijklmnopqrstuvwx' } };
  const row = appendRow(botId, 'tool-call', { type: 'tool-call', callId: 'call-1', name: 'SWARM_APPS_EXECUTE', label: 'GitHub: List pull requests', status: 'queued', args });
  const startedAt = Date.now();
  updateRow(botId, row.seq, { ...(row.body as any), status: 'running', startedAt });
  await new Promise(r => setImmediate(r));
  assert.equal(getLive(botId).step?.text, 'Calling GitHub: list pull requests');
  updateRow(botId, row.seq, { ...(row.body as any), status: 'done', startedAt, completedAt: startedAt + 1200, summary: 'done' });
  recordToolResult('owner', botId, row.generation, row.seq, JSON.stringify({ pulls: [{ number: 7, title: 'Live activity' }], secret: 'x' }));
  await new Promise(r => setImmediate(r));
  assert.equal(getLive(botId).step, null, 'the step clears when the call finishes');
  const failed = appendRow(botId, 'tool-call', { type: 'tool-call', callId: 'call-2', name: 'shell', label: 'Running a command', status: 'queued', args: { command: 'ls' } });
  updateRow(botId, failed.seq, { ...(failed.body as any), status: 'error', startedAt, completedAt: startedAt + 300, summary: 'No computer is connected. password=hunter2' });
  await new Promise(r => setImmediate(r));
  off();

  // Every change was pushed, ids strictly increase.
  assert.ok(seen.length >= 5);
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i].id > seen[i - 1].id);
  const replay = activityAfter('owner', startCursor);
  assert.equal(new Set(replay.map(e => e.key)).size, replay.length, 'replay returns one snapshot per call, no duplicates');
  const done = replay.find(e => e.callId === 'call-1')!;
  assert.equal(done.status, 'done'); assert.equal(done.durationMs, 1200); assert.equal(done.app, 'GitHub');
  assert.match(done.result!, /Live activity/); assert.ok(!done.result!.includes('"x"'));
  assert.ok(!JSON.stringify(replay).includes('sk-abcdefghijklmnopqrstuvwx'), 'arguments are redacted before storage');
  const error = replay.find(e => e.callId === 'call-2')!;
  assert.equal(error.status, 'error'); assert.equal(error.app, 'Shell'); assert.ok(!error.summary!.includes('hunter2'));
  // A client that already saw the latest snapshot gets nothing new.
  assert.deepEqual(activityAfter('owner', Math.max(...seen.map(e => e.id))), []);
  // A client that missed the last two pushes replays exactly them.
  const missedFrom = seen.at(-3).id;
  assert.deepEqual(activityAfter('owner', missedFrom).map(e => e.id), seen.filter(e => e.id > missedFrom && replay.some(r => r.id === e.id)).map(e => e.id));
  assert.deepEqual(botActivity('owner', botId).map(e => e.callId), ['call-2', 'call-1']);
});

test('server-side fetch refuses private, link-local and local addresses', async () => {
  const { blockedAddress, checkUrl, safeFetch, FetchRefused } = await import('../server/src/agent/web-fetch.js');
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fc00::1', 'fd12::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:169.254.169.254']) assert.equal(blockedAddress(ip), true, ip);
  for (const ip of ['93.184.216.34', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(blockedAddress(ip), false, ip);
  for (const url of ['file:///etc/passwd', 'ftp://example.com/x', 'http://user:pass@example.com/', 'http://localhost/', 'http://127.0.0.1/', 'http://[::1]/', 'http://169.254.169.254/latest/meta-data/', 'http://metadata.google.internal/', 'not a url']) assert.throws(() => checkUrl(url), FetchRefused, url);
  // A host that resolves to a private address is refused at connect time.
  const http = await import('node:http');
  const local = http.createServer((req, res) => {
    if (req.url === '/big') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(Buffer.alloc(3_000_000, 97)); return; }
    if (req.url === '/redirect') { res.writeHead(302, { location: 'http://127.0.0.1/' }); res.end(); return; }
    if (req.url === '/slow') return; // never answers
    res.writeHead(200, { 'content-type': 'text/html' }); res.end('<title>ok</title>');
  }).listen(0, '127.0.0.1');
  await new Promise(r => local.once('listening', r));
  const port = (local.address() as { port: number }).port;
  await assert.rejects(safeFetch(`http://localtest.me:${port}/`, { maxBytes: 1000 }), /private|ENOTFOUND|EAI_AGAIN/);
  // Test-only host mapping (NODE_ENV=test) reaches the local fixture, still bounded in size and time.
  const before = { ...process.env };
  Object.assign(process.env, { NODE_ENV: 'test', SWARM_FETCH_TEST_HOSTS: 'site.fixture.test=127.0.0.1' });
  try {
    const page = await safeFetch(`http://site.fixture.test:${port}/`, { maxBytes: 1000 });
    assert.equal(page.status, 200); assert.equal(page.body.toString(), '<title>ok</title>');
    const big = await safeFetch(`http://site.fixture.test:${port}/big`, { maxBytes: 1_000_000 });
    assert.equal(big.truncated, true); assert.equal(big.body.length, 1_000_000);
    await assert.rejects(safeFetch(`http://site.fixture.test:${port}/redirect`, { maxBytes: 1000 }), FetchRefused, 'a redirect to a private address is refused');
    await assert.rejects(safeFetch(`http://site.fixture.test:${port}/slow`, { maxBytes: 1000, timeoutMs: 300 }), /too long/);
  } finally { process.env.NODE_ENV = before.NODE_ENV; process.env.SWARM_FETCH_TEST_HOSTS = before.SWARM_FETCH_TEST_HOSTS ?? ''; local.close(); }
  // Outside tests the mapping is ignored.
  await assert.rejects(safeFetch(`http://site.fixture.test:${port}/`, { maxBytes: 1000 }), /private|ENOTFOUND|EAI_AGAIN/);
});

test('watchdog sends heartbeats and ends a run without progress with its last step', async () => {
  const { watchRun, unwatchRun, noteProgress, checkRuns, STALL_MS } = await import('../server/src/activity/watchdog.js');
  const botId = createBot('owner', { name: 'Brand Banner Studio' }).id;
  setLive(botId, { isRunning: true, startedAt: Date.now(), activity: { kind: 'thinking', since: Date.now() } });
  await new Promise(r => setImmediate(r));
  const failedAt = Date.now();
  const row = appendRow(botId, 'tool-call', { type: 'tool-call', callId: 'browse', name: 'open_browser', label: 'Browsing a site', status: 'queued', args: { url: 'https://example.com' }, jobId: 'job-watch' } as any);
  updateRow(botId, row.seq, { ...(row.body as any), status: 'error', startedAt: failedAt, completedAt: failedAt + 5, summary: "Your PC isn't connected. token=abc123" });
  const beats: any[] = [];
  const off = hub.subscribe('owner', ev => { if (ev.type === 'heartbeat') beats.push(ev.heartbeat); });
  let aborted: Error | undefined;
  watchRun({ userId: 'owner', botId, runId: 'job-watch', abort: reason => { aborted = reason; } });
  noteProgress(botId);
  const start = Date.now();
  checkRuns(start + 1000);
  await new Promise(r => setImmediate(r));
  assert.equal(aborted, undefined);
  assert.equal(beats.at(-1).lastStep.label, 'Computer: Browsing a site');
  assert.equal(beats.at(-1).lastStep.status, 'error');
  assert.equal(beats.at(-1).stallAfterMs, STALL_MS);
  checkRuns(start + STALL_MS + 1000);
  await new Promise(r => setImmediate(r));
  off(); unwatchRun(botId, 'job-watch');
  assert.ok(aborted, 'the stalled run was aborted');
  assert.match(aborted!.message, /^Stopped: no progress for \d+ minutes\. Last step: Computer: Browsing a site \(failed: Your PC isn't connected\. token=\[redacted\]\)/);
  assert.ok(!aborted!.message.includes('abc123'));
  assert.equal(beats.at(-1).stalled, true);
});

test('sidebar step labels fit two lines without cutting a word', async () => {
  const { sidebarStepLabel, SIDEBAR_LABEL_MAX } = await import('../web/src/activity/liveStep.ts');
  assert.equal(sidebarStepLabel('Calling GitHub: list pull requests'), 'GitHub: list pull requests');
  assert.equal(sidebarStepLabel('Calling Google Calendar: find free slots between two attendees'), 'Using Google Calendar');
  assert.equal(sidebarStepLabel('Searching GitHub actions'), 'Searching GitHub actions');
  assert.equal(sidebarStepLabel(`Running: ${'npm run build && npm test '.repeat(3)}`), 'Running a command');
  const long = sidebarStepLabel('Reading the quarterly planning document and its attached spreadsheets');
  assert.ok(long.length <= SIDEBAR_LABEL_MAX && long.endsWith('…'));
  assert.ok('Reading the quarterly planning document and its attached spreadsheets'.startsWith(`${long.slice(0, -1)} `), 'cut at a word boundary');
});

test('full tool records preserve rationale, retries, images and redaction across snapshots', async () => {
  const botId = createBot('owner', { name: 'Tool details fixture' }).id;
  const row = appendRow(botId, 'tool-call', { type: 'tool-call', callId: 'retry-detail', name: 'browser_navigate', label: 'Open page', status: 'running', startedAt: 1000,
    reason: 'Check the documentation', args: { url: 'https://example.test/?token=synthetic', password: 'synthetic password with spaces', long: 'x'.repeat(5000) } });
  assert.doesNotMatch(JSON.stringify(row), /synthetic/);
  updateRow(botId, row.seq, { ...row.body, status: 'error', completedAt: 1500, summary: 'Timeout, password="synthetic password with spaces"' } as any);
  updateRow(botId, row.seq, { ...row.body, status: 'running', startedAt: 2000 } as any);
  updateRow(botId, row.seq, { ...row.body, status: 'error', completedAt: 2500, summary: 'Timeout, password="synthetic password with spaces"' } as any);
  updateRow(botId, row.seq, { ...row.body, status: 'running', startedAt: 2600 } as any);
  recordToolResult('owner', botId, row.generation, row.seq, { url: 'https://example.test/page', cookie: 'synthetic cookie', text: 'x'.repeat(20000) }, { artifactId: 'fixture-image', filename: 'page.png', href: '', mimeType: 'image/png' });
  updateRow(botId, row.seq, { ...row.body, status: 'done', startedAt: 2000, completedAt: 3000 } as any);
  const stored = botActivity('owner', botId)[0];
  assert.equal(stored.attempts, 3);
  assert.equal(stored.reason, 'Check the documentation');
  assert.deepEqual(stored.errors, ['Timeout, password="[redacted]"', 'Timeout, password="[redacted]"']);
  assert.equal(stored.image?.artifactId, 'fixture-image');
  assert.equal(stored.resultTruncated, true);
  assert.ok(stored.argsDetail!.length > 5000);
  assert.equal(stored.argsTruncated, false);
  assert.ok(stored.actions?.some(a => a.url?.includes('example.test/page')));
  assert.doesNotMatch(JSON.stringify(stored), /synthetic/);
  assert.doesNotMatch((db.prepare('SELECT data FROM activity_events WHERE bot_id=?').get(botId) as any).data, /synthetic/);
});
