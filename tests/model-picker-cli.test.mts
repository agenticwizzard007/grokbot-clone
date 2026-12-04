// MP (t177u, t183u): exact plan models, effort and Fast reach the codex and claude command lines.
// Pure argument builders and parsers plus the real validation path; no CLI or network is used.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { claudeSelectionArgs, codexSelectionArgs, resolveClaudeDefault, runGeneration } from '../companion/cli-bridge.mjs';
import { parseCodexModels } from '../server/src/cli/codex-models.ts';

const bundled = JSON.parse(fs.readFileSync(new URL('./fixtures/codex-models-bundled.json', import.meta.url), 'utf8'));

test('Codex catalog: one row per listed model, CLI order, reported efforts, Fast tier, hidden models omitted', () => {
  const { models, defaultModel } = parseCodexModels(bundled);
  const listed = bundled.models.filter((m: any) => m.visibility === 'list').sort((a: any, b: any) => a.priority - b.priority);
  assert.deepEqual(models.map(m => m.id), listed.map((m: any) => `codex/${m.slug}`));
  assert.equal(defaultModel, models[0].id, 'the default is the exact model the CLI lists first');
  for (const m of models) {
    const raw = listed.find((r: any) => `codex/${r.slug}` === m.id);
    assert.equal(m.name, raw.display_name, 'names come from the CLI, never invented');
    // MP2: every level the CLI reports, including Codex's ultra.
    assert.deepEqual(m.efforts, raw.supported_reasoning_levels.map((l: any) => l.effort));
    assert.equal(m.defaultEffort, raw.default_reasoning_level);
    assert.equal(m.fastTier, raw.service_tiers?.length ? raw.service_tiers[0].id : undefined);
  }
  assert.throws(() => parseCodexModels({}), /invalid model catalog/);
  assert.deepEqual(parseCodexModels({ models: [{ slug: '--bad flag' }, { slug: 'ok-model', display_name: 'OK' }] }).models.map(m => m.id), ['codex/ok-model']);
});

test('codex args carry the exact model, reasoning effort and advertised Fast tier', () => {
  assert.deepEqual(codexSelectionArgs({ model: 'gpt-6-astra', effort: 'max', fast: true, serviceTier: 'priority' }),
    ['--model', 'gpt-6-astra', '-c', 'model_reasoning_effort="max"', '-c', 'service_tier="priority"']);
  assert.deepEqual(codexSelectionArgs({ model: 'gpt-5.5', effort: 'high' }), ['--model', 'gpt-5.5', '-c', 'model_reasoning_effort="high"']);
  assert.deepEqual(codexSelectionArgs({ model: 'gpt-6-sol', effort: 'ultra' }), ['--model', 'gpt-6-sol', '-c', 'model_reasoning_effort="ultra"']);
  // The execution alias and a Fast request without an advertised tier add nothing.
  assert.deepEqual(codexSelectionArgs({ model: 'default', fast: true }), []);
});

test('claude args carry the exact model, effort and fast mode', () => {
  assert.deepEqual(claudeSelectionArgs({ model: 'opus', effort: 'xhigh', fast: true }), ['--model', 'opus', '--effort', 'xhigh', '--fast-mode', 'on']);
  assert.deepEqual(claudeSelectionArgs({ model: 'sonnet', effort: 'low' }), ['--model', 'sonnet', '--effort', 'low']);
  assert.deepEqual(claudeSelectionArgs({}), []);
});

test('unsupported model, effort, Fast and tier values are rejected before any CLI starts', async () => {
  const base = { provider: 'codex', prompt: 'x', schema: {}, timeoutMs: 1000 };
  for (const extra of [{ model: '--model' }, { effort: 'ultracode' }, { effort: 'Ultra' }, { fast: 'yes' }, { serviceTier: 'Priority Tier' }, { serviceTier: '"x"' }]) {
    await assert.rejects(runGeneration({ ...base, ...extra }, { codexPath: '/nonexistent/codex' }), /Invalid CLI/);
  }
  // Ultra is a Codex level: Claude Code's --effort never receives it.
  await assert.rejects(runGeneration({ ...base, provider: 'claude', effort: 'ultra' }, { claudePath: '/nonexistent/claude' }), /Invalid CLI effort/);
});

test('Claude default alias resolves to the exact model the CLI names, never "Default (recommended)"', () => {
  const raw = [{ value: 'default', displayName: 'Default (recommended)', description: 'Use the default model (currently Opus 5.5) · Most capable' }, { value: 'opus', displayName: 'Opus 5.5' }, { value: 'sonnet', displayName: 'Sonnet 5.5' }];
  const rows = raw.map(m => ({ id: `claude/${m.value}`, name: m.displayName }));
  assert.deepEqual(resolveClaudeDefault(raw, rows), { models: rows.slice(1), defaultModel: 'claude/opus' });
  // Only the alias is listed: it takes the name the CLI reports.
  assert.deepEqual(resolveClaudeDefault(raw.slice(0, 1), rows.slice(0, 1)).models[0].name, 'Opus 5.5');
  // Nothing reported: a plain plan label, not the CLI's generic alias text.
  assert.equal(resolveClaudeDefault([{ value: 'default', displayName: 'Default (recommended)' }], rows.slice(0, 1)).models[0].name, 'Claude Code default');
});
