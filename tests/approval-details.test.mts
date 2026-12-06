// node --import tsx --test tests/approval-details.test.mts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { approvalDetails, detailLabel, detailValue, isSecretKey, DETAIL_TEXT_LIMIT } from '../web/src/components/cards/approvalDetails.js';
import { ActionPreview } from '../web/src/components/cards/ToolPreview.js';

const lines = (args: unknown) => Object.fromEntries(approvalDetails(args)[0].lines.map(line => [line.label, line.value]));

test('keys become plain words with a capital first letter', () => {
  assert.equal(detailLabel('recipient_email'), 'Recipient email');
  assert.equal(detailLabel('messageText'), 'Message text');
  assert.equal(detailLabel('start-date'), 'Start date');
  assert.equal(detailLabel('pageURL'), 'Page URL');
  assert.equal(detailLabel('HTMLBody'), 'HTML body');
  assert.equal(detailLabel('GMAIL_SEND_EMAIL'), 'Gmail send email');
  assert.equal(detailLabel('count'), 'Count');
});

test('scalars: booleans as Yes/No, numbers as text, empty and missing values in words', () => {
  assert.deepEqual(lines({ enabled: true, draft: false, count: 3, ratio: 0.5, note: '', parent: null }),
    { Enabled: 'Yes', Draft: 'No', Count: '3', Ratio: '0.5', Note: 'Empty', Parent: 'None' });
});

test('long strings truncate at 300 characters with the full value kept for Show more', () => {
  const text = `${'a'.repeat(DETAIL_TEXT_LIMIT)}TAIL`;
  const [line] = approvalDetails({ body: text })[0].lines;
  assert.equal(line.value, text);
  assert.equal(line.short, `${'a'.repeat(DETAIL_TEXT_LIMIT)}…`);
  assert.equal(approvalDetails({ body: 'a'.repeat(DETAIL_TEXT_LIMIT) })[0].lines[0].short, undefined);
  // Counts characters, never splitting an emoji in half.
  const emoji = approvalDetails({ body: '🌍'.repeat(DETAIL_TEXT_LIMIT + 1) })[0].lines[0];
  assert.equal(emoji.short, `${'🌍'.repeat(DETAIL_TEXT_LIMIT)}…`);
});

test('arrays are comma lists, first 5 then "and N more"', () => {
  assert.equal(detailValue(['a', 'b', 'c']), 'a, b, c');
  assert.equal(detailValue([1, 2, 3, 4, 5, 6, 7, 8]), '1, 2, 3, 4, 5 and 3 more');
  assert.equal(detailValue([true, false]), 'Yes, No');
  assert.equal(detailValue([]), 'None');
  assert.equal(detailValue([{ email: 'first@example.test' }, { email: 'second@example.test' }]), 'first@example.test; second@example.test');
  assert.equal(detailValue([{ name: 'Ada', email: 'ada@example.test' }]), 'name Ada, email ada@example.test');
});

test('nested objects show one level as "key value, key value" and deeper data points to Raw', () => {
  assert.equal(detailValue({ dateTime: '2026-12-01T09:30:00+01:00', timeZone: 'Europe/Paris' }), 'date time 2026-12-01T09:30:00+01:00, time zone Europe/Paris');
  assert.equal(detailValue({ tags: ['x', 'y'], all_day: false, meta: { a: 1, b: 2 } }), 'tags x, y, all day No, meta 2 fields, see Raw');
  assert.equal(detailValue({}), 'None');
});

test('secret-looking keys are Hidden at every shown level, and token limits are not', () => {
  for (const key of ['token', 'access_token', 'refreshToken', 'password', 'client_secret', 'api_key', 'apiKey', 'x-api-key', 'Authorization', 'cookie', 'Set-Cookie', 'key'])
    assert.equal(isSecretKey(key), true, key);
  for (const key of ['keyword', 'monkey', 'subject', 'max_tokens', 'maxTokens', 'author']) assert.equal(isSecretKey(key), false, key);
  const shown = lines({ subject: 'Hi', password: 'hunter2-fixture', headers: { Authorization: 'Bearer fixture-value', accept: 'json' }, items: [{ token: 'fixture-token' }] });
  assert.deepEqual(shown, { Subject: 'Hi', Password: 'Hidden', Headers: 'authorization Hidden, accept json', Items: 'Hidden' });
  assert.ok(!JSON.stringify(approvalDetails({ password: 'hunter2-fixture', nested: { secret: 'fixture-secret' } })).includes('fixture'));
});

test('app envelopes unwrap to their arguments; batches get one titled group per action', () => {
  const email = { recipient_email: 'review@example.test', subject: 'Ready', is_html: false };
  assert.deepEqual(lines({ connectionId: 'fixture', tool_slug: 'GMAIL_SEND_EMAIL', arguments: email }), { 'Recipient email': 'review@example.test', Subject: 'Ready', 'Is html': 'No' });
  const groups = approvalDetails({ tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', arguments: email }, { tool_slug: 'SLACK_SEND_MESSAGE', args: { channel: '#team' } }] });
  assert.deepEqual(groups.map(g => g.title), ['Gmail send email', 'Slack send message']);
  assert.deepEqual(groups[1].lines, [{ label: 'Channel', value: '#team' }]);
  assert.deepEqual(lines('just text'), { Value: 'just text' });
});

test('summarizing never changes the arguments that will be approved', () => {
  const args = { tool_slug: 'X', arguments: { list: [1, 2, 3, 4, 5, 6], nested: { deep: { a: 1 } }, token: 'fixture' } };
  const before = JSON.stringify(args);
  approvalDetails(args);
  assert.equal(JSON.stringify(args), before);
});

test('markup: Details holds the plain summary first and the raw JSON only inside a closed Raw toggle', () => {
  const args = { project_title: 'Release', api_key: 'fixture-key-value', body: 'b'.repeat(400) };
  const markup = renderToStaticMarkup(React.createElement(ActionPreview, { tool: 'CUSTOM_ACTION', args }));
  const details = markup.slice(markup.indexOf('<details'));
  assert.ok(details.startsWith('<details class="tool-preview__details"><summary>Details</summary>'));
  const raw = details.indexOf('<details class="approval-details__raw"><summary>Raw</summary>');
  assert.ok(raw > 0);
  const summary = details.slice(0, raw);
  assert.ok(summary.includes('Project title:</span> <span class="approval-details__value">Release'));
  assert.ok(summary.includes('Api key:</span> <span class="approval-details__value">Hidden'));
  assert.ok(!summary.includes('fixture-key-value'));
  assert.ok(summary.includes('aria-expanded="false"'));
  assert.ok(summary.includes('Show more'));
  assert.ok(!summary.includes('"project_title"'));
  assert.ok(details.slice(raw).includes('&quot;project_title&quot;: &quot;Release&quot;'));
  assert.ok(!/<details[^>]* open/.test(markup));
});
