import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { acknowledgeSubmission, beginSubmission, pendingSubmission } from '../web/src/lib/chatSubmission.js';
import { composerSendMode, readComposerQueue, restoreFailedComposerSend, writeComposerQueue, type ComposerSend } from '../web/src/lib/composerQueue.js';

const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
afterEach(() => {
  if (original) Object.defineProperty(globalThis, 'sessionStorage', original);
  else Reflect.deleteProperty(globalThis, 'sessionStorage');
});
function storage() {
  const values = new Map<string, string>();
  const fixture = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: fixture });
  return fixture;
}

test('P-02: uncertain sends retain their ID, edits get a new ID, and late receipts preserve new drafts', () => {
  storage();
  const original = beginSubmission('account:bot', 'Original text');
  assert.deepEqual(pendingSubmission('account:bot'), original);
  assert.deepEqual(beginSubmission('account:bot', 'Original text'), original);
  const edited = beginSubmission('account:bot', 'Edited text');
  assert.notEqual(edited.id, original.id);
  acknowledgeSubmission('account:bot', original.id);
  assert.deepEqual(pendingSubmission('account:bot'), edited);
  acknowledgeSubmission('account:bot', edited.id);
  assert.equal(pendingSubmission('account:bot'), null);
  assert.notEqual(beginSubmission('account:bot', 'Edited text').id, edited.id);
});

test('P-02: pending sends cannot cross account, Bot or tab boundaries', () => {
  storage();
  const first = beginSubmission('account:bot', 'Same text');
  const otherBot = beginSubmission('account:other-bot', 'Same text');
  const otherAccount = beginSubmission('other-account:bot', 'Same text');
  assert.equal(new Set([first.id, otherBot.id, otherAccount.id]).size, 3);
  // A separate tab has its own storage, so accepting its draft cannot erase this tab's retry ID.
  const firstTab = globalThis.sessionStorage;
  storage();
  const otherTab = beginSubmission('account:bot', 'Same text');
  assert.notEqual(otherTab.id, first.id);
  acknowledgeSubmission('account:bot', otherTab.id);
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: firstTab });
  assert.deepEqual(beginSubmission('account:bot', 'Same text'), first);
});

test('P-02: unavailable retry storage prevents submission before any network work', () => {
  const fixture = storage();
  fixture.setItem = () => { throw new Error('Storage unavailable'); };
  assert.throws(() => beginSubmission('account:bot', 'Do work'), /Unable to save this message for retry/);
  assert.equal(pendingSubmission('account:bot'), null);
});

test('only matching durable steer or queue receipts acknowledge a draft', async () => {
  const { requireSubmissionReceipt } = await import('../web/src/lib/chatSubmission.js');
  const sent = { botId: 'bot', submissionId: 'send-1', text: 'Also add prices' };
  const queued = { submissionId: sent.submissionId, row: { botId: 'bot', generation: 1, seq: 2, kind: 'message', body: { type: 'message', role: 'user', text: sent.text } }, jobIds: ['job-1'], status: 'converted' };
  const steer = { ...queued, jobIds: [], steerId: 'steer-1', status: 'pending', row: { ...queued.row, body: { ...queued.row.body, steerId: 'steer-1' } } };
  assert.doesNotThrow(() => requireSubmissionReceipt(queued, sent));
  assert.doesNotThrow(() => requireSubmissionReceipt(steer, sent));
  assert.doesNotThrow(() => requireSubmissionReceipt({ ...queued, jobIds: [] }, { ...sent, room: true }), 'a room message can be durably posted without available responders');
  for (const bad of [null, {}, { ok: true }, { ...queued, jobIds: [] }, { ...queued, submissionId: 'another-send' },
    { ...queued, row: { ...queued.row, botId: 'another-bot' } }, { ...steer, status: 'dropped' }, { ...steer, steerId: 'another-steer' }]) {
    assert.throws(() => requireSubmissionReceipt(bad, sent), /text is still here/);
  }
});

const queued = (id: string, originalText: string): ComposerSend => ({ id, originalText, attachmentIds: [], attachmentNames: [],
  intent: { enter: true, mod: false, coarse: false } });

