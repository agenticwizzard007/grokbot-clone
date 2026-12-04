// MP2: every model's effort options are exactly the levels its own CLI reports, with that CLI's names.
// Fixtures: tests/fixtures/codex-models-bundled.json (`codex debug models --bundled`, codex-cli 0.167.1) and
// tests/fixtures/claude-initialize-models.json (Claude Code initialize catalog, per model supportedEffortLevels).
// The picker rows themselves (no effort pill, handle or hint) are asserted in tests/model-picker-ui.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { claudeCatalogModels, codexSelectionArgs, resolveClaudeDefault, runGeneration } from '../companion/cli-bridge.mjs';
import { parseCodexModels, withoutUltra } from '../server/src/cli/codex-models.ts';
import { effortLabel, effortNote, effortsFor, effectiveEffort, exactModelName, levelName, type PickerModel } from '../web/src/lib/models.ts';
import { nextEffort } from '../web/src/lib/effortCycle.ts';

// The server's catalog and request modules read config at import: give them an isolated temporary setup.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-mp2-efforts-'));
Object.assign(process.env, { DB_PATH: path.join(root, 'test.db'), FILES_DIR: path.join(root, 'files'), SESSION_SECRET: 'test-only-secret', COMPUTER_PROVIDER: 'local',
  COMPOSIO_API_KEY: '', LLM_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'test', SERVER_URL: 'http://localhost:1', APP_URL: 'http://localhost:1', INKBOX_TUNNEL: '0' });
const { normalizedPlanModels } = await import('../server/src/cli/catalog.ts');
const { effortFor } = await import('../server/src/lib/llm.ts');

const codexRaw = JSON.parse(fs.readFileSync(new URL('./fixtures/codex-models-bundled.json', import.meta.url), 'utf8'));
const claudeRaw = JSON.parse(fs.readFileSync(new URL('./fixtures/claude-initialize-models.json', import.meta.url), 'utf8')).models;
const codexRows = normalizedPlanModels('codex', parseCodexModels(codexRaw).models) as unknown as PickerModel[];
const claudeRows = normalizedPlanModels('claude', resolveClaudeDefault(claudeRaw, claudeCatalogModels(claudeRaw)).models) as unknown as PickerModel[];
/** The picker lists levels strongest first; the Effort view shows them weakest first. */
const offered = (m: PickerModel) => [...effortsFor(m)].reverse();
const byName = (rows: PickerModel[], name: string) => {
  const row = rows.find(m => exactModelName(m) === name);
  assert.ok(row, `${name} is in the catalog`);
  return row!;
};

// The verified table from docs/design/model-picker-v2/DESIGN.md.
const CODEX_ALL = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const CODEX_TABLE: Record<string, string[]> = {
  'GPT-6-Astra': CODEX_ALL, 'GPT-6.1-Sol': CODEX_ALL, 'GPT-6.1 Terra': CODEX_ALL, 'GPT-6-Sol': CODEX_ALL, 'GPT-5.6-Sol': CODEX_ALL, 'GPT-5.6-Terra': CODEX_ALL,
  'GPT-6-Luna': ['low', 'medium', 'high', 'xhigh', 'max'], 'GPT-5.6-Luna': ['low', 'medium', 'high', 'xhigh', 'max'],
  'GPT-5.5': ['low', 'medium', 'high', 'xhigh'],
};
const CLAUDE_TABLE: Record<string, string[]> = {
  'Opus 5.5': ['low', 'medium', 'high', 'xhigh', 'max'], 'Fable 5.2': ['low', 'medium', 'high', 'xhigh', 'max'],
  'Sonnet 5.5': ['low', 'medium', 'high', 'xhigh', 'max'], 'Haiku 5.5': ['low', 'medium', 'high', 'xhigh', 'max'],
  'Opus 4.6': ['low', 'medium', 'high', 'max'], 'Sonnet 4.6': ['low', 'medium', 'high', 'max'], 'Haiku 4.5': [],
};

