import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { parseScreen, settingsReferenceParts } from '../web/src/lib/navigation.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-copy-'));
Object.assign(process.env, { DB_PATH: path.join(root, 'test.db'), FILES_DIR: path.join(root, 'files'), SESSION_SECRET: 'settings-copy-fixture', COMPUTER_PROVIDER: 'local', DIRECT_API_KEY: '', OPENROUTER_API_KEY: '' });
const { NO_LLM_KEY } = await import('../server/src/lib/llm.ts');
const { CLI_OFFLINE } = await import('../server/src/cli/bridge.ts');
after(() => fs.rmSync(root, { recursive: true, force: true }));

test('the no-model chat error names the Models & access and API keys tabs', () => {
  assert.equal(NO_LLM_KEY, 'Connect a subscription in Settings → Models & access, or add a model key in Settings → API keys.');
  assert.match(CLI_OFFLINE, /Settings → Models & access/);
});

test('no customer-facing source still points at a Settings → Subscriptions tab', () => {
  const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? files(file) : /\.(ts|tsx|mjs)$/.test(entry.name) ? [file] : [];
  });
  const repo = path.resolve(import.meta.dirname, '..');
  const stale = ['server/src', 'web/src', 'companion'].flatMap(dir => files(path.join(repo, dir)))
    .filter(file => /Settings (?:→|>) Subscriptions/.test(fs.readFileSync(file, 'utf8')));
  assert.deepEqual(stale, []);
});

test('notice text splits Settings tab references into links to the existing settings routes', () => {
  const parts = settingsReferenceParts(`Something went wrong: ${NO_LLM_KEY}`);
  assert.deepEqual(parts, [
    'Something went wrong: Connect a subscription in ',
    { text: 'Settings → Models & access', hash: '#settings/subscriptions' },
    ', or add a model key in ',
    { text: 'Settings → API keys', hash: '#settings/keys' },
    '.',
  ]);
  // Rendered text is the original sentence: no Markdown brackets or hashes.
  assert.equal(parts!.map(part => typeof part === 'string' ? part : part.text).join(''), `Something went wrong: ${NO_LLM_KEY}`);
  assert.deepEqual(parseScreen('#settings/subscriptions'), { kind: 'settings', section: 'subscriptions' });
  // Older bridges and stored rows keep the earlier label; the link shows the current tab name and opens the same tab.
  assert.deepEqual(settingsReferenceParts('Reconnect your computer bridge in Settings > Subscriptions.'),
    ['Reconnect your computer bridge in ', { text: 'Settings > Models & access', hash: '#settings/subscriptions' }, '.']);
  assert.deepEqual(settingsReferenceParts('Connect a subscription in Settings → Subscriptions, or add a model key in Settings → API keys.'), [
    'Connect a subscription in ', { text: 'Settings → Models & access', hash: '#settings/subscriptions' },
    ', or add a model key in ', { text: 'Settings → API keys', hash: '#settings/keys' }, '.',
  ]);
  assert.deepEqual(settingsReferenceParts('Settings > Models & access'), [{ text: 'Settings > Models & access', hash: '#settings/subscriptions' }]);
  assert.deepEqual(settingsReferenceParts('Settings → Account.'), [{ text: 'Settings → Account', hash: '#settings/account' }, '.']);
});

test('notices without a Settings tab reference keep the Markdown path', () => {
  for (const text of ['Settings were saved.', 'Open Settings → Unknown tab.', 'Settings → Accounts payable', 'Request interrupted. Send again to retry.'])
    assert.equal(settingsReferenceParts(text), null);
});
