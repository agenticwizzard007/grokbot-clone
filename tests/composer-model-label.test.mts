import assert from 'node:assert/strict';
import { test } from 'node:test';
import { composerModelLabel } from '../web/src/lib/composerModelLabel.ts';

test('Codex composer label names the model route and plan once', () => {
  for (const label of ['Codex CLI default', 'CLI default', 'Codex']) {
    assert.equal(composerModelLabel(label, 'codex-cli', true), 'Codex · ChatGPT plan');
  }
});

test('composer label preserves API models and unknown or unavailable connections', () => {
  for (const [label, provider, plan] of [
    ['GPT-5.5', 'openrouter', false], ['Opus', 'claude-cli', true],
    ['Models unavailable', 'codex-cli', false], ['Choose model', null, false],
  ] as const) assert.equal(composerModelLabel(label, provider, plan), label);
});

test('compact Claude labels retain a short model name and complete effort', async () => {
  const { composerLabelSteps, fittingComposerLabel } = await import('../web/src/lib/composerModelLabel.ts');
  const steps = composerLabelSteps('Opus 4.6', 'claude-cli', true, 'max', 'Medium', true);
  assert.deepEqual(steps.map(s => s.name), ['Opus 4.6', 'Opus']);
  // MP2: the chip is the model name and its effort only. No Plan or API pill in any step.
  assert.ok(steps.every(s => s.effort === 'Medium' && !('billing' in s)));
  const widths = [300, 200, 150, 100, 50];
  for (let index = 0; index < steps.length; index++) {
    assert.equal(fittingComposerLabel(steps, widths[index], step => widths[steps.indexOf(step)]), steps[index]);
  }
});

test('compact Codex cannot restore the long billing label after choosing Codex', async () => {
  const { composerLabelSteps, fittingComposerLabel } = await import('../web/src/lib/composerModelLabel.ts');
  const steps = composerLabelSteps('CLI default', 'codex-cli', true, null, 'Medium', true);
  const fit = fittingComposerLabel(steps, 100, step => step.compact ? 90 : 200);
  assert.equal(fit.name, 'Codex'); assert.equal(fit.effort, 'Medium'); assert.ok(!('billing' in fit));
});

test('API compact labels preserve complete model names and unknown endpoints keep neutral text', async () => {
  const { composerLabelSteps } = await import('../web/src/lib/composerModelLabel.ts');
  const api = composerLabelSteps('Grok 4', 'openrouter', false, null, 'Medium', true);
  assert.equal(api[0].name, 'Grok 4'); assert.equal(api[1].name, 'Grok');
  for (const effort of ['', 'Medium']) {
    const custom = composerLabelSteps('A very long custom model', 'direct', false, null, effort, false);
    assert.equal(custom.at(-1)?.name, 'Model');
    assert.ok(custom.every(s => !/[\u2026]/.test(s.name)));
  }
});


test('phone model names identify the model family without hiding it', async () => {
  const { compactModelName } = await import('../web/src/lib/composerModelLabel.ts');
  for (const [full, short] of [['Claude Sonnet 4.5', 'Sonnet'], ['Opus 5.5', 'Opus'], ['Codex GPT 5.5', 'Codex'], ['Kimi K2 Thinking', 'Kimi K2']]) {
    assert.equal(compactModelName(full, null), short);
  }
});

test('compact plan names keep exact Codex models, the CLI alias reads Codex, API names keep their version', async () => {
  const { compactModelName, composerModelLabel, composerLabelSteps } = await import('../web/src/lib/composerModelLabel.ts');
  // Exact models reported by the Codex CLI stay complete (the picker offers several).
  assert.equal(compactModelName('GPT-6.1 Sol', 'codex-cli'), 'GPT-6.1 Sol');
  assert.equal(composerModelLabel('GPT-6-Astra', 'codex-cli', true), 'GPT-6-Astra');
  assert.deepEqual(composerLabelSteps('GPT-6-Astra', 'codex-cli', true, null, 'Max', true).map(step => step.name), ['GPT-6-Astra', 'GPT-6-Astra']);
  assert.equal(compactModelName('Codex CLI default', 'codex-cli'), 'Codex');
  assert.equal(compactModelName('GPT-5.5', 'openrouter'), 'GPT-5.5');
});

test('with no model selected the pill asks to choose one at every width', async () => {
  const { CHOOSE_MODEL, composerLabelSteps } = await import('../web/src/lib/composerModelLabel.ts');
  assert.equal(CHOOSE_MODEL, 'Choose a model');
  for (const [provider, plan] of [[null, false], ['openrouter', false]] as const) {
    const steps = composerLabelSteps(CHOOSE_MODEL, provider, plan, null, '', false);
    assert.deepEqual(steps.map(step => step.name), [CHOOSE_MODEL, CHOOSE_MODEL], 'phones keep the instruction instead of a bare "Model"');
  }
});
