import { enterIntent, requestMode, type SendIntent } from './steerKeys';
import type { ComposerFlags } from './steerFlags';

export type ComposerIntent = SendIntent | { enter: true; mod: boolean; coarse: boolean };
export interface ComposerFiles {
  attachmentIds: string[];
  attachmentNames: string[];
  attachmentSizes?: number[];
}
export interface ComposerSend extends ComposerFiles {
  id: string;
  originalText: string;
  intent: ComposerIntent;
  /** Waiting messages have no state. A failed or interrupted request returns to the box. */
  state?: 'sending' | 'editing';
}
export interface ComposerQueue { messages: ComposerSend[]; draft: string; draftFiles?: ComposerFiles }
const storageKey = (key: string) => `swarm.composerQueue:${key}`;

/** Only unacknowledged snapshots are stored. Loading them never starts a request. */
export function readComposerQueue(key: string): ComposerQueue {
  try {
    const value = JSON.parse(sessionStorage.getItem(storageKey(key)) ?? 'null');
    const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(s => typeof s === 'string');
    const files = (v: ComposerFiles) => v && strings(v.attachmentIds) && strings(v.attachmentNames)
      && (v.attachmentSizes === undefined || (Array.isArray(v.attachmentSizes) && v.attachmentSizes.every(n => Number.isSafeInteger(n) && n >= 0)));
    if (typeof value?.draft === 'string' && Array.isArray(value.messages) && value.messages.every((m: ComposerSend) =>
      m && typeof m.id === 'string' && typeof m.originalText === 'string' && files(m)
      && (m.state === undefined || m.state === 'sending' || m.state === 'editing')
      && (['send', 'steer', 'queue'].includes(m.intent as string) || (typeof m.intent === 'object' && m.intent?.enter === true
        && typeof m.intent.mod === 'boolean' && typeof m.intent.coarse === 'boolean')))
      && (value.draftFiles === undefined || files(value.draftFiles))) return value;
  } catch { /* Storage can be unavailable before a session starts. */ }
  return { messages: [], draft: '' };
}

export function writeComposerQueue(key: string, messages: ComposerSend[], draft: string, draftFiles?: ComposerFiles) {
  try {
    if (messages.length) sessionStorage.setItem(storageKey(key), JSON.stringify({ messages, draft, ...(draftFiles ? { draftFiles } : {}) }));
    else sessionStorage.removeItem(storageKey(key));
  } catch { throw new Error('Unable to save these messages for retry. Enable browser storage and try again.'); }
}

/** A repeated Enter still refers to the same message after its files have been reserved. */
export const matchesComposerSend = (message: ComposerSend, text: string, newAttachmentIds: string[]) =>
  message.originalText.trim() === text.trim() && (!newAttachmentIds.length || message.attachmentIds.join() === newAttachmentIds.join());

/** Restore the failed message without overwriting a newer, unsubmitted draft or another failed draft. */
export function restoreFailedComposerSend(queue: ComposerQueue, failedId: string): ComposerQueue {
  const failed = queue.messages.find(message => message.id === failedId)!;
  const files: ComposerFiles = { attachmentIds: queue.draftFiles?.attachmentIds ?? [], attachmentNames: queue.draftFiles?.attachmentNames ?? [],
    ...(queue.draftFiles?.attachmentSizes ? { attachmentSizes: queue.draftFiles.attachmentSizes } : {}) };
  const editing = queue.messages.find(message => message.state === 'editing' && message.id !== failedId);
  let messages = queue.messages;
  if (editing || ((queue.draft.trim() || files.attachmentIds.length)
    && !messages.some(message => matchesComposerSend(message, queue.draft, files.attachmentIds)))) {
    const same = editing?.originalText.trim() === queue.draft.trim() && editing.attachmentIds.join() === files.attachmentIds.join();
    const preserved: ComposerSend = { id: same ? editing!.id : crypto.randomUUID(), originalText: queue.draft, ...files, intent: editing?.intent ?? 'send' };
    messages = editing ? messages.map(message => message.id === editing.id ? preserved : message) : [...messages, preserved];
  }
  return { messages: messages.map(message => message.id === failedId ? { ...message, state: 'editing' } : message),
    draft: failed.originalText, draftFiles: { attachmentIds: failed.attachmentIds, attachmentNames: failed.attachmentNames, attachmentSizes: failed.attachmentSizes } };
}

export function composerSendMode(message: ComposerSend, flags: ComposerFlags, running: boolean) {
  const intent = typeof message.intent === 'string' ? message.intent : enterIntent(
    { key: 'Enter', shift: false, mod: message.intent.mod, composing: false },
    { flags, running, coarse: message.intent.coarse },
  ) ?? 'send';
  return requestMode(intent === 'steer' && message.attachmentIds.length ? 'queue' : intent, flags, running);
}
