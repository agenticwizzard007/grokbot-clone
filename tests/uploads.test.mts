// Chat attachments and Library uploads: limits, type sniffing, ownership, expiry, history and model input.
// Local fixtures only: a mocked model client, the local computer provider and a temporary volume.
import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { Hono } from 'hono';
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'uploads-'));
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', DEV_LOGIN: '1', SWARM_NO_SCHEDULER: '1',
  DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'), SESSION_SECRET: 'uploads-fixture',
  COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: 'fixture', DIRECT_API_KEY: 'fixture', OPENROUTER_API_KEY: '',
  LLM_PROVIDER: 'direct', DIRECT_BASE_URL: 'http://127.0.0.1:1', INKBOX_TUNNEL: '0',
});
const { db } = await import('../server/src/db.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
const { api } = await import('../server/src/routes.js');
const { uploadsApi } = await import('../server/src/uploads/routes.js');
const { sweepExpiredUploads, uploadsDir } = await import('../server/src/uploads/store.js');
const { extractText } = await import('../server/src/uploads/extract.js');
const { attachmentInput, IMAGE_BUDGET_BYTES } = await import('../server/src/uploads/model-input.js');
const { imageForModel } = await import('../server/src/uploads/images.js');
const { prepareCliRequest } = await import('../server/src/cli/responses.js');
const { createBot } = await import('../server/src/bots.js');
const { listRows } = await import('../server/src/store.js');
const { settleAgentJobs } = await import('../server/src/agent/loop.js');
const { llmClient } = await import('../server/src/lib/llm.js');
const { computers } = await import('../server/src/computers/index.js');
const app = new Hono().route('/api/uploads', uploadsApi).route('/api', api);

async function account(email: string) {
  const login = await app.request('/api/auth/dev', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, name: 'Fixture account' }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const { user } = await (await app.request('/api/auth/me', { headers: { cookie } })).json() as any;
  const bot = createBot(user.id, { name: 'Upload fixture' });
  db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(Date.now(), bot.id);
  return { cookie, user, botId: bot.id };
}
const owner = await account('uploads-owner@example.test');
const stranger = await account('uploads-other@example.test');

const fixtures = path.join(import.meta.dirname, 'fixtures/uploads');
const ffmpeg = createRequire(import.meta.url)('ffmpeg-static') as string;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
/** A noisy PNG that is several MB, so it must be downscaled for the model. */
function largePng() {
  const file = path.join(temp, 'large.png');
  if (!fs.existsSync(file)) execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'nullsrc=s=2400x1800,geq=random(1)*255:128:128', '-frames:v', '1', '-y', file]);
  return fs.readFileSync(file);
}

