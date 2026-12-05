/**
 * "No plan and no API key" is an owner-fixable state, like a connect or approval card:
 * the owner connects a plan or adds a key, then sends again. It is never a run failure,
 * never shown as "Something went wrong", and never retried automatically.
 * This module has no server dependencies so the web client can share it.
 */

/** Notice code for a turn that could not start because the account has no model access. */
export const NEEDS_MODEL_ACCESS = 'needs-model-access' as const;

/** Error text thrown when no plan or key can run a model. Older rows and bridges stored it verbatim. */
export const NO_LLM_KEY = 'Connect a subscription in Settings → Models & access, or add a model key in Settings → API keys.';

/** The transcript notice text. Clients that predate the connect prompt still render it with Settings links. */
export const MODEL_ACCESS_NOTICE = 'No model is connected yet. Connect a plan in Settings → Models & access, or add an API key in Settings → API keys.';

/** Thrown before any model call when the account has neither a connected plan nor a usable key. */
export class ModelAccessRequired extends Error {
  readonly code = NEEDS_MODEL_ACCESS;
  constructor() { super(NO_LLM_KEY); this.name = 'ModelAccessRequired'; }
}

// Stored rows can carry the current text, the older error text, or the label from before
// Models & access was renamed from Subscriptions, with or without the "Something went wrong" prefix.
const LEGACY = /Connect a subscription in Settings (?:→|>) (?:Models & access|Subscriptions), or add a model key in Settings (?:→|>) API keys/;

/** True for the model access error and for stored text written from it. */
export function isModelAccessText(text: string | null | undefined): boolean {
  return !!text && (text.includes(MODEL_ACCESS_NOTICE) || LEGACY.test(text));
}

export function isModelAccessRequired(error: unknown): boolean {
  return error instanceof ModelAccessRequired || (error instanceof Error && isModelAccessText(error.message));
}
