import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { linkSettingsReferences, parseScreen } from '../web/src/lib/navigation.ts';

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

test('notice text links Settings tab references to the existing settings routes', () => {
  const linked = linkSettingsReferences(`Something went wrong: ${NO_LLM_KEY}`);
  assert.equal(linked, 'Something went wrong: Connect a subscription in [Settings → Models & access](#settings/subscriptions), or add a model key in [Settings → API keys](#settings/keys).');
  assert.deepEqual(parseScreen('#settings/subscriptions'), { kind: 'settings', section: 'subscriptions' });
  // Older bridges and stored rows keep the earlier label and still open the same tab.
  assert.equal(linkSettingsReferences('Reconnect your computer bridge in Settings > Subscriptions.'), 'Reconnect your computer bridge in [Settings > Subscriptions](#settings/subscriptions).');
  assert.equal(linkSettingsReferences('Open Settings > Models & access and retry.'), 'Open [Settings > Models & access](#settings/subscriptions) and retry.');
});

test('settings links leave unrelated or already linked text alone', () => {
  for (const text of ['Settings were saved.', 'Open Settings → Unknown tab.', 'See [Settings → API keys](#settings/keys).', 'Settings → Accounts payable'])
    assert.equal(linkSettingsReferences(text), text);
  assert.equal(linkSettingsReferences('Settings → Account.'), '[Settings → Account](#settings/account).');
});
