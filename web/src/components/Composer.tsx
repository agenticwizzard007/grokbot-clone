import { memo, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { LoaderCircle, Mic, Paperclip, PhoneOff, TextCursorInput } from 'lucide-react';
import type { Bot } from '@shared/types';
import { api } from '../lib/api';
import { acknowledgeSubmission, beginSubmission, pendingSubmission, requireSubmissionReceipt } from '../lib/chatSubmission';
import { composerSendMode, matchesComposerSend, readComposerQueue, restoreFailedComposerSend, writeComposerQueue, type ComposerFiles, type ComposerIntent, type ComposerSend } from '../lib/composerQueue';
import { useConfigUI } from '../configStore';
import { useCustomization } from '../customization/store.js';
import { useStore } from '../store';
import { Icon } from './Icon';
import { Menu } from './Menu';
import { ComposerModelMenu, cycleEffort, toggleFast } from './ComposerModelMenu';
import { isTopEffort, modelSelection, useModels } from '../lib/models';
import { endCall, isCallActive, startCall, useVoice } from '../voice/call';
import { useDictation } from '../voice/dictation';
import { hasOpenModal } from './modals/Modal';
import { detailsReplaceChat, useDetailsReplaceChat } from '../lib/useDetailsLayout';
import { useFreshConversation } from '../lib/useFreshConversation';
import { expectRowsAfterSend } from '../lib/sseWatchdog';
import { takeComposerHold, whenTypingIdle } from '../lib/typingGuard';
import { observeComposerInput, resetInputLatency } from '../lib/inputLatency';
import { useDisplayText } from '../lib/useDisplayText';
import { ACCEPT } from '../lib/uploads';
import { ModelAccessPrompt, useModelAccessMissing } from './ModelAccessPrompt';
import { LimitPausedNotice } from './LimitNotice';
import { isModelAccessNotice } from '../lib/noticeKinds';
import { isInternalRow } from '../lib/audience';
import { AttachmentTray, DropOverlay, addFiles, clearSentAttachments, getDraftAttachments, restoreDraftAttachments, useDraftAttachments, useFileDrop } from './composer/Attachments';
import { clearQueued, enterIntent, isMac, noteQueued, noteSteer, useCoarsePointer } from '../lib/steer';
import { useSteer } from '../lib/steerFlags';
import './composer/steer.css';

const MAX_LINES = 6;
const drafts = new Map<string, string>();
const prefilledDrafts = new Set<string>();
const pendingSends = new Map<string, ComposerSend[]>();
const savedSends = new Map<string, ComposerSend[]>();
const restoredFiles = new Map<string, ComposerFiles>();
const isPendingSend = (key: string, text: string, attachmentIds: string[]) => pendingSends.get(key)?.some(
  send => matchesComposerSend(send, text, attachmentIds),
);
const sendErrors = new Map<string, string>();
const draftListeners = new Set<(key: string) => void>();
const notifyDraft = (key: string) => draftListeners.forEach(listener => listener(key));
function savedMessages(key: string) {
  if (!savedSends.has(key)) {
    let restored = readComposerQueue(key);
    const interrupted = restored.messages.find(message => message.state === 'sending');
    if (interrupted) restored = restoreFailedComposerSend(restored, interrupted.id);
    savedSends.set(key, restored.messages);
    if (restored.messages.length) {
      const editing = restored.messages.find(message => message.state === 'editing');
      // A submitted waiting item belongs to the list, not a second copy in the box.
      const draft = !editing && restored.messages.some(message => matchesComposerSend(message, restored.draft, restored.draftFiles?.attachmentIds ?? [])) ? '' : restored.draft;
      if (!drafts.has(key)) drafts.set(key, draft);
      if (restored.draftFiles) restoredFiles.set(key, restored.draftFiles);
      if (editing) sendErrors.set(key, 'Message delivery was not confirmed. Your text is still here. Try again.');
    }
  }
  return savedSends.get(key)!;
}
const draftText = (key: string) => { savedMessages(key); return drafts.get(key) ?? pendingSubmission(key)?.text ?? ''; };
const reservedAttachments = (messages: ComposerSend[]) => new Set(messages.filter(message => message.state !== 'editing').flatMap(message => message.attachmentIds));
function draftFiles(key: string): ComposerFiles {
  const reserved = reservedAttachments(savedMessages(key));
  const files = getDraftAttachments(key).filter(file => file.uploadId && !reserved.has(file.uploadId));
  return { attachmentIds: files.map(file => file.uploadId!), attachmentNames: files.map(file => file.name), attachmentSizes: files.map(file => file.size) };
}
const persistMessages = (key: string) => writeComposerQueue(key, savedMessages(key), drafts.get(key) ?? '', draftFiles(key));
function isActiveComposer(accountId: string | undefined, botId: string) {
  const state = useStore.getState();
  const ui = useConfigUI.getState();
  return !!accountId && state.user?.id === accountId && state.selectedBotId === botId && !state.modal
    && !(state.detailsOpen && detailsReplaceChat()) && !(state.viewerOpen && !state.viewerMinimized)
    && !hasOpenModal() && ui.view === 'chat' && !ui.appSettings && !ui.botSettings && (!state.mobile || state.mobilePane === 'chat');
}
useStore.subscribe((state, previous) => {
  if (state.user?.id !== previous.user?.id) { resetInputLatency(); drafts.clear(); prefilledDrafts.clear(); pendingSends.clear(); savedSends.clear(); restoredFiles.clear(); sendErrors.clear(); }
});

/** PD-R2-02: put a starting prompt in a Bot's composer draft (kept after any text already there). Nothing is sent. */
export function prefillComposer(botId: string, text: string) {
  const accountId = useStore.getState().user?.id;
  if (!accountId) return;
  const key = `${accountId}:${botId}`;
  const current = drafts.get(key)?.trimEnd() ?? '';
  if (current.includes(text.trim())) return;
  drafts.set(key, current ? `${current}\n${text}` : text);
  prefilledDrafts.add(key);
  notifyDraft(key);
}

/** The Paper placeholder names the Bot; a name too long for the field falls back to "Message" instead of being cut. */
function useFittingPlaceholder(ref: RefObject<HTMLTextAreaElement | null>, full: string, fallback = 'Message') {
  const [fits, setFits] = useState(true);
  useLayoutEffect(() => {
    const el = ref.current;
    const context = el && document.createElement('canvas').getContext('2d');
    if (!el || !context) return;
    const measure = () => {
      const style = getComputedStyle(el);
      const room = el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      setFits(room <= 0 || context.measureText(full).width <= room);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    void document.fonts?.ready.then(measure);
    return () => observer.disconnect();
  }, [ref, full]);
  return fits ? full : fallback;
}

export const Composer = memo(function Composer({ bot, running }: { bot: Bot; running: boolean }) {
  const clean = useDisplayText();
  const accountId = useStore(s => s.user?.id);
  const fontFamily = useCustomization(s => s.effective.theme.font.ui);
  const fontScale = useCustomization(s => s.effective.theme.font.scale);
  const draftKey = `${accountId}:${bot.id}`;
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const mobile = useStore((s) => s.mobile);
  // Phones hide the chat while the Bot list is showing; the box can only be measured once it's on screen.
  const paneVisible = useStore((s) => !s.mobile || s.mobilePane === 'chat');
  const detailsOpen = useStore(s => s.detailsOpen);
  const compactDetails = useDetailsReplaceChat();
  const onScreen = paneVisible && !(detailsOpen && compactDetails);
  const [text, setText] = useState(() => draftText(draftKey));
  const [sending, setSending] = useState(() => pendingSends.has(draftKey));
  const [saved, setSaved] = useState(() => [...savedMessages(draftKey)]);
  const [error, setError] = useState<string | null>(() => sendErrors.get(draftKey) ?? null);
  const [voiceNotice, setVoiceNotice] = useState<string | null>(null);
  const [interim, setInterim] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => ref.current ? observeComposerInput(ref.current) : undefined, [accountId]);
  const measureRef = useRef<{ field: HTMLTextAreaElement; lineHeight?: number } | null>(null);
  const prefillPointerFocus = useRef(false);
  const moreRef = useRef<HTMLButtonElement>(null);
  const dictationCancelRef = useRef<HTMLButtonElement>(null);
  const dictationRange = useRef<{ text: string; start: number; end: number } | null>(null);
  const setModal = useStore((s) => s.setModal);
  // Attachments: the + menu picker, pasted images and files dropped anywhere on the chat.
  const files = useDraftAttachments(draftKey);
  // A submitted upload belongs to its snapshot until acknowledged or explicitly retried.
  const reservedIds = reservedAttachments(saved);
  const availableFiles = files.items.filter(file => !file.uploadId || !reservedIds.has(file.uploadId));
  const availableIds = files.readyIds.filter(id => !reservedIds.has(id));
  const fileInput = useRef<HTMLInputElement>(null);
  const attach = (list: File[]) => { const problem = addFiles(draftKey, bot.id, list); if (problem) setError(problem); };
  // S18 (turn_steer, enter_steers): Steer and Queue while a turn runs. Both off: main's composer.
  const steerFlags = useSteer(s => s.flags);
  const coarse = useCoarsePointer();
  const steering = steerFlags.turnSteer === 'on' && running;
  const hintId = useId();
  const placeholder = useFittingPlaceholder(ref,
    steering ? 'Add to this reply...' : bot.kind === 'room' ? 'Message the room' : `Message ${bot.name}`,
    steering ? 'Add to reply...' : 'Message');
  const mod = isMac() ? '⌘+Enter' : 'Ctrl+Enter';
  const steerHint = coarse ? 'Tap Steer to add to this reply, or Queue to send it after.'
    : `${steerFlags.enterSteers === 'on' ? 'Enter' : mod} to steer this reply. ${steerFlags.enterSteers === 'on' ? mod : 'Enter'} to queue it for after.`;

  // Per-bot drafts.
  // Phones don't take focus on open: it would raise the keyboard over the conversation.
  useEffect(() => {
    const sync = (key: string) => {
      if (key !== draftKey) return;
      const text = draftText(key);
      const restored = restoredFiles.get(key);
      if (restored) {
        restoredFiles.delete(key);
        restoreDraftAttachments(key, bot.id, restored.attachmentIds, restored.attachmentNames, restored.attachmentSizes);
      }
      setText(text); setSending(pendingSends.has(key)); setSaved([...savedMessages(key)]); setError(sendErrors.get(key) ?? null);
    };
    sync(draftKey);
    draftListeners.add(sync);
    let cancelFocus: (() => void) | undefined;
    if (!useStore.getState().mobile && isActiveComposer(accountId, bot.id)) {
      // R2F-005: right after Create, keys still meant for the create form must not land here.
      if (takeComposerHold()) cancelFocus = whenTypingIdle(() => {
        const current = document.activeElement;
        if (isActiveComposer(accountId, bot.id) && (!current || current === document.body)) ref.current?.focus();
      });
      else ref.current?.focus();
    }
    return () => { draftListeners.delete(sync); cancelFocus?.(); };
  }, [draftKey, accountId, bot.id]);
  useEffect(() => {
    drafts.set(draftKey, text);
    if (savedMessages(draftKey).length) {
      try { persistMessages(draftKey); }
      catch (e) { setError((e as Error).message); }
    }
  }, [draftKey, text, files.items]);

  const placePrefillCaret = () => {
    const el = ref.current;
    if (el && prefilledDrafts.has(draftKey)) el.setSelectionRange(el.value.length, el.value.length);
  };
  useLayoutEffect(placePrefillCaret, [draftKey, text]);

  // Keep the measuring field mounted and isolated. Adding/removing it on each
  // key invalidates document styles, including a long conversation's markdown.
  useLayoutEffect(() => {
    const host = document.createElement('div');
    host.setAttribute('aria-hidden', 'true');
    Object.assign(host.style, { position: 'fixed', top: '0', left: '0', width: '0', height: '0', overflow: 'hidden', visibility: 'hidden', contain: 'strict', pointerEvents: 'none' });
    const field = document.createElement('textarea');
    field.tabIndex = -1;
    Object.assign(field.style, { height: '0px', minHeight: '0px', maxHeight: 'none', border: '0px', boxSizing: 'border-box', overflow: 'hidden' });
    host.append(field);
    document.body.append(host);
    measureRef.current = { field };
    return () => { measureRef.current = null; host.remove(); };
  }, []);

  // Auto-grow.
  const grow = useCallback((refreshGeometry = false) => {
    const el = ref.current;
    const measure = measureRef.current;
    if (!el || !measure) return;
    // Hidden (display: none) measures 0; leave the natural one-line height until it's shown.
    if (!el.offsetParent) { el.style.height = ''; return; }
    const composer = el.closest<HTMLElement>('.composer');
    if (!composer) return;
    // Geometry and fonts change on resize, pane/catalog changes or font load,
    // not on each keystroke. Keep their style writes out of the typing path.
    if (refreshGeometry || !measure.lineHeight) {
      const fieldStyle = getComputedStyle(el);
      // Mirror the rendered field, including fractional widths and padding.
      // A single isolated measure avoids resetting the visible field's height
      // on each key, which would also lay out the conversation above it.
      Object.assign(measure.field.style, { font: fieldStyle.font, letterSpacing: fieldStyle.letterSpacing,
        padding: fieldStyle.padding, width: `${el.getBoundingClientRect().width}px` });
      measure.lineHeight = parseFloat(fieldStyle.lineHeight) || 24;
    }
    const lineHeight = measure.lineHeight;
    const max = lineHeight * MAX_LINES;
    measure.field.value = el.value;
    const desired = measure.field.scrollHeight;
    const height = Math.max(lineHeight, Math.min(Math.ceil(desired / lineHeight) * lineHeight, max));
    el.style.height = `${height}px`;
    composer.style.setProperty('--composer-field-height', `${height}px`);
    el.style.overflowY = desired > max ? 'auto' : 'hidden';
  }, []);
  useLayoutEffect(() => grow(true), [onScreen, mobile, fontFamily, fontScale, grow]);
  // Commit the controlled value immediately. Coalesce sizing into one frame
  // instead of forcing layout inside every discrete keyboard event.
  useLayoutEffect(() => {
    const frame = requestAnimationFrame(() => grow());
    return () => cancelAnimationFrame(frame);
  }, [text, grow]);
  // Settings hide the chat pane without unmounting it; measure again when the window or the pane changes.
  const settingsOpen = useConfigUI(s => !!s.appSettings);
  useLayoutEffect(() => grow(true), [settingsOpen, grow]);
  useEffect(() => {
    const resize = () => grow(true);
    window.addEventListener('resize', resize);
    window.visualViewport?.addEventListener('resize', resize);
    document.fonts.addEventListener('loadingdone', resize);
    return () => {
      window.removeEventListener('resize', resize);
      window.visualViewport?.removeEventListener('resize', resize);
      document.fonts.removeEventListener('loadingdone', resize);
    };
  }, [grow]);
  useEffect(() => {
    const composer = ref.current?.closest('.composer');
    if (!composer) return;
    const widths = new Map<Element, number>();
    const observer = new ResizeObserver(entries => {
      let changed = false;
      for (const entry of entries) {
        if (widths.get(entry.target) !== entry.contentRect.width) changed = true;
        widths.set(entry.target, entry.contentRect.width);
      }
      if (changed) grow(true);
    });
    observer.observe(composer);
    // Catalog loads can change the chip width without resizing the outer composer.
    if (ref.current) observer.observe(ref.current);
    const chip = composer.querySelector('.model-pill-anchor');
    if (chip) observer.observe(chip);
    return () => observer.disconnect();
  }, [grow]);

  // The Paper ring reflects the supported, selected effort in either billing mode.
  const catalog = useModels(useShallow(({ provider, billing, defaultModel, byId }) => ({ provider, billing, defaultModel, byId })));
  const { current, effort } = modelSelection(bot, catalog);
  const animated = effort !== null && effort !== 'none';
  const ultra = isTopEffort(effort, current);
  const [flare, setFlare] = useState(false);
  const previousEffort = useRef({ botId: bot.id, effort });
  useEffect(() => {
    const changed = animated && previousEffort.current.botId === bot.id && previousEffort.current.effort !== effort;
    previousEffort.current = { botId: bot.id, effort };
    setFlare(changed);
    if (changed) { const timer = setTimeout(() => setFlare(false), 1400); return () => clearTimeout(timer); }
  }, [bot.id, effort, animated]);

  // ⌘⇧/ cycles the effort, ⌘⇧F toggles Fast (while the composer has focus).
  const area = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || !e.shiftKey || !area.current?.contains(document.activeElement) || !isActiveComposer(accountId, bot.id)) return;
      const m = modelSelection(bot, useModels.getState()).current;
      if (e.code === 'Slash') { e.preventDefault(); cycleEffort(bot, m); }
      else if (e.code === 'KeyF' && useModels.getState().canFast) { e.preventDefault(); toggleFast(bot); }
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [accountId, bot]);

  // ⌘I focuses the prompt.
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'i' && isActiveComposer(accountId, bot.id)) { e.preventDefault(); ref.current?.focus(); }
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [accountId, bot.id]);

  const sendMessages = async (messages: ComposerSend[]) => {
    if (!isActiveComposer(accountId, bot.id)) return;
    const pending = pendingSends.get(draftKey);
    if (pending) {
      pending.push(...messages.filter(message => !pending.some(p => p.id === message.id)));
      notifyDraft(draftKey);
      return;
    }
    const request = [...messages];
    pendingSends.set(draftKey, request);
    if (!savedMessages(draftKey).some(message => message.state === 'editing')) sendErrors.delete(draftKey);
    notifyDraft(draftKey);
    const current = () => useStore.getState().user?.id === accountId && pendingSends.get(draftKey) === request;
    try {
      // New submissions append while a receipt is pending. Only acknowledged entries leave
      // the saved queue; failures and reloads require an explicit retry with the original ID.
      while (request.length) {
        if (!current()) return;
        const message = request[0];
        const { originalText, attachmentIds } = message;
        const live = useStore.getState().live[bot.id];
        const flags = useSteer.getState().flags;
        const mode = composerSendMode(message, flags, !!live?.isRunning);
        const steering = flags.turnSteer === 'on' && !!live?.isRunning;
        const turnStartedAt = live?.startedAt ?? null;
        const t = originalText.trim();
        const sentAt = Date.now();
        message.state = 'sending';
        persistMessages(draftKey);
        const submission = beginSubmission(draftKey, t, attachmentIds, message.id);
        const sent = await api.send(bot.id, t, submission.id, undefined, attachmentIds, mode);
        requireSubmissionReceipt(sent, { botId: bot.id, submissionId: submission.id, text: t, room: bot.kind === 'room' });
        if (!current()) return;
        // Render the durable acknowledgement even if the stream is delayed.
        useStore.getState().upsertRows(bot.id, sent.row.generation, [sent.row]);
        if (steering && sent?.steerId) noteSteer(sent.steerId, sent.status ?? 'pending');
        else if (steering && mode === 'queue' && typeof sent?.row?.seq === 'number') noteQueued(bot.id, sent.row.seq, turnStartedAt);
        acknowledgeSubmission(draftKey, submission.id);
        request.shift();
        savedSends.set(draftKey, savedMessages(draftKey).filter(saved => saved.id !== message.id));
        clearSentAttachments(draftKey, attachmentIds);
        // MF-011: if the event stream stays silent for this Bot, reload its rows once.
        const botId = bot.id;
        expectRowsAfterSend(botId, () => { if (useStore.getState().user?.id === accountId) useStore.getState().loadRows(botId).catch(() => {}); }, { since: sentAt });
        // Notify any newly mounted composer for this bot, preserving drafts edited during the request.
        if (drafts.get(draftKey) === originalText) drafts.delete(draftKey);
        persistMessages(draftKey);
        notifyDraft(draftKey);
      }
    } catch (e) {
      if (current()) {
        const failed = request.find(message => message.state === 'sending');
        if (failed) {
          const restored = restoreFailedComposerSend({ messages: savedMessages(draftKey), draft: drafts.get(draftKey) ?? '', draftFiles: draftFiles(draftKey) }, failed.id);
          savedSends.set(draftKey, restored.messages);
          drafts.set(draftKey, restored.draft);
          restoreDraftAttachments(draftKey, bot.id, failed.attachmentIds, failed.attachmentNames, failed.attachmentSizes);
          try { persistMessages(draftKey); } catch { /* Keep the failed draft in memory if storage is unavailable. */ }
        }
        sendErrors.set(draftKey, (e as Error).message || 'Message failed to send');
      }
    } finally {
      if (current()) { pendingSends.delete(draftKey); notifyDraft(draftKey); }
      if (active.current && isActiveComposer(accountId, bot.id)) ref.current?.focus();
    }
  };

  const send = async (intent: ComposerIntent = 'send') => {
    const originalText = ref.current?.value ?? text;
    if (!isActiveComposer(accountId, bot.id)) return;
    const saved = savedMessages(draftKey);
    const reserved = reservedAttachments(saved);
    const attachmentIds = files.readyIds.filter(id => !reserved.has(id));
    const editing = saved.find(message => message.state === 'editing');
    if (!originalText.trim() && !attachmentIds.length) return;
    if (isPendingSend(draftKey, originalText, attachmentIds)) return;
    if (files.uploading) { setError('Wait for the files to finish uploading.'); return; }
    if (files.failed) { setError('Remove or retry the files that did not upload.'); return; }
    const prior = editing ? { id: editing.id, text: editing.originalText.trim(), attachments: editing.attachmentIds } : pendingSubmission(draftKey);
    const samePrior = prior?.text === originalText.trim() && (prior.attachments ?? []).join() === attachmentIds.join();
    const message: ComposerSend = { originalText, ...draftFiles(draftKey), intent,
      id: samePrior ? prior!.id : crypto.randomUUID() };
    const next = editing ? saved.map(saved => saved.id === editing.id ? message : saved) : [...saved, message];
    // Persist before accepting the submit, including messages still waiting for their turn.
    try { writeComposerQueue(draftKey, next, originalText); }
    catch (e) { setError((e as Error).message); return; }
    savedSends.set(draftKey, next);
    drafts.set(draftKey, originalText);
    await sendMessages([message]);
  };

  const sendQueued = (all: boolean) => {
    if (pendingSends.has(draftKey)) return;
    const queue = savedMessages(draftKey).filter(message => message.state !== 'editing');
    void sendMessages(all ? queue : queue.slice(0, 1));
  };

  const discardMessage = (message: ComposerSend) => {
    if (!isActiveComposer(accountId, bot.id) || pendingSends.has(draftKey)) return;
    const editing = message.state === 'editing';
    const next = savedMessages(draftKey).filter(saved => saved.id !== message.id);
    const files = editing ? draftFiles(draftKey) : message;
    try {
      writeComposerQueue(draftKey, next, editing ? '' : drafts.get(draftKey) ?? '', editing ? undefined : draftFiles(draftKey));
      acknowledgeSubmission(draftKey, message.id);
    } catch (e) { setError((e as Error).message); return; }
    savedSends.set(draftKey, next);
    clearSentAttachments(draftKey, files.attachmentIds);
    if (editing) { drafts.set(draftKey, ''); sendErrors.delete(draftKey); }
    notifyDraft(draftKey);
  };

  const stop = async () => {
    const origin = document.activeElement;
    let moved = false;
    const trackFocus = (event: FocusEvent) => {
      if (event.target !== origin && event.target !== ref.current && event.target !== document.body) moved = true;
    };
    document.addEventListener('focusin', trackFocus);
    try {
      const stopped = await api.interrupt(bot.id);
      // B12.4 (turn_steer on): Stop dropped unapplied steers and queued messages; their text returns to the box.
      clearQueued(bot.id);
      const restore = stopped?.restore?.text?.trim();
      if (restore) {
        const current = draftText(draftKey).trim();
        drafts.set(draftKey, current ? `${restore}\n\n${current}` : restore);
        notifyDraft(draftKey);
      }
      if (!moved && active.current && isActiveComposer(accountId, bot.id)) ref.current?.focus({ preventScroll: true });
    } catch (e) {
      if (active.current && isActiveComposer(accountId, bot.id)) setError((e as Error).message);
    } finally { document.removeEventListener('focusin', trackFocus); }
  };
  const fresh = useFreshConversation(bot.id);

  // Dictation: insert the transcript at the cursor.
  const insertText = (t: string) => {
    setInterim(null);
    const el = ref.current;
    const range = dictationRange.current;
    dictationRange.current = null;
    setText((cur) => {
      const start = range?.text === cur ? range.start : el && document.activeElement === el ? el.selectionStart : cur.length;
      const end = range?.text === cur ? range.end : el && document.activeElement === el ? el.selectionEnd : cur.length;
      const before = cur.slice(0, start);
      const after = cur.slice(end);
      const pre = before && !/\s$/.test(before) ? ' ' : '';
      const post = after && !/^\s/.test(after) ? ' ' : '';
      requestAnimationFrame(() => { if (el) { const pos = before.length + pre.length + t.length; if (!mobile) el.focus(); else moreRef.current?.focus(); el.setSelectionRange(pos, pos); } });
      return before + pre + t + post + after;
    });
  };
  const anyCall = useVoice((s) => isCallActive(s));
  const connecting = useVoice((s) => s.status === 'connecting');
  const callBotId = useVoice((s) => s.botId);
  const inCall = anyCall && !connecting && callBotId === bot.id;
  const switchingCall = anyCall && !connecting && !inCall;
  const dictation = useDictation(insertText, setError, bot.voiceLanguage, {
    contextKey: `${accountId}:${bot.id}:${bot.generation}`, enabled: !anyCall && onScreen,
    onPartial: setInterim, onCancel: () => setInterim(null), onNotice: setVoiceNotice,
  });
  const voiceLabel = connecting ? 'Connecting' : inCall ? `End call with ${bot.name}` : switchingCall ? `Switch call to ${bot.name}` : `Start live voice with ${bot.name}`;
  const wasDictating = useRef(false);
  useEffect(() => {
    const active = dictation.state !== 'idle';
    if (active && (!wasDictating.current || document.activeElement === document.body)) dictationCancelRef.current?.focus();
    // Only restore focus when the removed dictation controls held it. A new call
    // or another chat may already have placed focus where the user needs it.
    if (!active && wasDictating.current && document.activeElement === document.body) moreRef.current?.focus();
    wasDictating.current = active;
  }, [dictation.state]);
  const dictate = () => {
    const el = ref.current;
    dictationRange.current = el ? { text: el.value, start: el.selectionStart, end: el.selectionEnd } : null;
    setError(null); setVoiceNotice(null); setInterim(null);
    dictation.start();
  };
  const voice = () => {
    // Read the store at click time so repeated events cannot toggle pending setup.
    const call = useVoice.getState();
    if (call.status === 'connecting') return;
    // Keep AudioContext creation inside the user gesture; cancellation is synchronous.
    dictation.cancel();
    setError(null);
    try { if (call.status === 'live' && call.botId === bot.id) endCall(); else startCall(bot.id); }
    catch (e) { setError((e as Error).message || 'Could not start live voice'); }
  };

  const range = dictationRange.current;
  let displayedText = text;
  if (interim !== null && range?.text === text) {
    const before = text.slice(0, range.start), after = text.slice(range.end);
    displayedText = before + (before && !/\s$/.test(before) ? ' ' : '') + interim + (after && !/^\s/.test(after) ? ' ' : '') + after;
  }
  const hasText = text.trim().length > 0;
  const hasDraft = hasText || availableFiles.length > 0;
  const sendingDraft = sending && isPendingSend(draftKey, text, availableIds);
  const editing = saved.find(message => message.state === 'editing');
  const queued = saved.filter(message => message.state !== 'editing' && !pendingSends.get(draftKey)?.some(pending => pending.id === message.id));
  // Before a send: no plan or key, so say how to connect one above the composer. When the thread
  // already ends with that prompt (a request ended there), it is not repeated here.
  const accessMissing = useModelAccessMissing(bot.id);
  const endsWithAccessPrompt = useStore(s => {
    if (!accessMissing) return false;
    const rows = Object.values(s.transcripts[bot.id]?.bySeq ?? {});
    for (let i = rows.length - 1; i >= 0; i--) if (!isInternalRow(rows[i])) return isModelAccessNotice(rows[i].body);
    return false;
  });
  const { dropRect } = useFileDrop(area, attach, onScreen);

  return (
    <div className="composer-area" ref={area}>
      <AttachmentTray draftKey={draftKey} items={availableFiles} />
      <DropOverlay rect={dropRect} label="Images, PDFs, documents and text files up to 20 MB" />
      {error && <div className="composer__error" role="alert">{clean(error)} <button type="button" className="link-btn" onClick={() => { sendErrors.delete(draftKey); setError(null); }}>Dismiss</button></div>}
      {editing && <button type="button" className="link-btn composer__discard" disabled={sending} onClick={() => discardMessage(editing)}>Discard message</button>}
      {queued.length > 0 && <section className="composer__recovery" aria-label="Queued messages">
        <ol>{queued.map((message, index) => <li key={message.id}>
          <p>{message.originalText}</p>
          {message.attachmentNames.length > 0 && <span>{message.attachmentNames.join(', ')}</span>}
          <div>
            <button type="button" className="link-btn" disabled={sending || index !== 0} onClick={() => sendQueued(false)}>Send</button>
            <button type="button" className="link-btn" disabled={sending} onClick={() => discardMessage(message)}>Discard</button>
          </div>
        </li>)}</ol>
        <button type="button" className="link-btn" disabled={sending} onClick={() => sendQueued(true)}>Send all</button>
      </section>}
      {voiceNotice && <p role="status">{voiceNotice} <button type="button" className="link-btn" onClick={() => setVoiceNotice(null)}>Dismiss</button></p>}
      {dictation.state !== 'idle' && (
        <div className="composer__dictation">
          <span role="status">{dictation.state === 'starting' ? 'Opening microphone' : dictation.state === 'recording' ? 'Dictating a message' : 'Transcribing message'}</span>
          <div className="composer__dictation-actions">
            {dictation.state === 'recording' && <button type="button" className="link-btn" onClick={dictation.stop} aria-label="Use transcript · stop dictation">Use transcript</button>}
            <button ref={dictationCancelRef} type="button" className="link-btn" onClick={dictation.cancel} aria-label="Cancel dictation">Cancel</button>
          </div>
        </div>
      )}
      <div className={`composer-shell effort-motion${ultra ? ' is-top-effort' : ''}${flare ? ' is-flaring' : ''}`} data-effort={effort ?? undefined}>
      {accessMissing && !endsWithAccessPrompt && <ModelAccessPrompt variant="dock" botId={bot.id} botName={bot.name} />}
      <LimitPausedNotice botId={bot.id} draft={text} />
      {animated && <span className="composer__glow" aria-hidden />}
      <div className={`composer${animated ? ' has-effort' : ''}${ultra ? ' is-ultracode' : ''}${steering ? ' is-steering' : ''}`}>

        <div className="composer__bar">
        <div className="composer__left">
          <span className="composer__plus-anchor">
            <button ref={moreRef} type="button" className="composer__btn" onClick={() => setMenu(!menu)} aria-label="More actions" aria-expanded={menu}>
              <Icon name="composer_plus" opacity={0.56} />
            </button>
            {menu && (
              <Menu
                triggerRef={moreRef}
                placement="above"
                onClose={() => setMenu(false)}
                items={[
                  { label: 'Attach files', hint: 'Images, PDFs, docs', icon: Paperclip, onSelect: () => fileInput.current?.click() },
                  { label: 'New conversation', onSelect: fresh },
                  { label: 'Connect apps', onSelect: () => setModal('apps') },
                  liveVoiceMenuItem(voice, inCall, switchingCall ? bot.name : undefined, connecting),
                  ...(!anyCall && dictation.state === 'idle' ? [{ label: 'Dictate a message', hint: 'Text only', icon: TextCursorInput, onSelect: dictate }] : []),
                ]}
              />
            )}
            <input ref={fileInput} type="file" multiple accept={ACCEPT} hidden tabIndex={-1} aria-hidden
              onChange={(e) => { const list = [...(e.target.files ?? [])]; e.target.value = ''; if (list.length) attach(list); if (!mobile) ref.current?.focus({ preventScroll: true }); }} />
          </span>
        <textarea
          ref={ref}
          className="composer__input"
          rows={1}
          value={displayedText}
          placeholder={placeholder}
          onChange={(e) => { dictation.cancel(); setInterim(null); prefilledDrafts.delete(draftKey); setText(e.target.value); }}
          onFocus={placePrefillCaret}
          onPointerDown={() => { prefillPointerFocus.current = document.activeElement !== ref.current && prefilledDrafts.has(draftKey); }}
          onClick={() => {
            // A pointer's native caret placement follows focus. Restore the initial prefill position
            // after that placement, while later clicks in the focused field can move the caret normally.
            if (prefillPointerFocus.current) placePrefillCaret();
            prefillPointerFocus.current = false;
          }}
          onPaste={(e) => {
            const data = e.clipboardData;
            const list = data.files.length ? [...data.files] : [...data.items].filter(item => item.kind === 'file').map(item => item.getAsFile()).filter((f): f is File => !!f);
            if (!list.length) return;
            e.preventDefault();
            attach(list);
          }}
          onKeyDown={(e) => {
            // D6: Enter steers and Cmd or Ctrl+Enter queues while a turn runs; touch keeps Return as a newline.
            const intent = enterIntent({ key: e.key, shift: e.shiftKey, mod: e.metaKey || e.ctrlKey, composing: e.nativeEvent.isComposing }, { flags: steerFlags, coarse, running });
            if (intent) { e.preventDefault(); void send({ enter: true, mod: e.metaKey || e.ctrlKey, coarse }); }
          }}
          aria-label={`Message ${bot.name}`}
          aria-describedby={steering ? hintId : undefined}
        />
          <ComposerModelMenu bot={bot} />
        </div>
        <div className="composer__right">
          {!hasDraft && !running && <button
            type="button"
            className={`composer__cta composer__voice${inCall ? ' is-in-call' : ''}`}
            aria-label={voiceLabel}
            aria-pressed={inCall}
            aria-busy={connecting}
            disabled={connecting}
            title={connecting ? 'Connecting' : switchingCall ? `End the current call and talk to ${bot.name}` : inCall ? 'End the call; Bot work continues in chat' : `Talk to ${bot.name} live to coordinate work and hear results`}
            onClick={voice}
          >
            {connecting ? <LoaderCircle size={16} className="composer__voice-spinner" aria-hidden /> : inCall ? <PhoneOff size={16} aria-hidden /> : <Icon name="mic" />}
            </button>}
          {steering && coarse && (
            <button type="button" className="composer__cta composer__cta--label composer__queue" onClick={() => send('queue')}
              disabled={sendingDraft || files.uploading || !hasDraft} aria-label="Queue" title="Queue: send after this turn">
              Queue
            </button>
          )}
          {running && !hasDraft ? (
            <button type="button" className={`composer__cta${steering ? ' composer__cta--label' : ''}`} onClick={stop} aria-label="Stop" title="Stop">
              {steering ? 'Stop' : <Icon name="stop" size={14} />}
            </button>
          ) : hasDraft && steering && hasText && !availableFiles.length ? (
            <button type="button" className="composer__cta composer__cta--label" onClick={() => send('steer')}
              disabled={sendingDraft} aria-label="Steer" title={steerTitle(steerFlags.enterSteers === 'on', coarse)}>
              Steer
            </button>
          ) : hasDraft ? (
            <button
              type="button"
              className="composer__cta"
              onClick={() => send()}
              disabled={sendingDraft || files.uploading || (!hasText && !availableIds.length)}
              aria-label="Send"
              title="Send (Enter)"
            >
              <Icon name="arrow_up" size={16} />
            </button>
          ) : null}
        </div>
        </div>
      </div>
      </div>
      {steerFlags.turnSteer === 'on' ? (
        <div className="composer__guidance">
          <p id={hintId} className="composer__steer-hint" style={{ visibility: steering ? undefined : 'hidden' }} aria-hidden={!steering}>{steerHint}</p>
          <p className="composer__note" style={{ visibility: steering ? 'hidden' : undefined }} aria-hidden={steering}>External actions ask first.</p>
        </div>
      ) : <p className="composer__note">External actions ask first.</p>}
    </div>
  );
}, (previous, next) => previous.running === next.running && composerBotKeys.every(key => previous.bot[key] === next.bot[key]));

// These are the Bot fields used by the composer, its model menu and dictation.
// Preview, unread and presence updates belong to the sidebar, not the draft.
const composerBotKeys = ['id', 'name', 'model', 'effort', 'fast', 'voiceLanguage', 'generation'] as const;

/** S18: the Steer button's hint names the keys of the D6 mapping (or the Queue button on touch). */
function steerTitle(enterSteers: boolean, coarse: boolean) {
  if (coarse) return 'Steer: add this to the running turn';
  const mod = isMac() ? 'Cmd+Enter' : 'Ctrl+Enter';
  return enterSteers ? `Steer (Enter). Queue (${mod})` : `Steer (${mod}). Queue (Enter)`;
}

/** The same live-call action is always available, including with a saved draft. */
export function liveVoiceMenuItem(onSelect: () => void, inCall: boolean, switchTo?: string, connecting = false) {
  return { label: connecting ? 'Connecting' : inCall ? 'End live call' : 'Talk live', hint: switchTo ? `Switch to ${switchTo}` : undefined, icon: connecting ? LoaderCircle : inCall ? PhoneOff : Mic, onSelect };
}
