import type { CodexCatalogModel } from './codex-models.js';

/**
 * Codex catalog: the exact models the installed Codex CLI reports, after the official
 * login probe confirmed the plan. Without that list only the CLI's execution alias is offered.
 */
export function codexDefaultCatalog(auth: { installed?: boolean; authenticated?: boolean; subscription?: boolean; error?: string } | undefined, bundled?: { models: CodexCatalogModel[]; defaultModel: string | null } | null) {
  if (!auth?.installed || !auth.authenticated || !auth.subscription || auth.error) throw new Error('Sign in to Codex with your ChatGPT plan, then refresh the connection.');
  if (bundled?.models.length) return { models: bundled.models, defaultModel: bundled.defaultModel, plan: null, usage: { windows: [], available: false, checkedAt: Date.now() } };
  return {
    models: [{ id: 'codex/default', name: 'Codex CLI default', efforts: [], defaultEffort: null, vision: true }],
    defaultModel: 'codex/default', plan: null,
    usage: { windows: [], available: false, checkedAt: Date.now() },
  };
}
