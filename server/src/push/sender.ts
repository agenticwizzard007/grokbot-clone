/**
 * S28 (PAR-58): who delivers a remote push.
 *
 * Real sends stay disabled. There is no Apple push sender in this build: activePushSender() is
 * null unless a test (or a later change, once the owner supplies the Apple push key through the
 * secure form) installs one with setPushSender. With no sender the dispatch pass sends nothing
 * and records nothing, so items still waiting when a sender arrives get their push then.
 *
 * No credential is read, stored, printed or logged here.
 */
import { createHash } from 'node:crypto';
import { redactText } from '../activity/redact.js';
import type { NeedsYouItem } from '../routes-attention.js';
import type { PushDevice } from './devices.js';

/** The notification as Apple would receive it: the aps dictionary plus the keys the app routes taps with. */
export type PushPayload = {
  aps: { alert: { title: string; body: string }; sound: 'default'; 'thread-id': string };
  /** Same keys as NeedsYouTarget.userInfo in apple/Swarm/NotificationsLogic.swift, so a tap opens the card. */
  needsYouItem: string;
  botId: string;
  type: string;
  seq?: number;
};
export type PushMessage = { collapseId: string; payload: PushPayload };

/**
 * sent: delivered to Apple (or the request may have reached it; never sent twice).
 * gone: Apple says the token is no longer valid; the device is removed.
 * retry: definitely not delivered (refused before sending); tried again on a later pass.
 */
export type PushOutcome = 'sent' | 'gone' | 'retry';

export interface PushSender {
  readonly name: string;
  send(device: PushDevice, message: PushMessage): Promise<PushOutcome>;
}

let sender: PushSender | null = null;

/** The installed sender, or null: real sends are disabled until an Apple push key is supplied. */
export function activePushSender(): PushSender | null { return sender; }

/** Installs (or with null removes) the sender. Tests install FakePushSender. */
export function setPushSender(next: PushSender | null): void { sender = next; }

/** Records pushes instead of sending them. Never touches the network. */
export class FakePushSender implements PushSender {
  readonly name = 'fake';
  readonly sent: { userId: string; deviceId: string; message: PushMessage }[] = [];
  /** Outcome per call; defaults to sent. */
  outcome: (device: PushDevice, message: PushMessage) => PushOutcome = () => 'sent';

  async send(device: PushDevice, message: PushMessage): Promise<PushOutcome> {
    const result = this.outcome(device, message);
    if (result === 'sent') this.sent.push({ userId: device.userId, deviceId: device.id, message });
    return result;
  }

  clear() { this.sent.length = 0; }
}

const NOTICE_PREFIX = 'needs-you.';
const MAX_BODY = 140;

function oneLine(text: string, max: number): string {
  const value = redactText(String(text ?? '')).replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max - 3).trimEnd()}...` : value;
}

/** Apple limits apns-collapse-id to 64 bytes; long item ids collapse on a hash. */
export function collapseIdFor(itemId: string): string {
  const id = NOTICE_PREFIX + itemId;
  return Buffer.byteLength(id) <= 64 ? id : NOTICE_PREFIX + createHash('sha256').update(itemId).digest('hex').slice(0, 40);
}

/** The push for one needs-you item: "<Bot> needs you" and the item's redacted title, as the local notification reads. */
export function pushMessageFor(item: NeedsYouItem): PushMessage {
  const name = oneLine(item.botName, 60);
  const payload: PushPayload = {
    aps: { alert: { title: name ? `${name} needs you` : 'Your bot needs you', body: oneLine(item.title, MAX_BODY) }, sound: 'default', 'thread-id': NOTICE_PREFIX + item.botId },
    needsYouItem: item.id,
    botId: item.botId,
    type: item.type,
  };
  if (typeof item.seq === 'number' && item.seq >= 0) payload.seq = item.seq;
  return { collapseId: collapseIdFor(item.id), payload };
}
