import type { RowBody } from '@shared/types';
// Relative, not @shared: node tests import this module directly.
import { NEEDS_MODEL_ACCESS, isModelAccessText } from '../../../server/src/lib/model-access';

/**
 * No plan and no API key: an owner-fixable connect prompt, never a failed send.
 * Older rows stored the error text with a retry, so the text is recognized too.
 */
export const isModelAccessNotice = (b: RowBody) => b.type === 'notice' && (b.code === NEEDS_MODEL_ACCESS || isModelAccessText(b.text));

/** A request that failed before any reply: shown on the user's own message, tap to send it again. */
export const isFailedSendNotice = (b: RowBody) => b.type === 'notice' && b.tone === 'error' && !!b.retry && !b.credits && !b.recovery && !isModelAccessNotice(b);

/** B13.2: a chat too long for the model even after summarizing. Shown with "New chat" and "Switch model". */
export const isContextOverflowNotice = (b: RowBody) => b.type === 'notice' && b.code === 'context-overflow';

/** A failed request already re-run on its original message. Its bubble no longer shows the failure. */
export const isRetriedNotice = (b: RowBody) => b.type === 'notice' && !!b.retriedJobId;