async function upload(who: { cookie: string; botId: string }, name: string, data: Buffer, type = 'application/octet-stream', botId = who.botId) {
  const form = new FormData();
  form.set('botId', botId);
  form.set('file', new File([new Uint8Array(data)], name, { type }));
  const res = await app.request('/api/uploads', { method: 'POST', headers: { cookie: who.cookie }, body: form });
  return { status: res.status, body: await res.json() as any };
}
const send = (who: { cookie: string; botId: string }, body: object) => app.request(`/api/bots/${who.botId}/messages`, {
  method: 'POST', headers: { cookie: who.cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });

const requests: any[] = [];
mock.method(llmClient(360_000).responses, 'create', async (body: any) => {
  requests.push(body);
  return (async function* () {
    yield { type: 'response.completed', response: { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Looked at the files.' }] }] } };
  })();
});
after(async () => { await settleAgentJobs(); mock.restoreAll(); db.close(); fs.rmSync(temp, { recursive: true, force: true }); });

test('U-1: an image is stored with a sniffed type, size, sha256 and a sanitized name', async () => {
  const { status, body } = await upload(owner, '../../etc/<shot>.png', PNG, 'text/plain');
  assert.equal(status, 201);
  assert.equal(body.upload.mimeType, 'image/png');
  assert.equal(body.upload.kind, 'image');
  assert.equal(body.upload.size, PNG.length);
  assert.match(body.upload.sha256, /^[a-f0-9]{64}$/);
  assert.equal(body.upload.filename, '_shot_.png');
  assert.equal(body.upload.status, 'pending');
  assert.ok(body.upload.expiresAt > Date.now() + 23 * 3600_000);
  assert.ok(fs.existsSync(path.join(uploadsDir(), body.upload.id)));
  const content = await app.request(body.upload.contentUrl, { headers: { cookie: owner.cookie } });
  assert.equal(content.status, 200);
  assert.equal(content.headers.get('content-type'), 'image/png');
  assert.equal(content.headers.get('x-content-type-options'), 'nosniff');
  assert.match(content.headers.get('content-security-policy') ?? '', /sandbox/);
  assert.match(content.headers.get('content-disposition') ?? '', /^inline/);
  assert.deepEqual(Buffer.from(await content.arrayBuffer()), PNG);
});

test('U-2: limits and blocked types answer with plain messages', async () => {
  const big = await upload(owner, 'big.txt', Buffer.alloc(20 * 1024 * 1024 + 1, 97));
  assert.equal(big.status, 413);
  assert.equal(big.body.error, 'This file is larger than 20 MB.');
  for (const [name, data] of [
    ['setup.exe', Buffer.from('MZ\x90\x00binary')],
    ['notes.txt', Buffer.from('MZ\x90\x00binary')],
    ['page.html', Buffer.from('<html><script>alert(1)</script></html>')],
    ['logo.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
    ['photo.png', Buffer.from('not really an image')],
    ['report.pdf', Buffer.from('plain text pretending to be a pdf')],
    ['binary.json', Buffer.from([0x7b, 0x00, 0x7d])],
  ] as const) {
    const result = await upload(owner, name, Buffer.from(data));
    assert.equal(result.status, 415, name);
    assert.equal(result.body.error, 'This file type is not supported.');
  }
  const empty = await upload(owner, 'empty.txt', Buffer.alloc(0));
  assert.equal(empty.status, 400);
});

test('U-3: another account gets 404 for every read, delete, upload target and message claim', async () => {
  const { body } = await upload(owner, 'private.txt', Buffer.from('owner only'));
  const id = body.upload.id;
  for (const url of [`/api/uploads/${id}`, `/api/uploads/${id}/content`, `/api/uploads/${id}/thumbnail`]) {
    assert.equal((await app.request(url, { headers: { cookie: stranger.cookie } })).status, 404, url);
  }
  assert.equal((await app.request(`/api/uploads/${id}`, { method: 'DELETE', headers: { cookie: stranger.cookie } })).status, 404);
  assert.equal((await upload(stranger, 'x.txt', Buffer.from('x'), 'text/plain', owner.botId)).status, 404);
  const claim = await send(stranger, { text: 'use this', attachments: [id] });
  assert.equal(claim.status, 404);
  assert.equal((await app.request(`/api/uploads/${id}`)).status, 401);
  // Still intact for its owner.
  assert.equal((await app.request(`/api/uploads/${id}`, { headers: { cookie: owner.cookie } })).status, 200);
});

test('U-4: unsent uploads expire and are swept; delete removes an unsent upload only', async () => {
  const { body } = await upload(owner, 'draft.md', Buffer.from('# Draft'));
  const id = body.upload.id;
  db.prepare('UPDATE chat_uploads SET expires_at=? WHERE id=?').run(Date.now() - 1, id);
  assert.equal((await app.request(`/api/uploads/${id}`, { headers: { cookie: owner.cookie } })).status, 404);
  assert.equal(sweepExpiredUploads(true), 1);
  assert.equal(fs.existsSync(path.join(uploadsDir(), id)), false);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chat_uploads WHERE id=?').get(id).n, 0);

  const second = (await upload(owner, 'remove-me.csv', Buffer.from('a,b\n1,2'))).body.upload.id;
  assert.equal((await app.request(`/api/uploads/${second}`, { method: 'DELETE', headers: { cookie: owner.cookie } })).status, 200);
  assert.equal(fs.existsSync(path.join(uploadsDir(), second)), false);
  assert.equal((await app.request(`/api/uploads/${second}`, { headers: { cookie: owner.cookie } })).status, 404);
});

test('U-5: a message with only attachments is saved in history and the job carries ids, not bytes', async () => {
  requests.length = 0;
  const image = (await upload(owner, 'mockup.png', PNG, 'image/png')).body.upload;
  const pdf = (await upload(owner, 'plan.pdf', fs.readFileSync(path.join(fixtures, 'plan.pdf')), 'application/pdf')).body.upload;
  const res = await send(owner, { attachments: [image.id, pdf.id], submissionId: 'attach-only-1' });
  assert.equal(res.status, 200);
  const receipt = await res.json() as any;
  assert.equal(receipt.row.body.text, '');
  assert.deepEqual(receipt.row.body.attachments.map((a: any) => [a.name, a.kind, a.mimeType]), [['mockup.png', 'image', 'image/png'], ['plan.pdf', 'file', 'application/pdf']]);
  const job = db.prepare('SELECT trigger FROM agent_jobs WHERE id=?').get(receipt.jobIds[0]) as { trigger: string };
  assert.deepEqual(JSON.parse(job.trigger).attachments, [image.id, pdf.id]);
  assert.ok(job.trigger.length < 500, 'the job holds references only');
  // Replaying the same submission returns the same receipt; reusing a sent upload is refused.
  assert.equal((await (await send(owner, { attachments: [image.id, pdf.id], submissionId: 'attach-only-1' })).json() as any).row.seq, receipt.row.seq);
  assert.equal((await send(owner, { text: 'again', attachments: [image.id] })).status, 409);
  assert.equal((await app.request(`/api/uploads/${image.id}`, { method: 'DELETE', headers: { cookie: owner.cookie } })).status, 409);
  await settleAgentJobs();

  const history = await (await app.request(`/api/bots/${owner.botId}/rows`, { headers: { cookie: owner.cookie } })).json() as any;
  const row = history.rows.find((r: any) => r.seq === receipt.row.seq);
  assert.deepEqual(row.body.attachments.map((a: any) => a.id), [image.id, pdf.id]);
  assert.equal((await app.request(`/api/uploads/${image.id}`, { headers: { cookie: owner.cookie } })).status, 200, 'sent uploads do not expire');
  assert.equal(db.prepare('SELECT expires_at FROM chat_uploads WHERE id=?').get(image.id).expires_at, null);

  // API path: the model request has the image as input_image and the PDF text with its filename.
  const request = requests.at(-1);
  const user = request.input.findLast((item: any) => item.role === 'user');
  const parts = user.content as any[];
  const imagePart = parts.find(p => p.type === 'input_image');
  assert.match(imagePart.image_url, /^data:image\/png;base64,/);
  const text = parts.filter(p => p.type === 'input_text').map(p => p.text).join('\n');
  assert.match(text, /Image 1: "mockup.png"/);
  assert.match(text, /Attached PDF "plan.pdf"/);
  assert.match(text, /Revenue target is 120 thousand dollars\./);
  assert.match(text, /saved on your computer at Library\/Uploads\//);
  // The agent's computer files (the Library) have both files.
  const listing = await computers.files.list(owner.user.id, owner.botId, 'Uploads', false);
  assert.deepEqual(listing.files.map(f => f.name.replace(/^[A-Za-z0-9_-]{6}-/, '')).sort(), ['mockup.png', 'plan.pdf']);
  assert.ok(listing.files.every(f => f.size > 0));
});

test('U-6: text messages without attachments behave as before; malformed ids are rejected', async () => {
  assert.equal((await send(owner, { text: '' })).status, 400);
  assert.equal((await send(owner, { text: 'hi', attachments: ['../../etc/passwd'] })).status, 400);
  assert.equal((await send(owner, { text: 'hi', attachments: 'upl_x' })).status, 400);
  const eleven = Array.from({ length: 11 }, (_, i) => `upl_aaaaaaaaaaa${i}`);
  assert.equal((await send(owner, { text: 'hi', attachments: eleven })).status, 400);
  const plain = await send(owner, { text: 'plain text' });
  assert.equal(plain.status, 200);
  assert.equal((await plain.json() as any).row.body.attachments, undefined);
  await settleAgentJobs();
});

test('U-7: images are downscaled under the CLI bridge limit and reach the CLI request as images', async () => {
  const large = largePng();
  assert.ok(large.length > 4 * 1024 * 1024, 'fixture image is large');
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await upload(owner, `large-${i}.png`, large, 'image/png')).body.upload.id);
  db.prepare(`UPDATE chat_uploads SET status='sent', expires_at=NULL WHERE id IN (${ids.map(() => '?').join(',')})`).run(...ids);
  const input = await attachmentInput(owner.user.id, owner.botId, ids, { library: false });
  assert.equal(input.imageCount, 3);
  const images = input.parts.filter(p => p.type === 'input_image');
  const bytes = images.reduce((n, p) => n + Buffer.from(p.image_url.split(',')[1], 'base64').length, 0);
  assert.ok(bytes <= IMAGE_BUDGET_BYTES, `images fit the budget (${bytes})`);
  const cli = prepareCliRequest({ input: [{ role: 'system', content: 'fixture' }, { role: 'user', content: input.parts }], tools: [] });
  assert.equal(cli.images.length, 3);
  assert.ok(cli.images.every(i => i.mediaType === 'image/png' || i.mediaType === 'image/jpeg'));
  assert.ok(Buffer.byteLength(JSON.stringify(cli)) < 8 * 1024 * 1024);
  assert.match(cli.prompt, /\[Attached image 1\]/);
  // A webp is converted for providers that only accept png or jpeg.
  const webp = path.join(temp, 'small.webp');
  execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=64x48', '-frames:v', '1', '-c:v', 'libwebp', '-y', webp]);
  const converted = await imageForModel(fs.readFileSync(webp), 'image/webp', 1024 * 1024);
  assert.equal(converted?.mimeType, 'image/png');
});

test('U-8: text extraction for pdf, docx, xlsx and text; unreadable files are reported plainly', async () => {
  const pdf = extractText('pdf', fs.readFileSync(path.join(fixtures, 'plan.pdf')));
  assert.ok(pdf.ok && /Quarterly plan\nRevenue target is 120 thousand dollars\.\nHire two engineers - résumé review starts Monday\./.test(pdf.text));
  // A simple PDF with an uncompressed content stream and a standard font.
  const content = 'BT /F1 12 Tf 72 712 Td (Hello \\(simple\\) PDF) Tj 0 -16 Td (Second line) Tj ET';
  const simple = Buffer.from(`%PDF-1.4\n1 0 obj << /Type /Page /Resources << /Font << /F1 2 0 R >> >> /Contents 3 0 R >> endobj\n2 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n3 0 obj << /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\ntrailer << >>\n%%EOF`);
  const simpleText = extractText('pdf', simple);
  assert.ok(simpleText.ok);
  assert.equal(simpleText.ok && simpleText.text, 'Hello (simple) PDF\nSecond line');
  const docx = extractText('docx', fs.readFileSync(path.join(fixtures, 'brief.docx')));
  assert.ok(docx.ok && docx.text === 'Launch brief\nShip the landing page & pricing\tby Friday');
  const xlsx = extractText('xlsx', fs.readFileSync(path.join(fixtures, 'budget.xlsx')));
  assert.ok(xlsx.ok && xlsx.text === 'Sheet: Budget\nItem,Cost\n"Hosting, monthly",42.5\nDomain,,12');
  const text = extractText('text', Buffer.from('﻿name,value\r\na,1\r\n'));
  assert.ok(text.ok && text.text === 'name,value\na,1');
  const long = extractText('text', Buffer.from('x'.repeat(70_000)));
  assert.ok(long.ok && long.truncated && long.text.length === 60_000);

  const broken = (await upload(owner, 'scan.pdf', Buffer.from('%PDF-1.4\n% scanned pages only\n%%EOF'))).body.upload.id;
  db.prepare("UPDATE chat_uploads SET status='sent', expires_at=NULL WHERE id=?").run(broken);
  const input = await attachmentInput(owner.user.id, owner.botId, [broken, 'upl_missingmissing'], { library: false });
  const note = input.parts[0].text as string;
  assert.match(note, /Attached PDF "scan.pdf" .* could not be read: it has no extractable text/);
  assert.match(note, /Do not guess its contents/);
  assert.match(note, /An attachment is no longer available/);
});

test('U-9: Library upload saves into the Bot files, keeps names unique and enforces the same rules', async () => {
  const post = (who: typeof owner, name: string, data: Buffer, folder = '', botId = who.botId) => {
    const form = new FormData();
    form.set('file', new File([new Uint8Array(data)], name));
    if (folder) form.set('path', folder);
    return app.request(`/api/uploads/library/${botId}`, { method: 'POST', headers: { cookie: who.cookie }, body: form });
  };
  const first = await post(owner, 'Brand guide.pdf', fs.readFileSync(path.join(fixtures, 'plan.pdf')));
  assert.equal(first.status, 201);
  assert.equal((await first.json() as any).file.name, 'Brand_guide.pdf');
  const second = await post(owner, 'Brand guide.pdf', fs.readFileSync(path.join(fixtures, 'plan.pdf')));
  assert.equal((await second.json() as any).file.name, 'Brand_guide-2.pdf');
  const nested = await post(owner, 'notes.md', Buffer.from('# Notes'), 'Uploads');
  assert.equal(nested.status, 201);
  const listing = await computers.files.list(owner.user.id, owner.botId, '', false);
  assert.ok(['Brand_guide.pdf', 'Brand_guide-2.pdf'].every(name => listing.files.some(f => f.name === name)));
  assert.equal(fs.readFileSync(path.join(process.env.FILES_DIR!, owner.botId, 'Uploads', 'notes.md'), 'utf8'), '# Notes');
  assert.equal((await post(owner, 'run.exe', Buffer.from('MZ\x90\x00'))).status, 415);
  assert.equal((await post(owner, 'x.md', Buffer.from('x'), 'Setup')).status, 400);
  assert.equal((await post(owner, 'x.md', Buffer.from('x'), '../other')).status, 400);
  assert.equal((await post(stranger, 'x.md', Buffer.from('x'), '', owner.botId)).status, 404);
});

test('U-10: per-user quota is enforced', async () => {
  db.prepare("INSERT INTO chat_uploads(id,user_id,bot_id,filename,mime_type,kind,size,sha256,status,created_at) VALUES ('upl_quotafiller0',?,?,'filler.txt','text/plain','text',?, 'x','sent',?)")
    .run(stranger.user.id, stranger.botId, 500 * 1024 * 1024, Date.now());
  const result = await upload(stranger, 'one-more.txt', Buffer.from('x'));
  assert.equal(result.status, 507);
  assert.match(result.body.error, /upload storage is full/);
});

test('U-11: a group message delivers its attachments to each responding Bot', async () => {
  const { createRoom } = await import('../server/src/agent/rooms.js');
  const second = createBot(owner.user.id, { name: 'Second fixture' });
  db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(Date.now(), second.id);
  const roomId = createRoom(owner.user.id, 'Design room', [owner.botId, second.id]);
  const room = { cookie: owner.cookie, botId: roomId };
  const image = (await upload(room, 'room-mockup.png', PNG, 'image/png')).body.upload;
  const note = (await upload(room, 'room-notes.md', Buffer.from('# Room notes\nUse the blue palette.'), 'text/markdown')).body.upload;
  requests.length = 0;
  const res = await send(room, { text: 'What do you think?', attachments: [image.id, note.id] });
  assert.equal(res.status, 200);
  const receipt = await res.json() as any;
  assert.equal(receipt.row.body.attachments.length, 2);
  assert.equal(receipt.jobIds.length, 2);
  for (const id of receipt.jobIds) {
    const trigger = JSON.parse((db.prepare('SELECT trigger FROM agent_jobs WHERE id=?').get(id) as { trigger: string }).trigger);
    assert.equal(trigger.roomId, roomId);
    assert.deepEqual(trigger.attachments, [image.id, note.id]);
    assert.match(trigger.text, /attached files \(room-mockup.png, room-notes.md\)/);
  }
  await settleAgentJobs();
  const withImages = requests.filter(body => JSON.stringify(body.input).includes('room-notes.md'));
  assert.equal(withImages.length, 2, 'both responders received the attachments');
  for (const body of withImages) {
    const user = body.input.findLast((item: any) => item.role === 'user');
    assert.ok(user.content.some((p: any) => p.type === 'input_image'));
    assert.match(user.content.map((p: any) => p.text ?? '').join('\n'), /Use the blue palette\./);
    // Group turns have no computer, so nothing is copied to a member's Library.
    assert.doesNotMatch(JSON.stringify(user.content), /saved on your computer/);
  }
});
