// Fix 1205-g units: Bot ids replaced by names keep their brackets and code spans; no-auth apps (Hacker News) and
// catalog apps show their display name and logo, never an upper case slug; a stale tool schema retry is an internal,
// non-denied step.
//   node --import tsx --test tests/fix-1205-g.test.mts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-1205-g-'));
Object.assign(process.env, { SWARM_ROLE: 'standalone', NODE_ENV: 'test', DB_PATH: path.join(root, 'db'), FILES_DIR: path.join(root, 'files'), SESSION_SECRET: 'fix-1205-g-test-only', COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '' });
after(() => fs.rmSync(root, { recursive: true, force: true }));
const { stripInternalIds } = await import('../web/src/lib/stripInternalIds.ts');
const { isInternalRow } = await import('../web/src/lib/audience.ts');
const { appName, appToolLabel, rememberToolkits, toolkitHasLogo } = await import('../server/src/tool-activity.ts');
const { describeTool } = await import('../server/src/activity/describe.ts');
const { isSchemaRetry, resolveToolCall, SCHEMA_CHANGED, toolSchemaHash } = await import('../server/src/agent/tool-catalog.ts');

const QUINN = 'bot_Qn4x81Lm', BANNER = 'bot_Bn7Y20pq', QA = 'bot_Qa9Z55rt', UNKNOWN = 'bot_Uk3W77zz';
const names: Record<string, string> = { [QUINN]: 'Quinn', [BANNER]: 'Brand Banner Studio', [QA]: 'QA Test Bot' };
const strip = (text: string) => stripInternalIds(text, { botName: id => names[id] });

test('a bracketed list ending with a Bot id keeps its closing bracket', () => {
  assert.equal(strip(`I made folders for (Quinn, Brand Banner Studio, ${QA}), then saved the plan.`),
    'I made folders for (Quinn, Brand Banner Studio, QA Test Bot), then saved the plan.');
  assert.equal(strip(`Folders (\`QA Test Bot\`, \`${QUINN}\`, \`${BANNER}\`, \`${QA}\`), I created.`),
    'Folders (`QA Test Bot`, Quinn, Brand Banner Studio, QA Test Bot), I created.');
  assert.equal(strip(`Members [${QUINN}, ${BANNER}] are ready.`), 'Members [Quinn, Brand Banner Studio] are ready.');
});

test('"(bot_x)" alone: a known Bot keeps its brackets with its name, an unknown one is dropped with them', () => {
  assert.equal(strip(`Sent to (${QUINN}).`), 'Sent to (Quinn).');
  assert.equal(strip(`(${QUINN})`), '(Quinn)');
  assert.equal(strip(`Sent to Quinn (${UNKNOWN}).`), 'Sent to Quinn.');
  assert.doesNotMatch(strip(`(${UNKNOWN})`), /bot_|\(|\)/);
});

test('a code span id followed by a bracket closing an earlier one keeps both', () => {
  assert.equal(strip(`Asked the helper (\`${QUINN}\`) to check.`), 'Asked the helper (Quinn) to check.');
  assert.equal(strip(`Asked the helper (the one named \`${QUINN}\`) to check.`), 'Asked the helper (the one named Quinn) to check.');
  assert.equal(strip(`Asked the helper (named ${QUINN}) to check.`), 'Asked the helper (named Quinn) to check.');
  // Unpaired backticks are text the model wrote; they are kept.
  assert.equal(strip(`Run \`ls ${QUINN}\` now.`), 'Run `ls Quinn` now.');
  // The bracket count of the whole reply never changes for a named Bot.
  for (const text of [`(a, \`${QUINN}\`)`, `(a, ${QUINN})`, `((${QUINN}))`, `[${QUINN}]`]) {
    const out = strip(text);
    assert.equal(out.split('(').length - out.split(')').length, 0, out);
    assert.equal((text.match(/[()[\]]/g) ?? []).length, (out.match(/[()[\]]/g) ?? []).length, out);
  }
});

test('ids at the end of a sentence keep the punctuation', () => {
  assert.equal(strip(`I asked ${QUINN}.`), 'I asked Quinn.');
  assert.equal(strip(`Done for ${QUINN}, ${BANNER} and ${QA}!`), 'Done for Quinn, Brand Banner Studio and QA Test Bot!');
  assert.equal(strip(`Is that \`${QUINN}\`?`), 'Is that Quinn?');
  assert.doesNotMatch(strip(`Handed off to ${UNKNOWN}.`), /bot_/);
  assert.match(strip(`Handed off to ${UNKNOWN}.`), /\.$/);
});

