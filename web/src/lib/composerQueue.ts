import { enterIntent, requestMode, type SendIntent } from './steerKeys';
import type { ComposerFlags } from './steerFlags';

export type ComposerIntent = SendIntent | { enter: true; mod: boolean; coarse: boolean };
export interface ComposerSend {
  id: string;
  originalText: string;
  attachmentIds: string[];
  attachmentNames: string[];
  intent: ComposerIntent;
}
const storageKey = (key: string) => `swarm.composerQueue:${key}`;

/** Only unacknowledged snapshots are stored. Loading them never starts a request. */
export function readComposerQueue(key: string): { messages: ComposerSend[]; draft: string } {
  try {
    const value = JSON.parse(sessionStorage.getItem(storageKey(key)) ?? 'null');
    const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(s => typeof s === 'string');
    if (typeof value?.draft === 'string' && Array.isArray(value.messages) && value.messages.every((m: ComposerSend) =>
      m && typeof m.id === 'string' && typeof m.originalText === 'string' && strings(m.attachmentIds) && strings(m.attachmentNames)
      && (['send', 'steer', 'queue'].includes(m.intent as string) || (typeof m.intent === 'object' && m.intent?.enter === true
        && typeof m.intent.mod === 'boolean' && typeof m.intent.coarse === 'boolean')))) return value;
  } catch { /* Storage can be unavailable before a session starts. */ }
  return { messages: [], draft: '' };
}

export function writeComposerQueue(key: string, messages: ComposerSend[], draft: string) {
  try {
    if (messages.length) sessionStorage.setItem(storageKey(key), JSON.stringify({ messages, draft }));
    else sessionStorage.removeItem(storageKey(key));
  } catch { throw new Error('Unable to save these messages for retry. Enable browser storage and try again.'); }
}

/** A repeated Enter still refers to the same message after its files have been reserved. */
export const matchesComposerSend = (message: ComposerSend, text: string, newAttachmentIds: string[]) =>
  message.originalText.trim() === text.trim() && (!newAttachmentIds.length || message.attachmentIds.join() === newAttachmentIds.join());

export function composerSendMode(message: ComposerSend, flags: ComposerFlags, running: boolean) {
  const intent = typeof message.intent === 'string' ? message.intent : enterIntent(
    { key: 'Enter', shift: false, mod: message.intent.mod, composing: false },
    { flags, running, coarse: message.intent.coarse },
  ) ?? 'send';
  return requestMode(intent === 'steer' && message.attachmentIds.length ? 'queue' : intent, flags, running);
}