test('Codex: each model offers exactly the levels the bundled catalog lists, ultra included', () => {
  const listed = codexRaw.models.filter((m: any) => m.visibility === 'list');
  assert.equal(codexRows.length, listed.length);
  for (const raw of listed) {
    const row = codexRows.find(m => m.id === `codex/${raw.slug}`)!;
    assert.deepEqual(offered(row), raw.supported_reasoning_levels.map((l: any) => l.effort), raw.slug);
    assert.deepEqual(offered(row), CODEX_TABLE[raw.display_name], `${raw.display_name} matches the verified table`);
    // Codex's own names and descriptions.
    assert.deepEqual(offered(row).map(level => effortLabel(level as any, row)), offered(row).map(level => ({ low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Xhigh', max: 'Max', ultra: 'Ultra' } as any)[level]));
    for (const level of raw.supported_reasoning_levels) assert.equal(effortNote(level.effort, row), level.description);
  }
  const sol = byName(codexRows, 'GPT-6-Sol');
  assert.equal(effortLabel('ultra', sol), 'Ultra');
  assert.equal(effortNote('ultra', sol), 'Maximum reasoning with automatic task delegation');
  assert.ok(!offered(byName(codexRows, 'GPT-6-Luna')).includes('ultra'), 'Luna has no ultra');
  assert.ok(!offered(byName(codexRows, 'GPT-5.5')).includes('max'), 'GPT-5.5 stops at xhigh');
});

test('Claude: each model offers exactly its supportedEffortLevels; xhigh is Extra; no effort means no levels', () => {
  for (const raw of claudeRaw) {
    const row = claudeRows.find(m => m.id === `claude/${raw.value}` || (raw.value === 'default' && m.resolvedModel === raw.resolvedModel))!;
    assert.deepEqual(offered(row), raw.supportsEffort ? raw.supportedEffortLevels : [], raw.value);
  }
  for (const [name, levels] of Object.entries(CLAUDE_TABLE)) {
    const row = byName(claudeRows, name);
    assert.deepEqual(offered(row), levels, `${name} matches the verified table`);
    assert.deepEqual(offered(row).map(level => effortLabel(level as any, row)), levels.map(level => level === 'xhigh' ? 'Extra' : level[0].toUpperCase() + level.slice(1)));
    assert.equal(effortNote('high', row), null, 'Claude reports no level descriptions');
  }
  const haiku = byName(claudeRows, 'Haiku 4.5');
  assert.deepEqual(effortsFor(haiku), [], 'a model with no effort setting has no Effort row');
  assert.equal(nextEffort(effortsFor(haiku), 'medium'), null, 'and nothing to cycle');
  assert.ok(claudeRows.every(m => !effortsFor(m).includes('ultra')), 'Claude never offers ultra');
  // Exact names: the CLI lists the family; the row and summary name the model behind it.
  assert.deepEqual(claudeRows.map(exactModelName), ['Opus 5.5', 'Fable 5.2', 'Sonnet 5.5', 'Haiku 5.5', 'Opus 4.6', 'Sonnet 4.6', 'Haiku 4.5']);
});

test('labels follow each CLI: xhigh is Extra for Claude and Xhigh for Codex; ids are what is stored', () => {
  const claude = byName(claudeRows, 'Fable 5.2'), codex = byName(codexRows, 'GPT-6-Sol');
  assert.equal(levelName('xhigh', claude), 'Extra');
  assert.equal(levelName('xhigh', codex), 'Xhigh');
  assert.equal(effortLabel('max', claude), 'Max');
  assert.equal(effortLabel('max', codex), 'Max');
  // Claude over an API key has no CLI selector: the API id name applies there.
  assert.equal(levelName('xhigh', { ...claude, billing: 'api' }), 'Xhigh');
});

test('ultra and ultracode never stand in for each other', () => {
  const sol = byName(codexRows, 'GPT-6-Sol'), opus = byName(claudeRows, 'Opus 5.5');
  // Ultracode (Swarm prompt mode) runs on max, on the server and in the picker, and is never labelled Ultra.
  assert.equal(effortFor('ultracode', sol.efforts), 'max');
  assert.equal(effectiveEffort('ultracode', sol), 'max');
  assert.equal(effortLabel('ultracode', sol), 'Max');
  assert.equal(effortFor('ultracode', ['low', 'medium', 'high', 'xhigh', 'ultra']), 'xhigh', 'even without max, ultracode never becomes ultra');
  // Ultra is passed as is where the model lists it, and snaps to max elsewhere.
  assert.equal(effortFor('ultra', sol.efforts), 'ultra');
  assert.equal(effortFor('ultra', opus.efforts), 'max');
  assert.equal(effectiveEffort('ultra', opus), 'max');
  assert.equal(effortFor('ultra', byName(codexRows, 'GPT-5.5').efforts), 'xhigh');
});

test('the Ultra level reaches the Codex CLI argument, and is removed where the runner cannot pass it', async () => {
  assert.deepEqual(codexSelectionArgs({ model: 'gpt-6-sol', effort: 'ultra' }), ['--model', 'gpt-6-sol', '-c', 'model_reasoning_effort="ultra"']);
  await assert.rejects(runGeneration({ provider: 'claude', prompt: 'x', schema: {}, timeoutMs: 1000, effort: 'ultra' }, { claudePath: '/nonexistent/claude' }), /Invalid CLI effort/);
  const stripped = withoutUltra(parseCodexModels(codexRaw))!;
  assert.ok(stripped.models.every(m => !m.efforts.includes('ultra') && !m.effortNotes?.ultra));
  assert.deepEqual(stripped.models.find(m => m.id === 'codex/gpt-6-sol')!.efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
});
