interface Submission { id: string; text: string; attachments?: string[] }
const storageKey = (draftKey: string) => `swarm.chatSubmission:${draftKey}`;

/** Unacknowledged sends survive reloads, scoped to this tab, account and Bot. */
export function pendingSubmission(draftKey: string): Submission | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(storageKey(draftKey)) ?? 'null');
    return value && typeof value.id === 'string' && typeof value.text === 'string' ? value : null;
  } catch { return null; }
}

export function beginSubmission(draftKey: string, text: string, attachments: string[] = [], retryId?: string): Submission {
  const prior = pendingSubmission(draftKey);
  // A retry reuses the ID only for the same text and the same attached uploads.
  const same = prior?.text === text && (prior.attachments ?? []).join() === attachments.join();
  // A saved composer snapshot owns its ID even if a later send replaced the single retry slot.
  const submission = retryId ? { id: retryId, text, ...(attachments.length ? { attachments } : {}) }
    : same ? prior! : { id: crypto.randomUUID(), text, ...(attachments.length ? { attachments } : {}) };
  // Persist before POST, including when the previous attempt failed before receiving a response.
  // If storage is unavailable, do not send work that cannot be safely retried after reload.
  try { sessionStorage.setItem(storageKey(draftKey), JSON.stringify(submission)); }
  catch { throw new Error('Unable to save this message for retry. Enable browser storage and try again.'); }
  return submission;
}

export function acknowledgeSubmission(draftKey: string, id: string) {
  // A late receipt must not clear a newer draft from another mounted composer.
  if (pendingSubmission(draftKey)?.id === id) sessionStorage.removeItem(storageKey(draftKey));
}

/** A successful HTTP response alone is not a durable admission acknowledgement. */
export function requireSubmissionReceipt(value: unknown, sent: { botId: string; submissionId: string; text: string; room?: boolean }): void {
  const receipt = value as any;
  const row = receipt?.row;
  const queued = Array.isArray(receipt?.jobIds) && (receipt.jobIds.length > 0 || sent.room === true) && receipt.jobIds.every((id: unknown) => typeof id === 'string' && id.length > 0);
  const steered = typeof receipt?.steerId === 'string' && receipt.steerId.length > 0 && row?.body?.steerId === receipt.steerId;
  if (receipt?.submissionId !== sent.submissionId || row?.botId !== sent.botId || !Number.isSafeInteger(row?.seq) || row.seq < 1
    || !Number.isSafeInteger(row?.generation) || row.generation < 1 || row?.kind !== 'message' || row?.body?.type !== 'message' || row.body.role !== 'user' || row.body.text !== sent.text
    || (!queued && !steered) || receipt.status === 'dropped') {
    throw new Error('Message delivery was not confirmed. Your text is still here. Try again.');
  }
}
