import assert from 'node:assert/strict';
import { after, beforeEach, mock, test } from 'node:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-'));
const KEY_1 = crypto.randomBytes(32).toString('base64');
const KEY_2 = crypto.randomBytes(32).toString('base64');
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', DEV_LOGIN: '1', SWARM_NO_SCHEDULER: '1',
  DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'), SESSION_SECRET: 'vault-fixture',
  COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: 'fixture', DIRECT_API_KEY: 'fixture', OPENROUTER_API_KEY: '',
  LLM_PROVIDER: 'direct', DIRECT_BASE_URL: 'http://127.0.0.1:1', INKBOX_TUNNEL: '0',
  VAULT_MASTER_KEY: KEY_1, VAULT_MASTER_KEY_ID: 'v1' });
delete process.env.VAULT_MASTER_KEYS_PREVIOUS;

// Capture server logs before the vault installs its console redaction on top.
const logs: string[] = [];
for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
  console[level] = (...args: unknown[]) => { logs.push(args.map(a => typeof a === 'string' ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })()).join(' ')); };
}

const { db } = await import('../server/src/db.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
const { api } = await import('../server/src/routes.js');
const { createBot } = await import('../server/src/bots.js');
const { listRows } = await import('../server/src/store.js');
const { enqueue, settleAgentJobs, resolveApproval } = await import('../server/src/agent/loop.js');
const { llmClient } = await import('../server/src/lib/llm.js');
const { hub } = await import('../server/src/lib/hub.js');
const { localProvider } = await import('../server/src/computers/local.js');
const { toolMap, executionPolicyFor, functionSchemas } = await import('../server/src/agent/tools.js');
const vaultCrypto = await import('../server/src/vault/crypto.js');
const vaultStore = await import('../server/src/vault/store.js');
const { resetVaultRateLimits, VAULT_LIMITS } = await import('../server/src/vault/rate-limit.js');
const { clearVaultSecrets, scrubVault, registerVaultSecret } = await import('../server/src/vault/redact.js');
const { resetVaultFillState, performVaultFill, scrubToolResult } = await import('../server/src/vault/fill.js');
const { originMatches, registrableDomain, normalizeSite } = await import('../server/src/vault/origin.js');
const { ComputerError } = await import('../server/src/computers/types.js');

const app = new Hono().route('/api', api);
const ORIGIN = 'http://localhost:5173';

async function signIn(email: string) {
  const login = await app.request('/api/auth/dev', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, name: 'Vault fixture' }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const { user } = await (await app.request('/api/auth/me', { headers: { cookie } })).json() as any;
  return { cookie, id: user.id as string };
}
const alice = await signIn('alice-vault@example.test');
const bob = await signIn('bob-vault@example.test');

function call(who: { cookie: string }, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  return app.request(`/api${url}`, { method, headers: { cookie: who.cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
}
async function create(who: { cookie: string }, item: Record<string, unknown>) {
  const res = await call(who, 'POST', '/vault/items', item);
  assert.equal(res.status, 201, await res.clone().text());
  return (await res.json() as any).item;
}

// A fake Bot browser that behaves like Playwright MCP: browser_type echoes the code it ran (including the text).
let pageOrigin = 'https://accounts.example.com';
const typed: string[] = [];
let failNextType = false;
const fakeScreen = {
  async screenshot() { return { image: '', mime: 'image/png', width: 1, height: 1 }; },
  async click() {}, async drag() {}, async scroll() {}, async key() {}, async openUrl() {},
  async type(text: string) { typed.push(text); },
  async browser(tool: string, args: any) {
    const text = (body: string) => ({ isError: false, content: [{ type: 'text' as const, text: body }] });
    if (tool === 'browser_evaluate') return text(`### Result\n"${pageOrigin}"\n### Ran Playwright code\nawait page.evaluate('() => window.location.origin');`);
    if (tool === 'browser_type') {
      if (failNextType) { failNextType = false; throw new Error(`Timeout typing "${args.text}" into ${args.target}`); }
      typed.push(args.text);
      return text(`### Ran Playwright code\n\`\`\`js\nawait page.getByRole('textbox', { name: '${args.element}' }).fill('${String(args.text).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}');\n\`\`\`\n### Page\n- Page URL: ${pageOrigin}/login`);
    }
    if (tool === 'browser_fill_form') {
      for (const field of args.fields) typed.push(field.value);
      return text(`### Ran Playwright code\n${args.fields.map((f: any) => `await page.fill('${f.target}', ${JSON.stringify(f.value)});`).join('\n')}`);
    }
    if (tool === 'browser_snapshot') return text(`### Page\n- Page URL: ${pageOrigin}/login\n### Snapshot\n- textbox "Email" [ref=e1]: ${typed.join(' | ')}\n- button "Sign in" [ref=e3]`);
    return text('ok');
  },
};
let screenError: Error | null = null;
mock.method(localProvider, 'screen', async () => { if (screenError) { const error = screenError; screenError = null; throw error; } return fakeScreen; });
mock.getter(localProvider, 'capabilities', () => ({ shell: false, browser: true }));

// Model requests are captured so the test can prove no secret reaches a provider payload.
const modelRequests: string[] = [];
let script: any[][] = [];
mock.method(llmClient(360_000).responses, 'create', async (body: any) => {
  modelRequests.push(JSON.stringify(body));
  const output = script.shift() ?? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }];
  return (async function* () { yield { type: 'response.completed', response: { output } }; })();
});

const sse: string[] = [];
hub.subscribe(alice.id, ev => sse.push(JSON.stringify(ev)));

function bot(userId: string) {
  const created = createBot(userId, { name: 'Vault Bot' });
  db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(Date.now(), created.id);
  return created.id as string;
}
const ctx = (userId: string, botId: string, toolCallId = `call_${crypto.randomBytes(4).toString('hex')}`) => ({ userId, botId, depth: 0, toolCallId, enqueueBotMessage() {} });
function approve(botId: string, callId: string, key: string) {
  db.prepare("INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at) VALUES(?,?,0,?,?,'allowed',?)").run(`apr_${crypto.randomBytes(6).toString('hex')}`, botId, callId, key, Date.now());
}

beforeEach(() => { resetVaultRateLimits(); resetVaultFillState(); pageOrigin = 'https://accounts.example.com'; failNextType = false; screenError = null; });
after(async () => { await settleAgentJobs(); mock.restoreAll(); db.close(); fs.rmSync(temp, { recursive: true, force: true }); });

// ---------- crypto ----------

test('envelope: field ciphertext is bound to user, item, field and revision; tampering fails', () => {
  const dek = crypto.randomBytes(32);
  const sealed = vaultCrypto.sealField(dek, 'usr_a', 'a'.repeat(24), 'password', 1, 'hunter2-secret');
  assert.match(sealed, /^vault1:/);
  assert.doesNotMatch(sealed, /hunter2/);
  assert.equal(vaultCrypto.openField(dek, 'usr_a', 'a'.repeat(24), 'password', 1, sealed), 'hunter2-secret');
  for (const [user, item, field, rev] of [['usr_b', 'a'.repeat(24), 'password', 1], ['usr_a', 'b'.repeat(24), 'password', 1], ['usr_a', 'a'.repeat(24), 'username', 1], ['usr_a', 'a'.repeat(24), 'password', 2]] as const) {
    assert.throws(() => vaultCrypto.openField(dek, user, item, field, rev, sealed), vaultCrypto.VaultIntegrityError);
  }
  const bytes = Buffer.from(sealed.slice(7), 'base64url'); bytes[bytes.length - 1] ^= 1;
  assert.throws(() => vaultCrypto.openField(dek, 'usr_a', 'a'.repeat(24), 'password', 1, `vault1:${bytes.toString('base64url')}`), vaultCrypto.VaultIntegrityError);
  assert.throws(() => vaultCrypto.openField(crypto.randomBytes(32), 'usr_a', 'a'.repeat(24), 'password', 1, sealed), vaultCrypto.VaultIntegrityError);
});

test('envelope: each user has a random DEK wrapped by the master key with its key id; no plaintext at rest', async () => {
  const item = await create(alice, { type: 'login', label: 'At rest', site: 'example.com', secrets: { username: 'rest@example.test', password: 'AtRest-Pa55word!' } });
  const keys = db.prepare('SELECT user_id,key_id,wrapped_dek FROM vault_keys WHERE user_id IN (?,?)').all(alice.id, bob.id) as any[];
  assert.equal(keys.find(k => k.user_id === alice.id).key_id, 'v1');
  const row = db.prepare('SELECT * FROM vault_items WHERE id=?').get(item.id) as any;
  assert.doesNotMatch(JSON.stringify(row), /AtRest-Pa55word|rest@example\.test/);
  assert.equal(row.username_hint, 're…@example.test');
  // Unwrapping alice's DEK as bob fails: the wrap AAD binds the user.
  const aliceKey = keys.find(k => k.user_id === alice.id);
  assert.throws(() => vaultCrypto.unwrapDek(bob.id, 'v1', aliceKey.wrapped_dek), vaultCrypto.VaultIntegrityError);
});

test('envelope: ciphertext swapped across users, items or fields, or rolled back, fails to open', async () => {
  const a = await create(alice, { type: 'login', label: 'Swap A', site: 'a.example', secrets: { username: 'swap-a', password: 'Swap-A-password' } });
  const a2 = await create(alice, { type: 'login', label: 'Swap A2', site: 'a.example', secrets: { username: 'swap-a2', password: 'Swap-A2-password' } });
  const b = await create(bob, { type: 'login', label: 'Swap B', site: 'b.example', secrets: { username: 'swap-b', password: 'Swap-B-password' } });
  const sealed = (id: string) => (db.prepare('SELECT sealed FROM vault_items WHERE id=?').get(id) as any).sealed;
  const original = sealed(b.id);
  // Cross user: bob's row now holds alice's ciphertext.
  db.prepare('UPDATE vault_items SET sealed=? WHERE id=?').run(sealed(a.id), b.id);
  assert.throws(() => vaultStore.revealItem(bob.id, b.id), vaultCrypto.VaultIntegrityError);
  const reveal = await call(bob, 'POST', `/vault/items/${b.id}/reveal`, {});
  assert.equal(reveal.status, 500);
  assert.doesNotMatch(await reveal.text(), /Swap-A-password/);
  db.prepare('UPDATE vault_items SET sealed=? WHERE id=?').run(original, b.id);
  // Cross item within one user.
  const a2Sealed = sealed(a2.id);
  db.prepare('UPDATE vault_items SET sealed=? WHERE id=?').run(sealed(a.id), a2.id);
  assert.throws(() => vaultStore.revealItem(alice.id, a2.id), vaultCrypto.VaultIntegrityError);
  db.prepare('UPDATE vault_items SET sealed=? WHERE id=?').run(a2Sealed, a2.id);
  // Cross field: the password ciphertext placed under username.
  const fields = JSON.parse(sealed(a.id));
  db.prepare('UPDATE vault_items SET sealed=? WHERE id=?').run(JSON.stringify({ username: fields.password, password: fields.password }), a.id);
  assert.throws(() => vaultStore.revealItem(alice.id, a.id), vaultCrypto.VaultIntegrityError);
  db.prepare('UPDATE vault_items SET sealed=? WHERE id=?').run(JSON.stringify(fields), a.id);
  // Rollback: an older revision's ciphertext no longer opens after an update.
  const before = sealed(a.id);
  assert.equal((await call(alice, 'PATCH', `/vault/items/${a.id}`, { secrets: { password: 'Swap-A-new-password' } })).status, 200);
  db.prepare('UPDATE vault_items SET sealed=? WHERE id=?').run(before, a.id);
  assert.throws(() => vaultStore.revealItem(alice.id, a.id), vaultCrypto.VaultIntegrityError);
  db.prepare('DELETE FROM vault_items WHERE id=?').run(a.id);
  assert.equal(vaultStore.revealItem(bob.id, b.id)!.password, 'Swap-B-password');
});

test('key rotation: previous keys still open, rotate rewraps DEKs, retired keys are not needed afterwards', async () => {
  const item = await create(alice, { type: 'login', label: 'Rotate', site: 'rotate.example', secrets: { username: 'rotate-user', password: 'Rotate-Pa55word' } });
  const carol = await signIn('carol-vault@example.test');
  const carolItem = await create(carol, { type: 'note', label: 'Carol note', secrets: { note: 'carol secret note' } });
  Object.assign(process.env, { VAULT_MASTER_KEY: KEY_2, VAULT_MASTER_KEY_ID: 'v2', VAULT_MASTER_KEYS_PREVIOUS: JSON.stringify({ v1: KEY_1 }) });
  try {
    // Lazy: reading carol's item rewraps her DEK.
    assert.equal(vaultStore.revealItem(carol.id, carolItem.id)!.note, 'carol secret note');
    assert.equal((db.prepare('SELECT key_id FROM vault_keys WHERE user_id=?').get(carol.id) as any).key_id, 'v2');
    const result = vaultStore.rotateVaultKeys();
    assert.equal(result.current, 'v2'); assert.equal(result.failed, 0); assert.ok(result.rewrapped >= 2);
    assert.equal((db.prepare("SELECT COUNT(*) n FROM vault_keys WHERE key_id<>'v2'").get() as any).n, 0);
    delete process.env.VAULT_MASTER_KEYS_PREVIOUS;
    assert.equal(vaultStore.revealItem(alice.id, item.id)!.password, 'Rotate-Pa55word');
    // A DEK still wrapped by an unknown key id fails closed.
    db.prepare("UPDATE vault_keys SET key_id='v0' WHERE user_id=?").run(carol.id);
    assert.throws(() => vaultStore.revealItem(carol.id, carolItem.id), vaultCrypto.VaultIntegrityError);
    db.prepare("UPDATE vault_keys SET key_id='v2' WHERE user_id=?").run(carol.id);
  } finally {
    // Rotate back so the rest of the suite runs on KEY_1.
    Object.assign(process.env, { VAULT_MASTER_KEY: KEY_1, VAULT_MASTER_KEY_ID: 'v1', VAULT_MASTER_KEYS_PREVIOUS: JSON.stringify({ v2: KEY_2 }) });
    vaultStore.rotateVaultKeys();
    delete process.env.VAULT_MASTER_KEYS_PREVIOUS;
  }
  assert.equal(vaultStore.revealItem(alice.id, item.id)!.password, 'Rotate-Pa55word');
});

test('no master key: every vault endpoint is a clear 503 and nothing is stored in plaintext', async () => {
  delete process.env.VAULT_MASTER_KEY;
  try {
    const status = await (await call(alice, 'GET', '/vault/status')).json() as any;
    assert.equal(status.configured, false);
    for (const [method, url, body] of [['GET', '/vault/items'], ['POST', '/vault/items', { type: 'login', label: 'x', site: 'x.example', secrets: { password: 'NoKey-password' } }], ['GET', '/vault/audit']] as const) {
      const res = await call(alice, method, url, body);
      assert.equal(res.status, 503);
      assert.deepEqual(await res.json(), { error: 'Vault is not configured', code: 'vault_unavailable' });
    }
    assert.equal((db.prepare("SELECT COUNT(*) n FROM vault_items WHERE sealed LIKE '%NoKey%'").get() as any).n, 0);
    const list = await toolMap.get('vault_list')!.impl({}, ctx(alice.id, bot(alice.id)));
    assert.match(String(list.output), /not configured/);
  } finally { process.env.VAULT_MASTER_KEY = KEY_1; }
  process.env.VAULT_MASTER_KEY = 'too-short';
  try { assert.equal((await call(alice, 'GET', '/vault/items')).status, 503); } finally { process.env.VAULT_MASTER_KEY = KEY_1; }
  assert.ok(!logs.some(line => line.includes('too-short')), 'a bad key value is never logged');
});

test('TOTP and password generator', () => {
  // RFC 6238 SHA1 test vector at T=59s.
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  assert.equal(vaultCrypto.totpCode(`otpauth://totp/x?secret=${secret}&digits=8`, 59_000), '94287082');
  assert.equal(vaultCrypto.totpCode(secret, 59_000), '287082');
  assert.throws(() => vaultCrypto.parseTotp('not base32 !!'), /Invalid TOTP/);
  const a = vaultCrypto.generatePassword(24), b = vaultCrypto.generatePassword(24);
  assert.equal(a.length, 24); assert.notEqual(a, b);
  assert.match(a, /[a-z]/); assert.match(a, /[A-Z]/); assert.match(a, /[0-9]/);
  assert.equal(vaultCrypto.generatePassword(4).length, 12);
});

test('origin matching uses the registrable domain and never downgrades the scheme', () => {
  assert.equal(normalizeSite('Example.com/login?x=1'), 'https://example.com');
  assert.equal(normalizeSite('javascript:alert(1)'), null);
  assert.equal(normalizeSite('https://user:pw@example.com'), null);
  assert.equal(registrableDomain('accounts.google.com'), 'google.com');
  assert.equal(registrableDomain('www.bbc.co.uk'), 'bbc.co.uk');
  assert.ok(originMatches('https://example.com', 'https://login.example.com'));
  assert.ok(!originMatches('https://example.com', 'http://example.com'));
  assert.ok(!originMatches('https://example.com', 'https://example.com.evil.test'));
  assert.ok(!originMatches('https://example.com', 'https://evil-example.com'));
  assert.ok(!originMatches('https://alice.github.io', 'https://mallory.github.io'));
  assert.ok(!originMatches('https://example.com', null));
});

// ---------- API security ----------

test('isolation: another user cannot list, read, reveal, edit, delete or fill an item and always gets 404', async () => {
  const item = await create(alice, { type: 'login', label: 'Alice bank', site: 'bank.example', approval: 'never', secrets: { username: 'alice-bank-user', password: 'Alice-Bank-Pa55!' } });
  const bobList = await (await call(bob, 'GET', '/vault/items')).json() as any;
  assert.ok(!bobList.items.some((i: any) => i.id === item.id));
  for (const [method, url, body] of [['GET', `/vault/items/${item.id}`], ['PATCH', `/vault/items/${item.id}`, { label: 'stolen' }], ['DELETE', `/vault/items/${item.id}`], ['POST', `/vault/items/${item.id}/reveal`, {}]] as const) {
    const res = await call(bob, method, url, body);
    assert.equal(res.status, 404, `${method} ${url}`);
    assert.doesNotMatch(await res.text(), /Alice|bank|Pa55/);
  }
  // Unknown ids look the same as other users' ids.
  assert.equal((await call(bob, 'POST', `/vault/items/${'0'.repeat(24)}/reveal`, {})).status, 404);
  assert.equal((await call(bob, 'PATCH', '/vault/items/not-an-id', { label: 'x' })).status, 404);
  const bobBot = bot(bob.id);
  pageOrigin = 'https://bank.example';
  const fill = await performVaultFill('vault_fill', { reference: `vault_${item.id}_password`, target: 'e2' }, ctx(bob.id, bobBot));
  assert.equal(fill.isError, true); assert.match(String(fill.output), /No vault item matches/);
  assert.equal(await executionPolicyFor(bob.id, 'vault_fill', { reference: `vault_${item.id}_password`, target: 'e2' }, bobBot).then(p => p.decision), 'allow');
  assert.ok(!typed.includes('Alice-Bank-Pa55!'));
  const bobTools = await toolMap.get('vault_list')!.impl({}, ctx(bob.id, bobBot));
  assert.doesNotMatch(String(bobTools.output), /Alice bank/);
  // Item ids are 96 random bits.
  assert.match(item.id, /^[a-f0-9]{24}$/);
  assert.equal(vaultStore.revealItem(alice.id, item.id)!.password, 'Alice-Bank-Pa55!');
});

test('CSRF and transport: cross-site and foreign-origin writes are refused; responses are no-store and never carry ciphertext', async () => {
  const body = { type: 'note', label: 'CSRF', secrets: { note: 'csrf note' } };
  assert.equal((await call(alice, 'POST', '/vault/items', body, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await call(alice, 'POST', '/vault/items', body, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await call(alice, 'GET', '/vault/items', undefined, { 'sec-fetch-site': 'cross-site' })).status, 403);
  const ok = await call(alice, 'POST', '/vault/items', body, { origin: ORIGIN });
  assert.equal(ok.status, 201);
  assert.match(ok.headers.get('cache-control') ?? '', /no-store/);
  const list = await call(alice, 'GET', '/vault/items');
  assert.match(list.headers.get('cache-control') ?? '', /no-store/);
  const text = await list.text();
  assert.doesNotMatch(text, /vault1:|sealed|wrapped|csrf note/);
  assert.equal((await app.request('/api/vault/items')).status, 401);
  // Strict validation: unknown fields and oversize values are refused without echoing them.
  const unknown = await call(alice, 'POST', '/vault/items', { ...body, owner: bob.id });
  assert.equal(unknown.status, 400);
  const long = await call(alice, 'POST', '/vault/items', { type: 'login', label: 'L', site: 'x.example', secrets: { password: 'P'.repeat(1025) } });
  assert.equal(long.status, 400); assert.doesNotMatch(await long.text(), /PPPP/);
  const huge = await call(alice, 'POST', '/vault/items', { type: 'note', label: 'L', secrets: { note: 'n'.repeat(40_000) } });
  assert.ok([400, 413].includes(huge.status));
});

test('reveal requires a recent sign-in and is audited', async () => {
  const item = await create(alice, { type: 'login', label: 'Reauth', site: 'reauth.example', secrets: { username: 'reauth-user', password: 'Reauth-Pa55word' } });
  const hash = crypto.createHash('sha256').update(decodeURIComponent(alice.cookie.split('=')[1])).digest('hex');
  db.prepare('UPDATE auth_sessions SET authenticated_at=? WHERE token=?').run(Date.now() - 30 * 60_000, hash);
  try {
    const stale = await call(alice, 'POST', `/vault/items/${item.id}/reveal`, {});
    assert.equal(stale.status, 401);
    assert.equal((await stale.json() as any).code, 'reauth_required');
    assert.equal((await call(alice, 'GET', `/vault/items/${item.id}/reveal`)).status, 405, 'reveal is POST only');
  } finally { db.prepare('UPDATE auth_sessions SET authenticated_at=? WHERE token=?').run(Date.now(), hash); }
  const fresh = await call(alice, 'POST', `/vault/items/${item.id}/reveal`, {});
  assert.equal(fresh.status, 200);
  assert.equal((await fresh.json() as any).secrets.password, 'Reauth-Pa55word');
  const audit = await (await call(alice, 'GET', '/vault/audit')).json() as any;
  assert.ok(audit.entries.some((e: any) => e.itemId === item.id && e.action === 'reveal'));
  assert.ok(audit.entries.some((e: any) => e.itemId === item.id && e.action === 'create'));
});

test('injection: SQL and XSS payloads are stored and returned as inert data', async () => {
  const sql = "x'); DROP TABLE vault_items; --";
  const xss = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
  const item = await create(alice, { type: 'login', label: `${sql} ${xss}`, site: "inject.example/'OR'1'='1", secrets: { username: `${xss}@example.test`, password: `${sql}Pa55` } });
  const note = await create(alice, { type: 'note', label: xss, secrets: { note: `${sql}\n${xss}` } });
  assert.equal(item.label, `${sql} ${xss}`);
  assert.equal(item.site, 'https://inject.example');
  const list = await (await call(alice, 'GET', '/vault/items')).json() as any;
  assert.ok(list.items.some((i: any) => i.label === `${sql} ${xss}`));
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name='vault_items'").get(), 'table survives');
  assert.equal(vaultStore.revealItem(alice.id, note.id)!.note, `${sql}\n${xss}`);
  assert.equal(vaultStore.revealItem(alice.id, item.id)!.username, `${xss}@example.test`);
  assert.equal(list.items.find((i: any) => i.id === item.id).usernameHint, `<i…@example.test`);
  for (const site of ['javascript:alert(1)', 'data:text/html,<script>', 'https://x.example/ <script>']) {
    assert.equal((await call(alice, 'POST', '/vault/items', { type: 'login', label: 'bad', site, secrets: { password: 'Bad-site-pass' } })).status, 400);
  }
  // Ids are validated before any query; SQL in an id is a plain 404.
  assert.equal((await call(alice, 'DELETE', `/vault/items/${encodeURIComponent("' OR 1=1 --")}`)).status, 404);
  assert.ok((await (await call(alice, 'GET', '/vault/items')).json() as any).items.length > 1);
});

test('rate limits: list, create, write and reveal are limited per user and answer 429 with Retry-After', async () => {
  const item = await create(alice, { type: 'note', label: 'Limits', secrets: { note: 'limits' } });
  resetVaultRateLimits();
  for (let i = 0; i < VAULT_LIMITS.reveal.user; i++) assert.equal((await call(alice, 'POST', `/vault/items/${item.id}/reveal`, {})).status, 200);
  const blocked = await call(alice, 'POST', `/vault/items/${item.id}/reveal`, {});
  assert.equal(blocked.status, 429); assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  // Another user is not affected by alice's per-user limit (IP limits are higher).
  const bobItem = await create(bob, { type: 'note', label: 'Bob limits', secrets: { note: 'bob' } });
  assert.equal((await call(bob, 'POST', `/vault/items/${bobItem.id}/reveal`, {})).status, 200);
  resetVaultRateLimits();
  for (let i = 0; i < VAULT_LIMITS.create.user; i++) await create(alice, { type: 'note', label: `n${i}`, secrets: { note: 'x' } });
  assert.equal((await call(alice, 'POST', '/vault/items', { type: 'note', label: 'over', secrets: { note: 'x' } })).status, 429);
  resetVaultRateLimits();
  for (let i = 0; i < VAULT_LIMITS.list.user; i++) await call(alice, 'GET', '/vault/items');
  assert.equal((await call(alice, 'GET', '/vault/items')).status, 429);
  resetVaultRateLimits();
  // Per IP: many users behind one address share the IP budget.
  for (let i = 0; i < VAULT_LIMITS.reveal.ip; i++) await call(i % 2 ? bob : alice, 'POST', `/vault/items/${i % 2 ? bobItem.id : item.id}/reveal`, {});
  const carol = await signIn('carol-limit@example.test');
  assert.equal((await call(carol, 'POST', `/vault/items/${item.id}/reveal`, {})).status, 429);
  resetVaultRateLimits();
  // Agent fills are limited per user.
  const fillBot = bot(alice.id);
  for (let i = 0; i < VAULT_LIMITS.fill.user; i++) await performVaultFill('vault_fill', { reference: `vault_${'f'.repeat(24)}_password` }, ctx(alice.id, fillBot));
  assert.match(String((await performVaultFill('vault_fill', { reference: `vault_${'f'.repeat(24)}_password` }, ctx(alice.id, fillBot))).output), /Too many vault fills/);
  resetVaultRateLimits();
  db.prepare("DELETE FROM vault_items WHERE user_id=? AND type='note' AND label LIKE 'n%'").run(alice.id);
});

// ---------- agent use by reference ----------

test('reference only: vault_list and tool schemas never expose secrets', async () => {
  const id = bot(alice.id);
  const item = await create(alice, { type: 'login', label: 'Ref only', site: 'refonly.example', secrets: { username: 'refonly-person@example.test', password: 'RefOnly-Pa55word', totp: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' } });
  const card = await create(alice, { type: 'card', label: 'Visa', secrets: { name: 'Alice Example', number: '4111 1111 1111 1111', expiry: '12/29', cvc: '123' } });
  const out = String((await toolMap.get('vault_list')!.impl({}, ctx(alice.id, id))).output);
  assert.match(out, new RegExp(`vault_${item.id}_password`));
  assert.match(out, new RegExp(`vault_${item.id}_totp`));
  assert.match(out, /re…@example\.test/);
  assert.match(out, new RegExp(`vault_${card.id}_number`));
  for (const secret of ['RefOnly-Pa55word', 'refonly-person', 'GEZDGNBV', '4111 1111', '4111111111111111', 'Alice Example', '"123"']) assert.ok(!out.includes(secret), secret);
  const names = functionSchemas(id).map((t: any) => t.name);
  for (const name of ['vault_list', 'vault_fill', 'vault_request_login']) assert.ok(names.includes(name));
  assert.equal(card.last4, '1111');
  assert.equal(card.approval, 'always');
});

test('approvals: cards always ask; logins follow the item setting; another origin asks; execution re-checks', async () => {
  const id = bot(alice.id);
  const login = await create(alice, { type: 'login', label: 'Shop', site: 'https://shop.example', approval: 'never', secrets: { username: 'shopper-name', password: 'Shop-Pa55word!' } });
  const session = await create(alice, { type: 'login', label: 'Mail', site: 'mail.example', approval: 'session', secrets: { username: 'mailer-name', password: 'Mail-Pa55word!' } });
  const card = await create(alice, { type: 'card', label: 'Card', secrets: { number: '5555555555554444', expiry: '01/30', cvc: '987' } });

  pageOrigin = 'https://www.shop.example';
  assert.equal((await executionPolicyFor(alice.id, 'browser_type', { target: 'e2', text: `vault_${login.id}_password` }, id)).decision, 'allow');
  const ok = await toolMap.get('browser_type')!.impl({ target: 'e2', element: 'Password', text: `vault_${login.id}_password` }, ctx(alice.id, id));
  assert.equal(ok.output, `filled vault_${login.id}_password`);
  assert.equal(typed.at(-1), 'Shop-Pa55word!');

  // Phishing page: asks, and refuses without approval.
  pageOrigin = 'https://shop.example.evil.test';
  const phish = await executionPolicyFor(alice.id, 'browser_type', { target: 'e2', text: `vault_${login.id}_password` }, id);
  assert.equal(phish.decision, 'ask');
  assert.equal(phish.key, `vault:${login.id}@https://shop.example.evil.test`);
  assert.match(phish.title, /not the saved site/);
  const refusedCall = ctx(alice.id, id);
  const denied = await toolMap.get('browser_type')!.impl({ target: 'e2', text: `vault_${login.id}_password` }, refusedCall);
  assert.equal(denied.isError, true); assert.match(String(denied.output), /not the saved site/);
  // Approved for that origin: fills. Approval for one origin does not carry to another page.
  approve(id, refusedCall.toolCallId, phish.key);
  assert.equal((await toolMap.get('browser_type')!.impl({ target: 'e2', text: `vault_${login.id}_password` }, refusedCall)).output, `filled vault_${login.id}_password`);
  pageOrigin = 'https://other.evil.test';
  const moved = await toolMap.get('browser_type')!.impl({ target: 'e2', text: `vault_${login.id}_password` }, refusedCall);
  assert.match(String(moved.output), /page changed after the user approved/);

  // Cards always ask, even with no origin to compare.
  pageOrigin = 'https://checkout.example';
  const cardPolicy = await executionPolicyFor(alice.id, 'browser_fill_form', { fields: [{ target: 'e5', name: 'Card', type: 'textbox', value: `vault_${card.id}_number` }] }, id);
  assert.equal(cardPolicy.decision, 'ask');
  const cardCall = ctx(alice.id, id);
  assert.equal((await performVaultFill('browser_fill_form', { fields: [{ target: 'e5', name: 'Card', type: 'textbox', value: `vault_${card.id}_number` }] }, cardCall)).isError, true);
  approve(id, cardCall.toolCallId, cardPolicy.key);
  assert.equal((await performVaultFill('browser_fill_form', { fields: [{ target: 'e5', name: 'Card', type: 'textbox', value: `vault_${card.id}_number` }, { target: 'e6', name: 'CVC', type: 'textbox', value: `vault_${card.id}_cvc` }] }, cardCall)).output, `filled vault_${card.id}_number, vault_${card.id}_cvc`);
  assert.deepEqual(typed.slice(-2), ['5555555555554444', '987']);
  // Short values (a CVC) are scrubbed from that Bot's later results, and the card number everywhere.
  const later = scrubToolResult({ output: '- textbox "CVC": 987\n- textbox "Number": 5555555555554444' }, id);
  assert.equal(later.output, `- textbox "CVC": [vault_${card.id}_cvc]\n- textbox "Number": [vault_${card.id}_number]`);
  assert.equal(scrubToolResult({ output: 'order 987' }, bot(alice.id)).output, 'order 987', 'other Bots are unaffected by short values');

  // Once per session: first use asks, later uses on the same origin do not.
  pageOrigin = 'https://mail.example';
  const first = await executionPolicyFor(alice.id, 'vault_fill', { reference: `vault_${session.id}_password`, target: 'e2' }, id);
  assert.equal(first.decision, 'ask');
  const firstCall = ctx(alice.id, id);
  approve(id, firstCall.toolCallId, first.key);
  assert.equal((await performVaultFill('vault_fill', { reference: `vault_${session.id}_password`, target: 'e2' }, firstCall)).isError, undefined);
  assert.equal((await executionPolicyFor(alice.id, 'vault_fill', { reference: `vault_${session.id}_password`, target: 'e2' }, id)).decision, 'allow');
  assert.equal((await performVaultFill('vault_fill', { reference: `vault_${session.id}_username`, target: 'e1' }, ctx(alice.id, id))).output, `filled vault_${session.id}_username`);

  // Typing on the computer (no verifiable page) always asks for a login.
  assert.equal((await executionPolicyFor(alice.id, 'computer_type', { text: `vault_${login.id}_password` }, id)).decision, 'ask');
  // References must be the whole value.
  const mixed = await toolMap.get('browser_type')!.impl({ target: 'e2', text: `pre vault_${login.id}_password` }, ctx(alice.id, id));
  assert.match(String(mixed.output), /entire text/);
  // "Always allow" on a vault approval is only a one-time allow; deny is audited.
  const apId = `apr_${crypto.randomBytes(6).toString('hex')}`;
  db.prepare("INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at) VALUES(?,?,0,'call_x',?,'pending',?)").run(apId, id, phish.key, Date.now());
  assert.equal(resolveApproval(alice.id, apId, 'always'), 'allowed');
  assert.equal((db.prepare("SELECT COUNT(*) n FROM policies WHERE tool LIKE 'vault:%'").get() as any).n, 0);
  const apDeny = `apr_${crypto.randomBytes(6).toString('hex')}`;
  db.prepare("INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at) VALUES(?,?,0,'call_y',?,'pending',?)").run(apDeny, id, phish.key, Date.now());
  resolveApproval(alice.id, apDeny, 'deny');
  await settleAgentJobs();
  const audit = await (await call(alice, 'GET', '/vault/audit')).json() as any;
  assert.ok(audit.entries.some((e: any) => e.itemId === login.id && e.action === 'denied' && e.origin === 'https://shop.example.evil.test'));
  assert.ok(audit.entries.some((e: any) => e.itemId === login.id && e.action === 'fill' && e.botId === id && e.botName === 'Vault Bot'));
  // After a fill, browser_evaluate is blocked so a page script cannot read the value back.
  assert.match(String((await toolMap.get('browser_evaluate')!.impl({ function: '() => document.querySelector("input").value' }, ctx(alice.id, id))).output), /unavailable for 10 minutes/);
});

test('redaction: a filled password never appears in tool results, transcript rows, history, SSE, logs or model requests', async () => {
  const id = bot(alice.id);
  const PASSWORD = "Sup3r'Secret\"Pa55&<word>";
  const USERNAME = 'redaction-person@example.test';
  const item = await create(alice, { type: 'login', label: 'Redaction', site: 'accounts.example.com', approval: 'never', secrets: { username: USERNAME, password: PASSWORD } });
  pageOrigin = 'https://accounts.example.com';
  modelRequests.length = 0; sse.length = 0; logs.length = 0;
  script = [
    [{ type: 'function_call', call_id: 'call_fill', name: 'browser_fill_form', arguments: JSON.stringify({ fields: [
      { target: 'e1', name: 'Email', type: 'textbox', value: `vault_${item.id}_username` },
      { target: 'e2', name: 'Password', type: 'textbox', value: `vault_${item.id}_password` }] }) }],
    [{ type: 'function_call', call_id: 'call_type', name: 'browser_type', arguments: JSON.stringify({ target: 'e2', element: 'Password', text: `vault_${item.id}_password` }) }],
    [{ type: 'function_call', call_id: 'call_snap', name: 'browser_snapshot', arguments: '{}' }],
    [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Signed in.' }] }],
  ];
  enqueue(id, { type: 'user', text: 'Sign in to accounts.example.com with my saved login.' });
  await settleAgentJobs();
  assert.ok(typed.includes(PASSWORD) && typed.includes(USERNAME), 'the real values reached the browser');
  console.error('debug', { leaked: PASSWORD }, `user ${USERNAME}`);
  const rows = JSON.stringify(listRows(id));
  const history = JSON.stringify(db.prepare('SELECT item FROM llm_items WHERE bot_id=?').all(id));
  const variants = [PASSWORD, JSON.stringify(PASSWORD).slice(1, -1), PASSWORD.replace(/'/g, "\\'"), USERNAME, 'Sup3r'];
  for (const [where, text] of [['rows', rows], ['history', history], ['model requests', modelRequests.join('\n')], ['sse', sse.join('\n')], ['logs', logs.join('\n')]] as const) {
    for (const value of variants) assert.ok(!text.includes(value), `${where} contains ${value}`);
  }
  assert.ok(modelRequests.length >= 4);
  assert.match(history, new RegExp(`filled vault_${item.id}_username, vault_${item.id}_password`));
  assert.match(modelRequests.join('\n'), new RegExp(`vault_${item.id}_password`), 'the model sees references only');
  assert.match(rows, /Signed in\./);
  const audit = db.prepare("SELECT COUNT(*) n FROM vault_audit WHERE item_id=? AND action='fill'").get(item.id) as any;
  assert.equal(audit.n, 2);
});

test('redaction: error messages from a failed fill never include the value; the redactor scrubs escaped forms', async () => {
  const id = bot(alice.id);
  const item = await create(alice, { type: 'login', label: 'Errors', site: 'accounts.example.com', approval: 'never', secrets: { username: 'err-user', password: 'Err0r-Pa55word' } });
  failNextType = true;
  const result = await toolMap.get('browser_type')!.impl({ target: 'e9', text: `vault_${item.id}_password` }, ctx(alice.id, id));
  assert.equal(result.isError, true);
  assert.match(String(result.output), /Fill failed/);
  assert.doesNotMatch(String(result.output), /Err0r-Pa55word/);
  clearVaultSecrets();
  registerVaultSecret("a'b\"c<d>&e-long", 'vault_x_password');
  const scrubbed = scrubVault(`raw a'b"c<d>&e-long json ${JSON.stringify("a'b\"c<d>&e-long")} js 'a\\'b"c<d>&e-long' url ${encodeURIComponent("a'b\"c<d>&e-long")}`);
  assert.doesNotMatch(scrubbed, /c<d>|c%3Cd|c\\"c/);
  assert.match(scrubbed, /\[vault_x_password\]/);
});

test('secure chat form: the agent shows a form card, the browser posts to the vault, and only references return', async () => {
  const id = bot(alice.id);
  const result = await toolMap.get('vault_request_login')!.impl({ site: 'https://portal.example', label: 'Portal', reason: 'To download invoices' }, ctx(alice.id, id));
  assert.equal(result.endTurn, true);
  const card = listRows(id).find(r => r.body.type === 'card' && (r.body as any).card === 'vault')!;
  const body = card.body as any;
  assert.equal(body.status, 'pending'); assert.equal(body.site, 'https://portal.example');
  // Bob cannot answer alice's form.
  const foreign = await call(bob, 'POST', '/vault/items', { type: 'login', label: 'Portal', site: 'portal.example', secrets: { password: 'Bob-tries-this' }, request: { botId: id, seq: card.seq, requestId: body.requestId } });
  assert.equal(foreign.status, 409);
  script = [[{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Thanks, continuing.' }] }]];
  modelRequests.length = 0;
  const saved = await call(alice, 'POST', '/vault/items', { type: 'login', label: 'Portal', site: 'portal.example', secrets: { username: 'portal-person', password: 'Portal-Pa55word' }, request: { botId: id, seq: card.seq, requestId: body.requestId } }, { origin: ORIGIN });
  assert.equal(saved.status, 201);
  const item = (await saved.json() as any).item;
  await settleAgentJobs();
  const updated = listRows(id).find(r => r.seq === card.seq)!.body as any;
  assert.equal(updated.status, 'saved'); assert.equal(updated.itemId, item.id);
  const everything = JSON.stringify(listRows(id)) + modelRequests.join('\n');
  assert.doesNotMatch(everything, /Portal-Pa55word|portal-person/);
  assert.match(modelRequests.join('\n'), new RegExp(`vault_${item.id}_password`));
  // The request can be used only once.
  assert.equal((await call(alice, 'POST', '/vault/requests/dismiss', { botId: id, seq: card.seq, requestId: body.requestId })).status, 409);
});

// ---------- follow-ups: route fallback and audit completeness ----------

test('route fallback: unmatched vault paths are JSON 404 and wrong methods are JSON 405 with Allow, never HTML', async () => {
  // Mirror the production app: /api routes first, then the web app's catch-all HTML fallback.
  const withSpa = new Hono().route('/api', api).get('*', c => c.html('<!doctype html><title>Swarm</title>'));
  const item = await create(alice, { type: 'note', label: 'Routes', secrets: { note: 'route note' } });
  const request = (method: string, url: string, body?: unknown) => withSpa.request(`/api${url}`, { method, headers: { cookie: alice.cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const expectJson = async (res: Response, status: number, error: string, where: string) => {
    assert.equal(res.status, status, where);
    assert.match(res.headers.get('content-type') ?? '', /^application\/json/, where);
    assert.match(res.headers.get('cache-control') ?? '', /no-store/, where);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', where);
    assert.deepEqual(await res.json(), { error }, where);
  };
  for (const url of ['/vault', '/vault/', '/vault/does-not-exist', '/vault/items/', `/vault/items/${item.id}/reveal/extra`, '/vault/audit/1', '/vault/requests', '/vault/status/x']) {
    await expectJson(await request('GET', url), 404, 'Not found.', `GET ${url}`);
  }
  await expectJson(await request('POST', '/vault/nope', {}), 404, 'Not found.', 'POST unknown');
  const wrong: [string, string, string][] = [
    ['GET', `/vault/items/${item.id}/reveal`, 'POST'],
    ['PUT', '/vault/status', 'GET'],
    ['DELETE', '/vault/items', 'GET, POST'],
    ['POST', `/vault/items/${item.id}`, 'GET, PATCH, DELETE'],
    ['PATCH', '/vault/audit', 'GET'],
    ['GET', '/vault/requests/dismiss', 'POST'],
  ];
  for (const [method, url, allow] of wrong) {
    const res = await request(method, url, method === 'GET' ? undefined : {});
    assert.equal(res.headers.get('allow'), allow, `${method} ${url}`);
    await expectJson(res, 405, 'Method not allowed.', `${method} ${url}`);
  }
  // Known routes still work, and other /api paths keep the existing fallback.
  assert.equal((await request('GET', '/vault/items')).status, 200);
  assert.equal((await request('POST', `/vault/items/${item.id}/reveal`, {})).status, 200);
  const other = await request('GET', '/not-a-vault-route');
  assert.equal(other.status, 200); assert.match(other.headers.get('content-type') ?? '', /text\/html/);
  // A signed-out caller still gets the session error, not HTML.
  assert.equal((await withSpa.request('/api/vault/does-not-exist')).status, 401);
});

test('audit: failed, blocked and denied fills are recorded with item, Bot and origin and never the value', async () => {
  const id = bot(alice.id);
  const SECRET = 'Audit-Pa55word-zq';
  const since = Date.now() - 1;
  const login = await create(alice, { type: 'login', label: 'Audit login', site: 'audit.example', approval: 'never', secrets: { username: 'audit-person@example.test', password: SECRET } });
  const card = await create(alice, { type: 'card', label: 'Audit card', secrets: { number: '4000056655665556', expiry: '04/32', cvc: '246' } });
  const rows = () => db.prepare('SELECT * FROM vault_audit WHERE user_id=? AND created_at>=? AND item_id IN (?,?) ORDER BY id').all(alice.id, since, login.id, card.id) as any[];

  // Approved card fill, then the computer is unreachable.
  pageOrigin = 'https://checkout.example';
  const failedCall = ctx(alice.id, id);
  approve(id, failedCall.toolCallId, `vault:${card.id}@https://checkout.example`);
  screenError = new ComputerError("Your PC isn't connected. Open the companion and try again.", 409);
  const unreachable = await performVaultFill('vault_fill', { reference: `vault_${card.id}_number`, target: 'e5' }, failedCall);
  assert.equal(unreachable.isError, true); assert.match(String(unreachable.output), /isn't connected/);

  // Approved card fill whose browser action fails on the page.
  const typeFailCall = ctx(alice.id, id);
  approve(id, typeFailCall.toolCallId, `vault:${card.id}@https://checkout.example`);
  failNextType = true;
  const broken = await performVaultFill('vault_fill', { reference: `vault_${card.id}_number`, target: 'e5' }, typeFailCall);
  assert.equal(broken.isError, true); assert.doesNotMatch(String(broken.output), /4000056655665556/);

  // Origin check: a lookalike page with no approval, and a page that changed after approval.
  pageOrigin = 'https://audit.example.evil.test';
  const blocked = await performVaultFill('vault_fill', { reference: `vault_${login.id}_password`, target: 'e2' }, ctx(alice.id, id));
  assert.match(String(blocked.output), /not the saved site/);
  const movedCall = ctx(alice.id, id);
  approve(id, movedCall.toolCallId, `vault:${login.id}@https://audit.example.evil.test`);
  pageOrigin = 'https://elsewhere.evil.test';
  assert.match(String((await performVaultFill('vault_fill', { reference: `vault_${login.id}_password`, target: 'e2' }, movedCall)).output), /page changed/);

  // The user declines the approval card.
  const policy = await executionPolicyFor(alice.id, 'vault_fill', { reference: `vault_${login.id}_password`, target: 'e2' }, id);
  assert.equal(policy.decision, 'ask');
  const apId = `apr_${crypto.randomBytes(6).toString('hex')}`;
  db.prepare("INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at) VALUES(?,?,0,'call_audit',?,'pending',?)").run(apId, id, policy.key, Date.now());
  assert.equal(resolveApproval(alice.id, apId, 'deny'), 'denied');
  await settleAgentJobs();

  // A successful fill on the saved site, for contrast.
  pageOrigin = 'https://login.audit.example';
  assert.equal((await performVaultFill('vault_fill', { reference: `vault_${login.id}_password`, target: 'e2' }, ctx(alice.id, id))).isError, undefined);

  const got = rows().map(row => ({ action: row.action, item: row.item_id, bot: row.bot_id, origin: row.origin }));
  assert.deepEqual(got, [
    { action: 'create', item: login.id, bot: null, origin: null },
    { action: 'create', item: card.id, bot: null, origin: null },
    { action: 'fill_failed', item: card.id, bot: id, origin: null },
    { action: 'fill_failed', item: card.id, bot: id, origin: 'https://checkout.example' },
    { action: 'fill_blocked', item: login.id, bot: id, origin: 'https://audit.example.evil.test' },
    { action: 'fill_blocked', item: login.id, bot: id, origin: 'https://elsewhere.evil.test' },
    { action: 'denied', item: login.id, bot: id, origin: 'https://elsewhere.evil.test' },
    { action: 'fill', item: login.id, bot: id, origin: 'https://login.audit.example' },
  ]);
  const everything = JSON.stringify(db.prepare('SELECT * FROM vault_audit').all());
  for (const secret of [SECRET, 'audit-person', '4000056655665556', '5556"', '"246"', '04/32']) assert.ok(!everything.includes(secret), `audit holds ${secret}`);
  const api = await (await call(alice, 'GET', '/vault/audit')).json() as any;
  for (const action of ['fill_failed', 'fill_blocked', 'denied']) {
    const entry = api.entries.find((e: any) => e.action === action && (e.itemId === login.id || e.itemId === card.id));
    assert.ok(entry, action); assert.equal(entry.botId, id); assert.equal(entry.botName, 'Vault Bot');
  }
});

test('audit migration: a table from the first release is rebuilt to accept the new actions and keeps its rows', () => {
  const kept = db.prepare('SELECT COUNT(*) n, MAX(id) m FROM vault_audit').get() as any;
  db.transaction(() => {
    db.exec(`CREATE TABLE vault_audit_old (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, item_id TEXT, item_label TEXT,
      action TEXT NOT NULL CHECK(action IN ('create','update','delete','reveal','fill','denied')), origin TEXT, bot_id TEXT, created_at INTEGER NOT NULL);
      INSERT INTO vault_audit_old SELECT * FROM vault_audit WHERE action IN ('create','update','delete','reveal','fill','denied');
      DROP TABLE vault_audit; ALTER TABLE vault_audit_old RENAME TO vault_audit;`);
  })();
  const before = db.prepare('SELECT COUNT(*) n FROM vault_audit').get() as any;
  assert.throws(() => vaultStore.audit(alice.id, null, 'x', 'fill_failed'), /CHECK constraint/);
  vaultStore.migrateVaultAudit();
  vaultStore.migrateVaultAudit(); // idempotent
  assert.equal((db.prepare('SELECT COUNT(*) n FROM vault_audit').get() as any).n, before.n);
  vaultStore.audit(alice.id, null, 'Migrated', 'fill_blocked', 'https://x.example', null);
  assert.ok((db.prepare("SELECT MAX(id) m FROM vault_audit").get() as any).m > 0);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='vault_audit_user'").get());
  assert.ok(kept.n >= before.n);
});

for (const name of ['vault_fill', 'browser_type', 'browser_fill_form', 'computer_type']) test(`${name}: failure after typing preserves outcome uncertainty; pre-dispatch refusal does not`, async t => {
  const id = bot(alice.id), secret = 'Outcome-fixture-private-value';
  const item = await create(alice, { type: 'login', label: 'Outcome fixture', site: 'accounts.example.com', approval: 'never', secrets: { password: secret } });
  const reference = `vault_${item.id}_password`, context = ctx(alice.id, id);
  const args = name === 'vault_fill' ? { reference, target: 'e2', submit: true }
    : name === 'browser_fill_form' ? { fields: [{ target: 'e2', name: 'Password', type: 'textbox', value: reference }] }
    : { text: reference, target: 'e2', submit: true };
  if (name === 'computer_type') approve(id, context.toolCallId, `vault:${item.id}@unknown`);
  let writes = 0;
  const browser = fakeScreen.browser.bind(fakeScreen);
  t.mock.method(fakeScreen, 'browser', async (tool, input) => {
    if (tool === 'browser_evaluate') return browser(tool, input);
    writes++; return { isError: true, content: [{ type: 'text' as const, text: `Lost acknowledgement after filling ${secret}` }] };
  });
  t.mock.method(fakeScreen, 'type', async () => { writes++; throw new Error(`Lost acknowledgement after typing ${secret}`); });
  const result = await performVaultFill(name, args, context);
  assert.equal(writes, 1); assert.equal(result.isError, true); assert.equal(result.outcomeUnknown, true);
  assert.ok(!JSON.stringify(result).includes(secret));
  screenError = new ComputerError('Computer unavailable before any typing', 409);
  const refused = await performVaultFill(name, args, context);
  assert.equal(refused.isError, true); assert.notEqual(refused.outcomeUnknown, true); assert.equal(writes, 1);
});
