import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detailText, computerActions, summarizeRun, toolReason } from '../server/src/activity/details.js';
import { redactText, redactValue } from '../server/src/activity/redact.js';
import type { ActivityEvent } from '../server/src/activity/types.js';

const secret = 'synthetic credential with spaces';
test('full detail text and clipboard payload redact structured and free-text secrets', () => {
  const value = { password: secret, api_key: secret, headers: { cookie: `sid=${secret}; other=private`, Authorization: `Bearer ${'x'.repeat(25)}` }, url: `https://example.test/?token=private`, nested: { output: `password="${secret}"` } };
  for (const input of [value, JSON.stringify(value), JSON.stringify(value, null, 2), `password="${secret}"`, `Cookie: sid=${secret}; other=private`, `Bearer ${'x'.repeat(25)}`]) {
    const text = detailText(input)!;
    assert.doesNotMatch(text, /synthetic credential|private|x{25}/);
    assert.match(text, /\[redacted\]/);
    assert.equal(detailText(text), text, 'copying the rendered text remains redacted');
  }
  assert.equal(redactText(`password='${secret}'`), "password='[redacted]'");
  assert.deepEqual(redactValue({ password: secret, normal: 'keep me' }), { password: '[redacted]', normal: 'keep me' });
});

test('explicit reasons and computer actions are optional, bounded and redacted', () => {
  assert.equal(toolReason({ label: 'Using a browser', reasoning: 'private reasoning' }), undefined);
  const call = { type: 'function_call' };
  assert.equal(toolReason(call, [{ type: 'reasoning', text: 'private reasoning' }, call]), undefined);
  assert.equal(toolReason(call, [{ type: 'message', role: 'assistant', channel: 'commentary', content: [{ text: 'I will check the source.' }] }, call]), 'I will check the source.');
  assert.equal(toolReason({ args: { reason: 'Check the current page' } }), 'Check the current page');
  assert.equal(toolReason({ commentary: 'Check it, password=secret' }), 'Check it, password=[redacted]');
  const actions = computerActions('browser_navigate', { url: 'https://example.test/?token=private' }, { actions: [{ action: 'click', url: 'https://example.test/next' }, { action: 'type' }] });
  assert.ok(actions.some(a => a.action === 'click' && a.url?.endsWith('/next')));
  assert.ok(actions.some(a => a.action === 'type'));
  assert.doesNotMatch(JSON.stringify(actions), /private/);
  assert.deepEqual(computerActions('list_tasks', { url: 'https://example.test' }), []);
});

const event = (seq: number, overrides: Partial<ActivityEvent> = {}): ActivityEvent => ({ id: seq, key: `bot:1:${seq}`, botId: 'bot', generation: 1, seq, callId: `call-${seq}`, runId: 'run', audience: 'user', tool: 'web_search', app: 'Web', appSlug: null, source: 'web', action: 'Search', args: '', argsDetail: '{"query":"report"}', stepText: 'Search', status: 'done', startedAt: 100, completedAt: 1100, durationMs: 1000, summary: null, result: 'unique-observation', resultTruncated: false, createdAt: 100, updatedAt: 1100, ...overrides });
test('run summary counts and durations separate failures from conservative unused candidates', () => {
  const events = [event(1), event(2, { status: 'error', app: 'Computer', durationMs: 250, summary: 'Unavailable' }), event(3), event(4, { status: 'denied' }), event(5, { status: 'interrupted' })];
  const summary = summarizeRun(events, 'Finished checking.', true);
  assert.equal(summary.count, 5);
  assert.deepEqual(summary.durations, { Web: 4000, Computer: 250 });
  assert.deepEqual(summary.failed.map(e => e.seq), [2, 4, 5]);
  assert.deepEqual(summary.possiblyUnused.map(e => e.seq), [1]);
  assert.deepEqual(summarizeRun(events, 'unique-observation was useful', true).possiblyUnused, []);
  assert.deepEqual(summarizeRun(events, '', false).possiblyUnused, []);
  assert.deepEqual(summarizeRun([event(1, { image: { artifactId: 'image', filename: 'image.png', mimeType: 'image/png' } }), event(2)], 'Finished', true).possiblyUnused, []);
  assert.deepEqual(summarizeRun([event(1, { tool: 'send_email' }), event(2, { tool: 'send_email' })], 'Finished', true).possiblyUnused, []);
  assert.deepEqual(summarizeRun([event(1, { resultTruncated: true }), event(2)], 'Finished', true).possiblyUnused, []);
});


test('the shared preferences init upgrades existing accounts without enabling full details', async () => {
  const { default: Database } = await import('better-sqlite3');
  const { initUiPreferences } = await import('../server/src/ui/db.js');
  const db = new Database(':memory:');
  try {
    db.exec("CREATE TABLE account_preferences(user_id TEXT PRIMARY KEY, ask_before_computer INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL); INSERT INTO account_preferences VALUES('owner',1,0)");
    initUiPreferences(db); initUiPreferences(db);
    assert.deepEqual(db.prepare('SELECT ask_before_computer, show_full_tool_details FROM account_preferences').get(), { ask_before_computer: 1, show_full_tool_details: 0 });
  } finally { db.close(); }
});