test('queued snapshots retain their order, attachments and draft without crossing accounts, bots or tabs', () => {
  storage();
  const a = { ...queued('send-a', 'Caption A'), attachmentIds: ['photo-a'], attachmentNames: ['photo.png'] };
  const b = queued('send-b', 'Message B');
  writeComposerQueue('account:bot', [a, b], 'Unsubmitted edit');
  assert.deepEqual(readComposerQueue('account:bot'), { messages: [a, b], draft: 'Unsubmitted edit' });
  assert.equal(readComposerQueue('other:bot').messages.length, 0);
  assert.equal(readComposerQueue('account:other-bot').messages.length, 0);
  assert.equal(pendingSubmission('account:bot'), null, 'restoring a queue does not begin submission');
  writeComposerQueue('account:bot', [b], 'Message B');
  assert.deepEqual(readComposerQueue('account:bot').messages, [b], 'acknowledged snapshots leave recovery storage');
  storage();
  assert.equal(readComposerQueue('account:bot').messages.length, 0);
});

test('queue storage failures keep the previous snapshots intact', () => {
  const fixture = storage();
  const a = queued('send-a', 'Message A'), b = queued('send-b', 'Message B');
  writeComposerQueue('account:bot', [a], a.originalText);
  fixture.setItem = () => { throw new Error('Storage full'); };
  assert.throws(() => writeComposerQueue('account:bot', [a, b], b.originalText), /Unable to save these messages/);
  assert.deepEqual(readComposerQueue('account:bot').messages, [a]);
});

test('retrying a saved snapshot reuses its ID even after another submission used the retry slot', () => {
  storage();
  const a = beginSubmission('account:bot', 'Caption A', ['photo-a']);
  const b = beginSubmission('account:bot', 'Message B');
  assert.notEqual(a.id, b.id);
  assert.deepEqual(beginSubmission('account:bot', a.text, a.attachments, a.id), a);
  assert.deepEqual(pendingSubmission('account:bot'), a);
});

test('deferred keyboard sends resolve current run state and flags, and only their own files force queueing', () => {
  const b = queued('send-b', 'Message B');
  const on = { turnSteer: 'on', enterSteers: 'on' } as const;
  assert.equal(composerSendMode(b, on, false), undefined);
  assert.equal(composerSendMode(b, on, true), 'steer');
  assert.equal(composerSendMode(b, { ...on, enterSteers: 'off' }, true), 'queue');
  assert.equal(composerSendMode(b, { ...on, turnSteer: 'off' }, true), undefined);
  assert.equal(composerSendMode({ ...b, attachmentIds: ['photo-b'] }, on, true), 'queue');
  assert.equal(composerSendMode({ ...b, intent: 'queue' }, on, true), 'queue');
});

test('failure recovery separates the editable photo message from the ordered waiting snapshots', () => {
  storage();
  const a: ComposerSend = { ...queued('send-a', 'Photo A'), state: 'sending', attachmentIds: ['photo-a'], attachmentNames: ['a.png'], attachmentSizes: [68] };
  const b = queued('send-b', 'Message B'), c = queued('send-c', 'Message C');
  const restored = restoreFailedComposerSend({ messages: [a, b, c], draft: c.originalText }, a.id);
  assert.equal(restored.draft, a.originalText);
  assert.equal(restored.messages[0].state, 'editing');
  assert.deepEqual(restored.messages.slice(1), [b, c]);
  assert.deepEqual(restored.draftFiles?.attachmentIds, ['photo-a']);
  assert.equal(a.state, 'sending', 'recovery does not mutate the in-flight snapshot');
  writeComposerQueue('account:bot', restored.messages, restored.draft, restored.draftFiles);
  assert.deepEqual(readComposerQueue('account:bot'), restored);
});

test('replacing an edited failed draft preserves its edits with a new ID and the same photo', () => {
  const a: ComposerSend = { ...queued('send-a', 'Photo A'), state: 'editing', attachmentIds: ['photo-a'], attachmentNames: ['a.png'] };
  const b: ComposerSend = { ...queued('send-b', 'Message B'), state: 'sending' };
  const restored = restoreFailedComposerSend({ messages: [a, b], draft: 'Edited photo A', draftFiles: a }, b.id);
  assert.equal(restored.draft, 'Message B');
  assert.equal(restored.messages[0].originalText, 'Edited photo A');
  assert.deepEqual(restored.messages[0].attachmentIds, ['photo-a']);
  assert.notEqual(restored.messages[0].id, a.id);
  assert.equal(restored.messages[0].state, undefined);
  assert.equal(restored.messages[1].state, 'editing');
});
