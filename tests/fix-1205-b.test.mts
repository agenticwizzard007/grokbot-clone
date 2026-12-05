// Fix 1205-b: Bots can show images and files in chat, screenshots show inline, and the chat offers Watch / Take over
// while a Bot's browser is in use. Local fixtures only: no network, no live account.
import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerHooks } from 'node:module';
registerHooks({ load: (url, context, next) => url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context) });
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-1205-b-'));
Object.assign(process.env, { SWARM_ROLE: 'standalone', NODE_ENV: 'test', DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'),
  SESSION_SECRET: 'fix-1205-b-test', COMPUTER_PROVIDER: 'local', APP_URL: 'http://localhost:3000', SERVER_URL: 'http://localhost:3000',
  COMPOSIO_API_KEY: '', OPENROUTER_API_KEY: '', DIRECT_API_KEY: '', INKBOX_TUNNEL: '0' });
mock.method(globalThis, 'fetch', async () => { throw new Error('No external requests allowed'); });
const fixtures = path.resolve('tests/fixtures/fix-1205-b');
const chart = fs.readFileSync(path.join(fixtures, 'bar_chart.png'));
const screenPng = fs.readFileSync(path.join(fixtures, 'screen.png'));

const { db } = await import('../server/src/db.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
const { createBot } = await import('../server/src/bots.js');
const { computers } = await import('../server/src/computers/index.js');
const { toolMap, functionSchemas, policyFor } = await import('../server/src/agent/tools.js');
const { assembleToolCatalog } = await import('../server/src/agent/tool-catalog.js');
const { prepareCliRequest } = await import('../server/src/cli/responses.js');
const { systemPrompt } = await import('../server/src/agent/prompt.js');
const { PROMPT: CLOUD_PROMPT } = await import('../server/src/computers/cloudvm.js');
const { readComputerFile, shellPath, showFileName, screenshotName, SHOW_FILE_MAX_BYTES } = await import('../server/src/agent/show-file-tools.js');
const { appendRow, listRows, getBotRow } = await import('../server/src/store.js');
const { recordToolResult, botActivity } = await import('../server/src/activity/events.js');
const { resultText } = await import('../server/src/activity/describe.js');
const { deliverablesApi } = await import('../server/src/routes-deliverables.js');
const { outputImages, INLINE_IMAGE_TOOLS } = await import('../web/src/lib/savedFiles.js');
const { computerInUse, isComputerStep } = await import('../web/src/components/ComputerLiveControl.js');
const { saveAccountPreferences } = await import('../server/src/settings.js');
const { Hono } = await import('hono');
const app = new Hono(); app.route('/api/deliverables', deliverablesApi);

const bots: Record<string, { id: string }> = {};
for (const id of ['owner', 'stranger']) {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(id, `${id}@example.test`, 'Test account', Date.now());
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES(session_hash(?),?,?,?)').run(`session-${id}`, id, Date.now(), Date.now() + 3600_000);
  bots[id] = createBot(id, { name: `${id} Test Bot` });
  // An activated Bot: operational tools are offered (setup interviews only get setup tools).
  db.prepare("UPDATE bot_setups SET onboarding_status='active' WHERE bot_id=?").run(bots[id].id);
}
let jobs = 0;
const job = (user = 'owner') => { const id = `job-${++jobs}`; db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at) VALUES(?,?,?,'{}','completed',?)").run(id, user, bots[user].id, Date.now()); return id; };
const ctx = (extra: Record<string, unknown> = {}) => ({ userId: 'owner', botId: bots.owner.id, jobId: job(), depth: 0, enqueueBotMessage: () => {}, ...extra }) as any;
const preview = (id: string, user: string) => app.request(`/api/deliverables/artifacts/${id}/preview`, { headers: { cookie: `swarm_session=session-${user}` } });

/** The Bot's computer: a real bash in a folder, with the companion's 40,000 character output limit. */
const folder = fs.mkdtempSync(path.join(temp, 'bot-folder-'));
let shellCalls = 0;
const shell = async (command: string) => {
  shellCalls++;
  const r = spawnSync('bash', ['-c', command], { cwd: folder, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { exit_code: r.status ?? 1, output: `${r.stdout ?? ''}${r.stderr ?? ''}`.slice(-40_000) };
};
let browserImage: { data: string; mimeType: string } | null = { data: screenPng.toString('base64'), mimeType: 'image/png' };
const fakeScreen: any = {
  shell,
  click: async () => {},
  screenshot: async () => ({ image: screenPng.toString('base64'), mime: 'image/png', width: 1280, height: 720 }),
  browser: async (name: string) => ({ isError: false, content: [{ type: 'text', text: `Ran ${name}` }, ...(browserImage ? [{ type: 'image', ...browserImage }] : [])] }),
};
mock.getter(computers, 'capabilities', () => ({ shell: true, browser: true, jobs: true }));
mock.method(computers, 'screen', async () => fakeScreen);
after(() => { mock.restoreAll(); db.close(); fs.rmSync(temp, { recursive: true, force: true }); });

test('FIXB tools: show_image and attach_file are offered on every path and never deferred', () => {
  const schemas = functionSchemas(bots.owner.id);
  const names = schemas.map(t => t.name);
  for (const name of ['show_image', 'attach_file', 'computer_screenshot']) assert.ok(names.includes(name), `${name} offered`);
  assert.ok(schemas.length > 40, 'the full catalog is large enough to be deferred');
  const { tools, manifest } = assembleToolCatalog(schemas);
  const visible = tools.map(t => t.name);
  assert.ok(manifest, 'the catalog is deferred behind tool_search');
  assert.ok(visible.includes('show_image') && visible.includes('attach_file'), 'API path: both stay directly callable');

  // CLI bridge (Claude Code and Codex over MCP): the native manifest the CLI registers.
  const body = { input: [{ role: 'system', content: 'Rules' }, { role: 'user', content: 'Show me the chart' }], tools };
  const mcp = prepareCliRequest(body, true);
  const native = mcp.nativeTools!.map((t: any) => t.name);
  assert.ok(native.includes('show_image') && native.includes('attach_file'), 'CLI MCP manifest includes the tools');
  assert.match(mcp.prompt, /show_image or attach_file with its path on the Swarm computer/);
  assert.match(mcp.prompt, /never say images cannot be attached/);
  // Structured CLI path (no native MCP): the JSON action list.
  const json = prepareCliRequest(body, false);
  assert.ok(json.actionNames!.includes('show_image') && json.actionNames!.includes('attach_file'));
  assert.match(json.prompt, /request show_image or attach_file/);

  // No approval: showing a file in the owner's own chat changes nothing, like a screenshot.
  saveAccountPreferences('owner', { askBeforeComputer: true });
  assert.equal(policyFor('owner', 'show_image', { path: 'a.png' }, bots.owner.id).decision, 'allow', 'even with Ask before computer use on');
  assert.equal(policyFor('owner', 'computer_screenshot', {}, bots.owner.id).decision, 'allow');
  saveAccountPreferences('owner', { askBeforeComputer: false });
});

test('FIXB system prompt: every Bot is told it can show images and files in chat, and how', async () => {
  const prompt = await systemPrompt('owner', bots.owner.id);
  assert.match(prompt, /You can show images and files in this chat/);
  assert.match(prompt, /call show_image with its path on your computer/);
  assert.match(prompt, /Never tell the user you cannot attach or show images/);
  assert.match(CLOUD_PROMPT, /call show_image or attach_file with its path/, 'the cloud computer line says it too');
});

test('FIXB readComputerFile reads binary files through the shell in checked chunks', async () => {
  fs.writeFileSync(path.join(folder, 'bar_chart.png'), chart);
  shellCalls = 0;
  assert.deepEqual(await readComputerFile(fakeScreen, 'bar_chart.png'), chart);
  assert.equal(shellCalls, 1 + Math.ceil(chart.length / 28_672), 'one size probe, then one call per chunk');
  // Larger than many chunks, with every byte value, in a folder whose name has spaces and a quote.
  const odd = path.join(folder, "my 'odd' folder");
  fs.mkdirSync(odd);
  const random = Buffer.alloc(300_000); for (let i = 0; i < random.length; i++) random[i] = (i * 7919 + (i >> 5)) & 255;
  fs.writeFileSync(path.join(odd, 'data.bin'), random);
  assert.deepEqual(await readComputerFile(fakeScreen, path.join(odd, 'data.bin')), random, 'absolute path, quoted safely');
  assert.deepEqual(await readComputerFile(fakeScreen, "my 'odd' folder/data.bin"), random, 'relative to the Bot folder');
  await assert.rejects(readComputerFile(fakeScreen, 'missing.png'), /There is no file at missing.png/);
  await assert.rejects(readComputerFile(fakeScreen, 'my \'odd\' folder'), /is a folder/);
  await assert.rejects(readComputerFile(fakeScreen, 'bar_chart.png', 1000), /Files up to 0 MB|make a smaller copy/);
  await assert.rejects(readComputerFile({}, 'bar_chart.png'), /no shell/);
  // An injection attempt stays one quoted path.
  await assert.rejects(readComputerFile(fakeScreen, 'x"; touch pwned; echo "'), /There is no file/);
  assert.equal(fs.existsSync(path.join(folder, 'pwned')), false);
  assert.equal(shellPath("a'b"), `'a'\\''b'`);
  assert.equal(shellPath('~/c d.png'), `"$HOME"/'c d.png'`);
  assert.equal(showFileName('/home/agent/bots/Op/bar chart.png'), 'bar_chart.png');
  assert.equal(showFileName('/tmp/..'), 'file');
  assert.equal(SHOW_FILE_MAX_BYTES, 10 * 1024 * 1024);
});

test('FIXB show_image: a file on the computer becomes an inline image row, owner only, after reload', async () => {
  const c = ctx();
  const result = await toolMap.get('show_image')!.impl({ path: 'bar_chart.png' }, c);
  assert.equal(result.isError, undefined, String(result.output));
  assert.match(String(result.output), /bar_chart\.png \(320x220\) is now shown inline in the chat/);
  const saved = result.savedFile!;
  assert.deepEqual({ ...saved, artifactId: undefined, href: undefined }, { filename: 'bar_chart.png', artifactId: undefined, href: undefined, mimeType: 'image/png', width: 320, height: 220 });
  // The run row as the loop persists it, then read back as after a reload.
  appendRow(bots.owner.id, 'message', { type: 'message', role: 'user', text: 'Show me the chart' });
  appendRow(bots.owner.id, 'tool-call', { type: 'tool-call', callId: 'c-show', name: 'show_image', label: 'Showing an image', status: 'done', args: { path: 'bar_chart.png' }, savedFile: saved, jobId: c.jobId });
  const images = outputImages(listRows(bots.owner.id));
  assert.deepEqual(images.map(i => [i.filename, i.mimeType, i.width, i.height]), [['bar_chart.png', 'image/png', 320, 220]]);
  const owner = await preview(saved.artifactId!, 'owner');
  assert.equal(owner.status, 200);
  assert.equal(owner.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await owner.arrayBuffer()), chart, 'the exact bytes from the computer');
  assert.equal((await preview(saved.artifactId!, 'stranger')).status, 404, 'another account cannot see it');

  // A mislabelled image keeps its real type; a text file is refused by show_image and attached by attach_file.
  fs.writeFileSync(path.join(folder, 'chart.dat'), chart);
  const renamed = await toolMap.get('show_image')!.impl({ path: 'chart.dat' }, ctx());
  assert.equal(renamed.savedFile!.filename, 'chart.png');
  fs.writeFileSync(path.join(folder, 'notes.csv'), 'week,signups\n1,42\n');
  const refused = await toolMap.get('show_image')!.impl({ path: 'notes.csv' }, ctx());
  assert.equal(refused.isError, true);
  assert.match(String(refused.output), /Use attach_file/);
  const attached = await toolMap.get('attach_file')!.impl({ path: 'notes.csv' }, ctx());
  assert.equal(attached.isError, undefined);
  assert.equal(attached.savedFile!.mimeType, 'text/csv');
  assert.equal(outputImages([{ botId: 'b', generation: 0, seq: 1, updatedSeq: 1, kind: 'tool-call', createdAt: 1, body: { type: 'tool-call', callId: 'x', name: 'attach_file', label: '', status: 'done', savedFile: attached.savedFile } } as any]).length, 0, 'a csv is a download, not an inline image');
  // An svg posing as an image with script stays out of inline rendering unless its root is svg.
  fs.writeFileSync(path.join(folder, 'fake.png'), '<html><script>alert(1)</script></html>');
  assert.equal((await toolMap.get('show_image')!.impl({ path: 'fake.png' }, ctx())).isError, true);
  // Group chats, missing paths and another Bot's artifact are refused.
  assert.equal((await toolMap.get('show_image')!.impl({ path: 'bar_chart.png' }, ctx({ roomId: 'room' }))).isError, true);
  assert.match(String((await toolMap.get('show_image')!.impl({}, ctx())).output), /Give the path/);
  assert.equal((await toolMap.get('show_image')!.impl({ artifact_id: saved.artifactId }, ctx({ botId: bots.stranger.id, userId: 'stranger', jobId: job('stranger') }))).isError, true);
  // By artifact id from the same Bot, in the same run: the same saved file, not a copy.
  assert.equal((await toolMap.get('show_image')!.impl({ artifact_id: saved.artifactId }, ctx({ jobId: c.jobId }))).savedFile!.artifactId, saved.artifactId);
});

test('FIXB computer_screenshot: shown inline in chat, still sent to the model, thumbnail in the run log details', async () => {
  const c = ctx();
  const result = await toolMap.get('computer_screenshot')!.impl({}, c);
  const output = result.output as any[];
  assert.equal(output[1].type, 'input_image', 'the model still receives the screenshot as an image');
  assert.equal(output[1].image_url, `data:image/png;base64,${screenPng.toString('base64')}`);
  assert.match(output[0].text, /shown inline in the chat/);
  const saved = result.savedFile!;
  assert.match(saved.filename, /^screenshot-\d{4}-\d{2}-\d{2}-\d{6}\.png$/);
  assert.deepEqual([saved.mimeType, saved.width, saved.height], ['image/png', 1280, 720]);
  assert.equal((await preview(saved.artifactId!, 'owner')).status, 200);

  // Action screenshots stay model input only: nothing saved, nothing extra in the chat.
  const click = await toolMap.get('computer_click')!.impl({ x: 1, y: 1 }, { ...c });
  assert.equal(click.savedFile, undefined);

  const row = appendRow(bots.owner.id, 'tool-call', { type: 'tool-call', callId: 'c-shot', name: 'computer_screenshot', label: 'Looking at the screen', status: 'done', savedFile: saved, jobId: c.jobId });
  assert.deepEqual(outputImages([row]).map(i => i.artifactId), [saved.artifactId], 'the screenshot row renders inline');
  recordToolResult('owner', bots.owner.id, getBotRow(bots.owner.id).generation, row.seq, result.output, saved);
  const event = botActivity('owner', bots.owner.id).find(e => e.seq === row.seq)!;
  assert.deepEqual(event.image, { artifactId: saved.artifactId, filename: saved.filename, mimeType: 'image/png', width: 1280, height: 720 });
  assert.doesNotMatch(event.result!, /\[image\]/, 'no literal [image] placeholder');
  assert.match(event.result!, /Current screen\. Screen is 1280x720px\./);
  assert.match(event.result!, /\[Screenshot: shown above\]/);
  assert.match(resultText([{ type: 'input_text', text: 'Clicked.' }, { type: 'input_image', image_url: 'data:' }]).text!, /\[Screenshot: sent to the Bot as an image\]/);
});

test('FIXB browser_take_screenshot: the page screenshot is shown inline and still sent to the model', async () => {
  const result = await toolMap.get('browser_take_screenshot')!.impl({}, ctx());
  assert.equal((result.output as any[])[1].type, 'input_image');
  assert.match((result.output as any[])[0].text, /shown inline in the chat/);
  assert.equal(result.savedFile!.mimeType, 'image/png');
  // Other browser tools with images (a snapshot) save nothing.
  const navigate = await toolMap.get('browser_navigate')!.impl({ url: 'https://example.com' }, ctx());
  assert.equal(navigate.savedFile, undefined);
  browserImage = null;
});

test('FIXB web: which rows show inline, and when the chat offers Watch / Take over', () => {
  for (const name of ['save_file', 'download_file', 'show_image', 'attach_file', 'computer_screenshot', 'browser_take_screenshot']) assert.ok(INLINE_IMAGE_TOOLS.has(name));
  assert.equal(isComputerStep('browser_navigate'), true);
  assert.equal(isComputerStep('open_browser'), true);
  assert.equal(isComputerStep('computer_click'), true);
  assert.equal(isComputerStep('computer_job_start'), false);
  assert.equal(isComputerStep('save_file'), false);
  const vm = (screens: string[], status = 'running') => ({ status, orgoId: null, error: null, screens: screens.map(botId => ({ botId, screenId: 'screen' })), provider: 'cloudvm' as const });
  const idle = { botId: 'b1', isRunning: false } as any;
  const browsing = { botId: 'b1', isRunning: true, activity: { kind: 'browsing_web', since: 1 } } as any;
  assert.equal(computerInUse('b1', vm(['b1']) as any, idle), true, 'cloud computer: its own browser is open');
  assert.equal(computerInUse('b1', vm(['b2']) as any, idle), false, 'another Bot\'s browser');
  assert.equal(computerInUse('b1', vm([]) as any, browsing), true, 'acting on its browser right now');
  assert.equal(computerInUse('b1', vm(['b1'], 'suspended') as any, browsing), false, 'an asleep computer has nothing to watch');
  assert.equal(computerInUse('b1', null, browsing), false);
  assert.equal(computerInUse('b1', { ...vm([]), provider: 'local' } as any, { ...browsing, activity: { kind: 'on_its_computer', since: 1 } }), true, 'a desktop computer while the Bot acts');
  assert.equal(computerInUse('b1', vm([]) as any, { ...browsing, activity: { kind: 'thinking', since: 1 } }), false);
  assert.equal(screenshotName('image/jpeg', new Date('2026-12-05T15:30:12.345Z')), 'screenshot-2026-12-05-153012.jpg');
});
