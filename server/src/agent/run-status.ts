import type { CliProvider } from '../cli/store.js';

/**
 * The one place that names a provider in the live run status ("Waiting for ...").
 *
 * The provider comes from the agent's own plan (agentCli: model, effort and Fast are saved per agent),
 * never from the account's plan preference. Form: "Waiting for <Provider> (<model>)", for example
 * "Waiting for Codex (GPT-6.1-Sol)". The provider leads so it survives truncation on narrow screens;
 * the model follows when known. A model name that already names its provider (for example
 * "Claude Opus 5.5") is shown alone. API mode (no plan) keeps the neutral "Waiting for model response".
 * tests/run-status-provider.test.mts fails if a provider is hard-coded in run status text elsewhere.
 */
export const PROVIDER_STATUS_LABEL: Record<CliProvider, string> = { claude: 'Claude', codex: 'Codex' };
export const API_WAIT_DETAIL = 'Waiting for model response';

const clean = (name: string | null | undefined) => String(name ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);

export function modelWaitDetail(cli: CliProvider | null | undefined, modelName?: string | null): string {
  if (!cli) return API_WAIT_DETAIL;
  const provider = PROVIDER_STATUS_LABEL[cli];
  const name = clean(modelName);
  // Plan aliases ("Default", "Codex", the provider id) add nothing to the provider label.
  if (!name || /^(default|recommended)\b/i.test(name) || name.toLowerCase() === cli || name.toLowerCase() === provider.toLowerCase()) return `Waiting for ${provider}`;
  return name.toLowerCase().includes(provider.toLowerCase()) ? `Waiting for ${name}` : `Waiting for ${provider} (${name})`;
}
