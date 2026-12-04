// node --import tsx --test tests/run-status-provider.test.mts
// Chat fixes (t205u) part 1: the live run status names the agent's own provider and model, never a hard-coded one.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { modelWaitDetail, API_WAIT_DETAIL } from '../server/src/agent/run-status.ts';

const root = path.resolve(import.meta.dirname, '..');

test('one consistent form: provider first, model when known; API mode stays neutral', () => {
  assert.equal(modelWaitDetail('codex', 'GPT-6.1-Sol'), 'Waiting for Codex (GPT-6.1-Sol)');
  assert.equal(modelWaitDetail('claude', 'Claude Opus 5.5'), 'Waiting for Claude Opus 5.5');
  assert.equal(modelWaitDetail('claude', 'Opus 5.5'), 'Waiting for Claude (Opus 5.5)');
  assert.equal(modelWaitDetail('codex', undefined), 'Waiting for Codex');
  assert.equal(modelWaitDetail('codex', 'Codex'), 'Waiting for Codex');
  assert.equal(modelWaitDetail('claude', 'Default (recommended)'), 'Waiting for Claude');
  assert.equal(modelWaitDetail(null, 'GPT-6.1-Sol'), API_WAIT_DETAIL);
  assert.equal(API_WAIT_DETAIL, 'Waiting for model response');
  assert.equal(modelWaitDetail('codex', `GPT\n${'x'.repeat(200)}`).length <= 'Waiting for Codex ()'.length + 60, true);
});

test('no run status text hard-codes a provider outside run-status.ts (server, web, companion, desktop and mobile shells)', () => {
  const dirs = ['server/src', 'web/src', 'companion', 'apple', 'desktop', 'mobile'].map(dir => path.join(root, dir)).filter(dir => fs.existsSync(dir));
  const offenders: string[] = [];
  const pattern = /(Waiting for|Working with|Working on|Thinking with|Running on)\s+(Claude|Codex|ChatGPT|GPT)\b/;
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', 'dist', 'build', '.build', 'DerivedData'].includes(entry.name)) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.(ts|tsx|mts|mjs|js|swift|kt)$/.test(entry.name) && !file.endsWith(path.join('agent', 'run-status.ts'))) {
        fs.readFileSync(file, 'utf8').split('\n').forEach((line, index) => { if (pattern.test(line)) offenders.push(`${path.relative(root, file)}:${index + 1}`); });
      }
    }
  };
  dirs.forEach(walk);
  assert.deepEqual(offenders, [], 'Build run status text with modelWaitDetail(agentCli(userId, botId), modelName) instead');
});

test('both loop status paths use the per-agent provider (agentCli), not the account preference (selectedCli)', () => {
  const loop = fs.readFileSync(path.join(root, 'server/src/agent/loop.ts'), 'utf8');
  const lines = loop.split('\n').filter(line => /kind: 'thinking', detail: modelWaitDetail\(/.test(line));
  assert.equal(lines.length, 2, 'the native tool path and the model call path');
  for (const line of lines) assert.match(line, /modelWaitDetail\(agentCli\(userId, botId\)/);
  assert.doesNotMatch(loop, /selectedCli\(userId\) === 'claude'/);
});
