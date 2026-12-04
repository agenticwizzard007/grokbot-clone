import { providerBrand } from './providerBrand';

/** The composer pill when no model is selected: an instruction, not a generic "Model". */
export const CHOOSE_MODEL = 'Choose a model';

/** The full label is also retained in model memory and the accessible name. */
/** The CLI's execution alias (no exact model reported) reads as the route; exact models keep their names. */
const CODEX_ALIAS = /^(?:Codex(?: CLI default)?|CLI default)$/;
export function composerModelLabel(label: string, provider: string | null, planMode: boolean): string {
  return planMode && provider === 'codex-cli' && CODEX_ALIAS.test(label) ? 'Codex · ChatGPT plan' : label;
}

/** The chip: model name and its effort label (MP2: no billing pill; billing stays in the title and accessible name). */
export type ComposerLabel = { name: string; effort: string; compact: boolean };

/** Complete alternatives, in preference order. Never slice a model name to fit. */
export function composerLabelSteps(label: string, provider: string | null, planMode: boolean, _plan: string | null, effort: string, _hasMark: boolean): ComposerLabel[] {
  const full = /^Codex(?:[ ·]|$)/.test(label) || (planMode && provider === 'codex-cli' && CODEX_ALIAS.test(label)) ? 'Codex' : label;
  const shortName = compactModelName(label, provider);
  return [
    { name: full, effort, compact: false },
    { name: shortName, effort, compact: true },
  ];
}

export function fittingComposerLabel(steps: ComposerLabel[], available: number, measure: (label: ComposerLabel) => number): ComposerLabel {
  return steps.find(step => measure(step) <= available) ?? steps[steps.length - 1];
}

/** Short complete names keep the model identifiable on phones. */
export function compactModelName(label: string, provider: string | null): string {
  if (label === CHOOSE_MODEL) return label;
  // Exact plan models keep their complete name; only the alias collapses to the route.
  if (provider === 'codex-cli') return CODEX_ALIAS.test(label) || /^Codex\b/.test(label) ? 'Codex' : label;
  const family = label.match(/\b(Sonnet|Opus|Haiku|Fable|Codex|Gemini|Grok|DeepSeek|Qwen|Llama|Mistral|Nova|MiniMax)\b/i)?.[0];
  if (family) return family;
  if (/\bKimi\b/i.test(label)) return 'Kimi K2';
  if (/\bGPT\b/i.test(label)) return label.match(/GPT[ -]?[\d.]+/i)?.[0] ?? 'GPT';
  if (providerBrand(label) === 'claude' || provider === 'claude-cli') return 'Claude';
  return /loading/i.test(label) ? 'Loading model' : /unavailable/i.test(label) ? 'Unavailable' : 'Model';
}