test('no-auth Hacker News and normal apps use display names, never an upper case slug', () => {
  for (const slug of ['HACKERNEWS', 'hackernews', 'HackerNews']) assert.equal(appName(slug), 'Hacker News');
  assert.equal(appToolLabel('HACKERNEWS_GET_TOP_STORIES'), 'Hacker News: Get top stories');
  assert.equal(appToolLabel('SWARM_APPS_EXECUTE', { tool_slug: 'HACKERNEWS_GET_TOP_STORIES' }), 'Hacker News: Get top stories');
  assert.equal(appToolLabel('request_app_connection', { toolkit: 'hackernews' }), 'Connecting Hacker News');
  assert.equal(appToolLabel('request_app_connection', { toolkit: 'HACKERNEWS' }), 'Connecting Hacker News');
  assert.equal(appToolLabel('GMAIL_SEND_EMAIL'), 'Gmail: Send email');
  // Before the catalog loads an unknown toolkit reads as words, not as a shouted slug.
  assert.equal(appName('WEATHERMAP'), 'Weathermap');
  assert.equal(appToolLabel('WEATHERMAP_GET_FORECAST'), 'Weathermap: Get forecast');
  assert.equal(toolkitHasLogo('weathermap'), false);
  // The catalog's own name and artwork win once it loads; upper case catalog names are ignored.
  rememberToolkits([{ slug: 'weathermap', name: 'Weather Map', logo: 'https://logos.example/weather.png' }, { slug: 'hackernews', name: 'Hacker News', logo: 'https://logos.example/hn.png' }, { slug: 'shouty', name: 'SHOUTY' }]);
  assert.equal(appName('WEATHERMAP'), 'Weather Map');
  assert.equal(appToolLabel('WEATHERMAP_GET_FORECAST'), 'Weather Map: Get forecast');
  assert.equal(appName('SHOUTY'), 'Shouty');
  assert.equal(toolkitHasLogo('HACKERNEWS'), true); assert.equal(toolkitHasLogo('weathermap'), true); assert.equal(toolkitHasLogo('gmail'), false);
});

test('run log descriptions name the app with its logo for execute, search and connect steps', () => {
  const hn = describeTool('SWARM_APPS_EXECUTE', { tool_slug: 'HACKERNEWS_GET_TOP_STORIES', arguments: { limit: 5 } }, 'Hacker News: Get top stories');
  assert.equal(hn.app, 'Hacker News'); assert.equal(hn.appSlug, 'hackernews'); assert.equal(hn.appLogo, true); assert.equal(hn.action, 'Get top stories');
  assert.doesNotMatch(JSON.stringify(hn), /HACKERNEWS|Hackernews/);
  const gmail = describeTool('GMAIL_SEND_EMAIL', {}, 'Gmail: Send email');
  assert.equal(gmail.app, 'Gmail'); assert.equal(gmail.action, 'Send email');
  const connect = describeTool('request_app_connection', { toolkit: 'hackernews' }, 'Connecting Hacker News');
  assert.equal(connect.app, 'Hacker News'); assert.equal(connect.stepText, 'Connecting Hacker News'); assert.equal(connect.appLogo, true); assert.equal(connect.source, 'composio');
  const search = describeTool('SWARM_APPS_SEARCH', { toolkit: 'WEATHERMAP', query: 'forecast' }, 'Finding Weather Map actions');
  assert.equal(search.app, 'Weather Map');
});

test('a stale schema hash is a recognised internal retry, and an internal row is hidden from the transcript', async () => {
  const tool = { type: 'function', name: 'save_file', description: 'Save', parameters: { type: 'object', properties: { filename: { type: 'string' } } } };
  const stale = { tool_name: 'save_file', arguments: { filename: 'a.txt' }, schema_hash: toolSchemaHash({ ...tool, parameters: { type: 'object' } } as any) };
  await assert.rejects(() => resolveToolCall([tool], stale), (error: Error) => isSchemaRetry(error.message));
  assert.equal(isSchemaRetry(SCHEMA_CHANGED), true);
  assert.equal(isSchemaRetry('This tool is no longer available to this Bot.'), false);
  const row = { seq: 1, botId: 'b', kind: 'tool-call', createdAt: 0, audience: 'user', body: { type: 'tool-call', callId: 'c', name: 'save_file', label: 'Saving a file', status: 'error', audience: 'internal', summary: 'The tool schema changed; describing it again' } } as any;
  assert.equal(isInternalRow(row), true);
});
