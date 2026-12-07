import { useFullToolDetails } from '../lib/toolDetailsPreference';
import { useActivity } from '../activity/store';
import { stepRecords } from '../activity/stepRecord';
import { RunSummary } from '../activity/RunSummary';
import { useComponentVisible } from '../customization';
import { useCustomization } from '../customization/store';
import { previewMessageRows } from '../lib/previewMessages';
import type { ComponentVisibility } from '@shared/ui-config/registry-components';
import { Page, Card, ButtonGroup } from './layout';
import { prefillComposer } from './Composer';
import { ProviderLabel } from './ProviderMark';
import { api, ApiError } from '../lib/api';
import { configApi } from '../lib/configApi';
import { isContextOverflowNotice, isFailedSendNotice, isModelAccessNotice, isRetriedNotice } from '../lib/noticeKinds';
import { startFreshConversation } from '../lib/useFreshConversation';
import { useConfigUI } from '../configStore';
import { NEEDS_MODEL_ACCESS } from '@shared/lib/model-access';
import { useModels } from '../lib/models';
import { ModelAccessPrompt, useModelAccessDockSpace } from './ModelAccessPrompt';
import { LimitNotice, isLimitNotice } from './LimitNotice';
import { LoadFeedback, PlanFeedback } from './LoadFeedback';
import { MessageSkeleton } from './ChatSkeleton';
import { useDisplayText } from '../lib/useDisplayText';
import { isInternalRow, userFacingLive } from '../lib/audience';
import { AgentSetupCard } from './AgentSetupCard';
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Bot, LiveState, MessageBody, NoticeBody, Row, ToolCallBody } from '@shared/types';
import { BotAvatar, BotAvatarFor } from '../avatar/BotAvatar';
import { clock, dividerLabel } from '../lib/time';
import { useStore } from '../store';
import { ActivityLine } from './ActivityLine';
import { CardRow } from './cards/Cards';
import { Icon } from './Icon';
import { Markdown, preloadMarkdown } from './Markdown';
import { settingsReferenceParts } from '../lib/navigation';
import { appToolLabel } from '@shared/tool-activity';
import { ElapsedTimer, fmtElapsed } from './BrailleSpinner';
import { AgentExchangeGroup } from './AgentExchangeGroup';
import { groupExchanges, type ExchangeGroup } from '../lib/agentExchanges';
import { useAgentExchanges } from '../lib/useAgentExchanges';
import { FlockMark } from './FlockMark';
import { CompletedReplyAnnouncer } from './CompletedReplyAnnouncer';
import { CalendarDays, Check, CircleAlert, CircleX, Clock, Copy, FileText, Globe, LoaderCircle, Mail, PenLine, Sparkles, SquareCheck, TriangleAlert, Wrench, type LucideIcon } from 'lucide-react';
import { toast } from '../lib/toast';
import { MessageAttachments } from './MessageAttachments';
import { stepApprovalOutcome } from '../lib/stepApproval';
import { savedFileLine, savedFileLinksByMessage, outputImages, artifactPreviewUrl, isInlineImage } from '../lib/savedFiles';
import { AgentOutputImages } from './AgentOutputImages';
import { ComputerLiveControl, StepComputerControl, isComputerStep, useComputerLiveVisible } from './ComputerLiveControl';
import { handoffTurnFinished } from '../handoffs/presentation';
import { HandoffRow, type HandoffRowBody } from '../handoffs/HandoffRow';
import { groupReceipts } from '../handoffs/groupReceipts';
import { LoopReceiptGroup } from '../handoffs/LoopReceiptGroup';
import type { ReactNode } from 'react';
import { StepApp, StepDetail } from '../activity/StepExtras';
import { LiveStepLine } from '../activity/LiveStepLine';
import { HeartbeatLine } from '../activity/HeartbeatLine';
import { redactText } from '@shared/activity/redact';
import { SteerTag } from './SteerTag';

type Item =
  | { kind: 'exchange'; key: string; group: ExchangeGroup }
  | { kind: 'divider'; key: string; ts: number }
  | { kind: 'group'; key: string; side: 'left' | 'right'; from?: MessageBody['from']; rows: Row[]; runRows?: Row[]; failed?: Row }
  | { kind: 'failed'; key: string; row: Row }
  | { kind: 'steps'; key: string; rows: Row[] }
  | { kind: 'row'; key: string; row: Row };

const DIVIDER_GAP = 60 * 60 * 1000;
/** Row key of the live reply preview; above any real seq. */
const DRAFT_SEQ = 2 ** 52;

const isFailedSend = (row: Row) => isFailedSendNotice(row.body);
const GROUP_GAP = 5 * 60 * 1000;

/** Turns rows into render items: date dividers, grouped bubbles, collapsed tool-call steps, cards, events. */
function buildItems(rows: Row[], exchanges: ExchangeGroup[], separateReplies: Set<number>): Item[] {
  const items: Item[] = [];
  // Agent reply groups are keyed by their run, so the live preview and the validated reply that
  // replaces it are the same group (no remount, nothing moves).
  const jobGroups = new Map<string, number>();
  let prevTs = 0;
  const entries = [...rows.map(row => ({ at: row.createdAt, row, exchange: null as ExchangeGroup | null })), ...exchanges.map(exchange => ({ at: exchange.createdAt, row: null as Row | null, exchange }))].sort((a, b) => a.at - b.at);
  for (const entry of entries) {
    const key = entry.row ? `r${entry.row.seq}` : `e${entry.exchange!.id}`;
    // A run resumed after an app restart continues its own run log, even after a long pause.
    const continuing = continuesRun(items[items.length - 1], entry.row);
    if (!continuing && (!prevTs || entry.at - prevTs > DIVIDER_GAP)) items.push({ kind: 'divider', key: `d${key}`, ts: entry.at });
    prevTs = entry.at;
    if (entry.exchange) { items.push({ kind: 'exchange', key, group: entry.exchange }); continue; }
    const row = entry.row!;
    const last = items[items.length - 1];
    const b = row.body;
    // The resume note sits inside the run log as a divider; the resumed steps continue the same log.
    if (continuing && b.type === 'notice' && last?.kind === 'group') { last.runRows!.push(row); continue; }
    if (b.type === 'tool-call') {
      const openRun = last?.kind === 'group' && last.side === 'left' && !last.rows.length && last.runRows?.at(-1)?.body.jobId === b.jobId ? last : undefined;
      if (last?.kind === 'steps') last.rows.push(row);
      else if (openRun) openRun.runRows!.push(row);
      else if (b.jobId) {
        // A run's first step opens its reply group, so the reply that follows joins the same
        // group in place: the run log is never moved or remounted when the reply starts.
        const n = jobGroups.get(b.jobId) ?? 0;
        jobGroups.set(b.jobId, n + 1);
        items.push({ kind: 'group', key: `gj${b.jobId}:${n}`, side: 'left', rows: [], runRows: [row] });
      } else items.push({ kind: 'steps', key: `s${row.seq}`, rows: [row] });
      continue;
    }
    if (b.type === 'message') {
      // Blank model deltas do not replace the processing flock with a bubble.
      if (b.role === 'assistant' ? !b.text.trim() : !b.text && !b.streaming && !b.attachments?.length) continue;
      const side = b.role === 'user' && (!b.from || b.from.kind === 'voice' || isText(b.from.kind)) ? 'right' : 'left';
      const sender = b.from ? `${b.from.kind}:${b.from.id}` : b.role;
      const lastRow = last?.kind === 'group' ? last.rows[last.rows.length - 1] : null;
      const lastBody = lastRow?.body as MessageBody | undefined;
      const lastSender = lastBody ? (lastBody.from ? `${lastBody.from.kind}:${lastBody.from.id}` : lastBody.role) : null;
      if (side === 'left' && !b.from && last?.kind === 'group' && last.side === 'left' && !last.rows.length && last.runRows?.at(-1)?.body.jobId === b.jobId) last.rows.push(row);
      else if (last?.kind === 'group' && !last.failed && lastSender === sender && lastRow?.body.jobId === row.body.jobId && !separateReplies.has(row.seq) && row.createdAt - lastRow!.createdAt < GROUP_GAP) last.rows.push(row);
      else {
        const runRows = side === 'left' && last?.kind === 'steps' && last.rows.at(-1)?.body.jobId === b.jobId ? last.rows : undefined;
        if (runRows) items.pop();
        const n = side === 'left' && b.jobId ? jobGroups.get(b.jobId) ?? 0 : -1;
        if (n >= 0) jobGroups.set(b.jobId!, n + 1);
        items.push({ kind: 'group', key: n >= 0 ? `gj${b.jobId}:${n}` : `g${row.seq}`, side, from: b.from, rows: [row], runRows });
      }
      continue;
    }
    // A retried failure re-ran on the same message: the bubble stays single and loses its failure.
    if (b.type === 'notice' && isFailedSend(row) && isRetriedNotice(b)) continue;
    if (b.type === 'notice' && isFailedSend(row)) {
      // Mark the user's message when it is still the latest item; otherwise show the request itself.
      const mine = last?.kind === 'group' && last.side === 'right' && !last.failed ? last : undefined;
      const lastBody = mine?.rows[mine.rows.length - 1].body;
      if (mine && lastBody?.type === 'message' && lastBody.text === b.retry?.text) mine.failed = row;
      else items.push({ kind: 'failed', key: `f${row.seq}`, row });
      continue;
    }
    items.push({ kind: 'row', key: `r${row.seq}`, row });
  }
  return items;
}

const isResumeNote = (row: Row) => row.body.type === 'notice' && !!row.body.resumed && !row.body.checkpoint;
/** The row continues the open run log of its job: a resume note or a step after it. */
function continuesRun(last: Item | undefined, row: Row | null) {
  if (!row || last?.kind !== 'group' || last.side !== 'left' || last.rows.length || !last.runRows?.length) return false;
  const jobId = last.runRows.at(-1)!.body.jobId;
  if (!jobId || row.body.jobId !== jobId) return false;
  return isResumeNote(row) || (row.body.type === 'tool-call' && last.runRows.some(isResumeNote));
}

function cornerClass(i: number, n: number) {
  if (n < 2) return '';
  if (i === 0) return ' is-first';
  if (i === n - 1) return ' is-last';
  return ' is-mid';
}

const Bubble = memo(function Bubble({ row, side, pos, botName, savedFileLinks, failed }: { row: Row; side: 'left' | 'right'; pos: string; botName: string; savedFileLinks?: string[]; failed?: boolean }) {
  const b = row.body as MessageBody;
  const clean = useDisplayText();
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    // Measure before deferring layout, so prepended and searched history keeps
    // its exact space. A whole sender group can span hundreds of messages.
    const observer = new ResizeObserver(([entry]) => {
      if (!entry || entry.contentRect.height <= 0) return;
      element.style.containIntrinsicHeight = `auto ${entry.contentRect.height}px`;
    });
    observer.observe(element);
    // Skip rendering only once the bubble has left the view. Turning it on for a bubble on screen
    // hid its content for a frame, and the content then counted as moving in from 0,0 (layout shift).
    const away = new IntersectionObserver(entries => {
      if (entries.some(entry => !entry.isIntersecting) && element.style.containIntrinsicHeight) {
        element.style.contentVisibility = 'auto';
        away.disconnect();
      }
    }, { root: element.closest('.transcript') });
    away.observe(element);
    return () => { observer.disconnect(); away.disconnect(); };
  }, []);
  return (
    <div ref={ref} className={`bubble-wrap is-${side}`} data-row-seq={row.seq}>
      <div className={`bubble is-${side === 'right' ? 'user' : 'agent'}${pos}${b.streaming ? ' is-streaming' : ''}${failed ? ' is-failed' : ''}`}>
        <div className="bubble__sender">{side === 'right' ? 'You' : clean(b.from?.name || botName)}</div>
        {side === 'right' ? (b.text || !b.attachments?.length) && <div className="bubble__plain">{b.text}</div> : <Markdown text={clean(b.text) || ' '} savedFileLinks={savedFileLinks} />}
        {b.attachments && b.attachments.length > 0 && <MessageAttachments attachments={b.attachments} />}
        {side === 'right' && <SteerTag row={row} />}
        {b.interrupted && <div className="bubble__interrupted">Interrupted reply</div>}
        {b.citations && b.citations.length > 0 && (
          <div className="bubble__cites">
            {b.citations.slice(0, 6).map((c, i) => {
              let host = c.url;
              try { host = new URL(c.url).hostname.replace(/^www\./, ''); } catch { /* keep */ }
              return <a key={i} className="cite-chip" href={c.url} target="_blank" rel="noreferrer noopener" title={clean(c.title ?? c.url)}>{clean(host)}</a>;
            })}
          </div>
        )}
      </div>
      {/* While a reply streams, the copy button keeps its space (hidden), so finishing never moves the reply. */}
      {b.streaming ? <span className="bubble__copy bubble__copy--reserved" aria-hidden="true" style={{ visibility: 'hidden' }}><Copy size={16} aria-hidden /></span>
        : <button type="button" className="bubble__copy" aria-label="Copy message" title="Copy message" onClick={async () => {
        try { await navigator.clipboard.writeText(side === 'right' ? b.text : clean(b.text)); toast('Copied'); }
        catch { toast('Could not copy. Select the text and copy it.', { tone: 'error' }); }
      }}><Copy size={16} aria-hidden /></button>}
      <span className="bubble__time">{clock(row.createdAt)}</span>
    </div>
  );
});

/** A small speech-bubble mark for messages that arrived by text. */
function TextMark() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden style={{ opacity: 0.56 }}>
      <path fill="currentColor" d="M12 3C6.5 3 2 6.7 2 11.3c0 2.5 1.3 4.7 3.4 6.2-.2 1.3-.8 2.6-1.8 3.5 1.9-.1 3.7-.8 5-1.9 1.1.3 2.2.5 3.4.5 5.5 0 10-3.7 10-8.3S17.5 3 12 3z" />
    </svg>
  );
}

const isText = (kind: NonNullable<MessageBody['from']>['kind']) => kind === 'imessage' || kind === 'sms' || kind === 'whatsapp';

function AgentMessageHeading({ bot, from }: { bot: Bot; from?: MessageBody['from'] }) {
  const sender = useStore(s => from?.kind === 'bot' ? s.bots.find(b => b.id === from.id) : undefined);
  const clean = useDisplayText();
  return <div className="agent-message__heading"><BotAvatarFor bot={sender ?? bot} size={28} /><span>{clean(from?.name || bot.name)}</span></div>;
}

function SenderLabel({ from }: { from: NonNullable<MessageBody['from']> }) {
  const clean = useDisplayText();
  const bot = useStore((s) => (from.kind === 'bot' ? s.bots.find((b) => b.id === from.id) : undefined));
  return (
    <div className="sender-label">
      {bot ? <BotAvatarFor bot={bot} size={16} /> : from.kind === 'routine' ? <Icon name="clock" size={12} opacity={0.56} /> : from.kind === 'voice' ? <Icon name="voice_a" size={12} opacity={0.56} /> : isText(from.kind) ? <TextMark /> : <BotAvatar shape="blob" color="gray" size={16} />}
      <span>{from.kind === 'routine' ? `Routine · ${clean(from.name)}` : from.kind === 'voice' ? 'Asked on a voice call' : from.kind === 'imessage' ? 'Sent by iMessage' : from.kind === 'sms' ? 'Sent by SMS' : from.kind === 'whatsapp' ? 'Sent by WhatsApp' : `From ${clean(from.name)}`}</span>
    </div>
  );
}

/** Paper run log: one 14px icon per step, by outcome first and then by kind of tool. */
function stepIcon(name: string, status: string): LucideIcon {
  if (status === 'running') return LoaderCircle;
  if (status === 'queued' || status === 'awaiting-approval') return Clock;
  if (status === 'error' || status === 'denied' || status === 'expired') return CircleX;
  if (status === 'uncertain' || status === 'interrupted') return CircleAlert;
  if (/mail/i.test(name)) return Mail;
  if (/search|web|browse|fetch|url/i.test(name)) return Globe;
  if (/task/i.test(name)) return SquareCheck;
  if (/skill/i.test(name)) return Sparkles;
  if (/file|read|write|doc|note|page/i.test(name)) return FileText;
  return Wrench;
}

function Steps({ rows: logRows, visibility, computerSeq, reply = '' }: { rows: Row[]; visibility: ComponentVisibility; computerSeq?: number; reply?: string }) {
  const clean = useDisplayText();
  // A resume note is a divider in the log, not a step: numbering and counts continue across it.
  const rows = useMemo(() => logRows.filter(r => r.body.type === 'tool-call'), [logRows]);
  const resumedAt = useMemo(() => new Map(logRows.flatMap((r, i) => isResumeNote(r) ? [[logRows.slice(i + 1).find(next => next.body.type === 'tool-call')?.seq ?? -1, r] as const] : [])), [logRows]);
  const full = useFullToolDetails();
  const byKey = useActivity(s => s.byKey);
  const records = useMemo(() => stepRecords(rows, byKey), [rows, byKey]);
  const [open, setOpen] = useState(full || visibility === 'show');
  useEffect(() => { setOpen(full || visibility === 'show'); }, [full, visibility]);
  const decisions = useStore(s => s.approvalDecisions);
  // Keep execution visible even when the user collapses completed history.
  const visible = open ? rows : rows.filter(r => stepApprovalOutcome(r.body as ToolCallBody, decisions)
    || ['queued', 'running', 'awaiting-approval', 'uncertain', 'interrupted', 'error'].includes((r.body as ToolCallBody).status));
  const n = rows.length;
  const statuses = rows.map(r => stepApprovalOutcome(r.body as ToolCallBody, decisions)?.status ?? (r.body as ToolCallBody).status);
  // The run is still working between steps too (the model is deciding the next one), so the
  // live tail follows the run itself, not only a step in progress.
  const runId = rows.at(-1)?.body.jobId;
  const runActive = useStore(s => { const live = s.live[rows[0]?.botId ?? '']; return !!runId && !!live?.isRunning && live.runId === runId; });
  const active = runActive || statuses.some(s => ['queued', 'running', 'awaiting-approval'].includes(s));
  const Summary = active ? LoaderCircle
    : statuses.some(s => !['done', 'allowed', 'always', 'denied'].includes(s)) ? CircleAlert : Check;
  if (visibility === 'hide' && !full) return null;
  return (
    <div className={`steps${open ? ' is-open' : ''}`} data-run-job={runId}>
      <button type="button" className="steps__toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
        <Summary size={14} aria-hidden className={`steps__status${Summary === Check ? ' is-done' : ''}`} />
        <span>Run log · {n} {n === 1 ? 'step' : 'steps'}</span>
        <Icon name="chev_down" size={14} opacity={0.66} className="steps__chev" />
      </button>
      {open && <RunSummary events={records} reply={reply} complete={!active && !!reply} />}
      {rows.map(row => {
        // Images show inline in the reply instead (RunImages); other files keep this line.
        const saved = savedFileLine(row.body);
        return saved && <div key={row.seq} className="saved-file-result" data-row-seq={row.seq}>
          <span>Saved {saved.filename} to Artifacts.</span>
          <a href={saved.href}>View Artifacts</a>
        </div>;
      })}
      {!open && active ? <LiveStepsTail rows={rows} /> : visible.length > 0 && (
        <ul className="steps__list">
          {visible.map((r) => {
            const c = r.body as ToolCallBody;
            const outcome = stepApprovalOutcome(c, decisions);
            const StepIcon = stepIcon(c.name, outcome?.status ?? c.status);
            const resumed = resumedAt.get(r.seq);
            return <Fragment key={c.callId}>
            {resumed && open && <li className="step step--divider" data-row-seq={resumed.seq} data-resumed-divider>{clean((resumed.body as NoticeBody).text)}</li>}
            <li className={`step is-${outcome?.status ?? c.status}`}>
              <StepIcon size={14} aria-hidden className="step__icon" />
              <StepApp botId={r.botId} generation={r.generation} seq={r.seq} />
              <span className="step__label">{clean(redactText(appToolLabel(c.name, c.args) ?? c.label))}</span>
              {outcome ? <span className="step__summary">{outcome.label}</span> : <>
              {c.status === 'running' && <span className="step__summary">Running · <ElapsedTimer since={c.startedAt ?? r.createdAt} /></span>}
              {c.status === 'queued' && <span className="step__summary">Queued</span>}
              {c.status === 'awaiting-approval' && <span className="step__summary">Waiting for approval</span>}
              {c.status === 'done' && <span className="step__summary">Done{c.startedAt !== undefined && c.completedAt !== undefined ? ` · ${fmtElapsed(c.completedAt - c.startedAt)}` : ''}</span>}
              {c.status === 'error' && <span className="step__summary">Failed{c.startedAt !== undefined && c.completedAt !== undefined ? ` · ${fmtElapsed(c.completedAt - c.startedAt)}` : ''}</span>}
              {c.status === 'denied' && <span className="step__summary">Not allowed</span>}
              {c.status === 'uncertain' && <span className="step__summary">Result unknown</span>}
              {c.status === 'interrupted' && <span className="step__summary">Interrupted</span>}
              </>}
              {c.screenshot && <img className="step__shot" src={c.screenshot} alt="" />}
              {r.seq === computerSeq && <StepComputerControl botId={r.botId} />}
              <StepDetail row={r} event={records.find(e => e.seq === r.seq)} defaultOpen={full && open} />
            </li>
            </Fragment>;
          })}
          {open && resumedAt.has(-1) && <li className="step step--divider" data-row-seq={resumedAt.get(-1)!.seq} data-resumed-divider>{clean((resumedAt.get(-1)!.body as NoticeBody).text)}</li>}
        </ul>
      )}
    </div>
  );
}

/** How many of the newest steps the collapsed run log shows while the run works. */
export const LIVE_STEP_SLOTS = 3;

/** One short line per step for the live tail: what ran and how it went, without details or screenshots. */
function liveStepSummary(c: ToolCallBody, outcome: ReturnType<typeof stepApprovalOutcome>, createdAt: number): ReactNode {
  if (outcome) return outcome.label;
  if (c.status === 'running') return <>Running · <ElapsedTimer since={c.startedAt ?? createdAt} /></>;
  if (c.status === 'queued') return 'Queued';
  if (c.status === 'awaiting-approval') return 'Waiting for approval';
  if (c.status === 'done') return `Done${c.startedAt !== undefined && c.completedAt !== undefined ? ` · ${fmtElapsed(c.completedAt - c.startedAt)}` : ''}`;
  if (c.status === 'error') return 'Failed';
  if (c.status === 'denied') return 'Not allowed';
  if (c.status === 'uncertain') return 'Result unknown';
  if (c.status === 'interrupted') return 'Interrupted';
  return null;
}

/**
 * The collapsed run log while a run works: the newest few steps, newest at the bottom, in a
 * fixed-height area. Every slot is reserved from the first step and keeps its box; only the
 * content inside a slot changes (and fades in), so a new step never moves anything on screen.
 */
function LiveStepsTail({ rows }: { rows: Row[] }) {
  const clean = useDisplayText();
  const decisions = useStore(s => s.approvalDecisions);
  const tail = rows.slice(-LIVE_STEP_SLOTS);
  return <ol className="steps__live" aria-label="Latest steps" data-live-steps={tail.length}>
    {Array.from({ length: LIVE_STEP_SLOTS }, (_, slot) => {
      const r = tail[slot];
      if (!r) return <li key={slot} className="steps__live-slot" aria-hidden="true" />;
      const c = r.body as ToolCallBody;
      const outcome = stepApprovalOutcome(c, decisions);
      const status = outcome?.status ?? c.status;
      const StepIcon = stepIcon(c.name, status);
      return <li key={slot} className="steps__live-slot">
        <span key={c.callId} className={`step step--live is-${status}`} data-row-seq={r.seq}>
          <StepIcon size={14} aria-hidden className="step__icon" />
          <StepApp botId={r.botId} generation={r.generation} seq={r.seq} />
          <span className="step__label">{clean(redactText(appToolLabel(c.name, c.args) ?? c.label))}</span>
          <span className="step__summary">{liveStepSummary(c, outcome, r.createdAt)}</span>
        </span>
      </li>;
    })}
  </ol>;
}

/**
 * Images the run saved, in the agent's reply group right after the run log and before the reply
 * text. They stay outside the collapsible log (and show when the log is hidden), and sit above the
 * text so a reply streaming in below never moves them.
 */
const RunImages = memo(function RunImages({ rows }: { rows: Row[] }) {
  const images = useMemo(() => outputImages(rows), [rows]);
  return images.length ? <AgentOutputImages images={images} /> : null;
});

/**
 * Runs a failed request again on its original message: the server keys the retry by this notice,
 * so it never adds a second user bubble and a double tap starts one run. Only the owner's tap retries.
 */
function useNoticeRetry(row: Row) {
  const b = row.body;
  const [retrying, setRetrying] = useState(false);
  const [tapped, setTapped] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  const retried = tapped || isRetriedNotice(b);
  const running = useStore(s => s.live[row.botId]?.isRunning);
  const retry = async () => {
    if (b.type !== 'notice' || !b.retry || retrying || retried) return;
    setRetrying(true); setRetryError(null);
    try {
      await api.retryRow(row.botId, row.seq);
      setTapped(true);
      await useStore.getState().loadRows(row.botId, { resync: true });
    } catch (error) {
      // No plan or key now: show the connect prompt above the composer instead of an error.
      if (error instanceof ApiError && error.code === NEEDS_MODEL_ACCESS) useModels.setState({ access: 'none' });
      else setRetryError((error as Error).message);
    }
    finally { setRetrying(false); }
  };
  return { retry, retrying, retried, retryError, running };
}

/** Paper error pattern: the caption under a failed message is the retry control. */
function FailedSendCaption({ notice }: { notice: Row }) {
  const clean = useDisplayText();
  const { retry, retrying, retried, retryError, running } = useNoticeRetry(notice);
  const text = notice.body.type === 'notice' ? clean(notice.body.text) : '';
  const caption = retrying ? 'Retrying...' : retried ? 'Retried' : /^not sent\b/i.test(text) ? 'Not sent. Tap to retry' : `${text} Tap to retry`;
  return <div className="failed-send" data-row-seq={notice.seq}>
    <button type="button" className="failed-send__retry" aria-label={retrying ? 'Retrying...' : retried ? 'Retried' : 'Retry'} disabled={retrying || retried || running} onClick={() => void retry()}>
      <TriangleAlert size={12} aria-hidden /><span>{caption}</span>
    </button>
    {retryError && <div className="failed-send__error" role="alert">{retryError}</div>}
  </div>;
}

/** A failed request whose message is not the latest item still shows the text that failed. */
function FailedSend({ notice }: { notice: Row }) {
  const text = notice.body.type === 'notice' ? notice.body.retry?.text ?? '' : '';
  return <div className="group is-right">
    <div className="bubble-wrap is-right"><div className="bubble is-user is-failed"><div className="bubble__plain">{text}</div></div></div>
    <FailedSendCaption notice={notice} />
  </div>;
}

const SystemRow = memo(function SystemRow({ row }: { row: Row }) {
  const clean = useDisplayText();
  const b = row.body;
  const receipt = row.kind === 'handoff' ? b as unknown as HandoffRowBody : undefined;
  const otherBotName = useStore(state => state.bots.find(bot => bot.id === receipt?.otherBotId)?.name);
  const botName = useStore(state => state.bots.find(bot => bot.id === row.botId)?.name);
  const { retry, retrying, retried, retryError, running } = useNoticeRetry(row);
  if (receipt) return <div className="ho-receipt-wrap" data-row-seq={row.seq}><HandoffRow body={receipt} otherBotName={otherBotName} /></div>;
  if (isModelAccessNotice(b)) return <ModelAccessPrompt variant="notice" botId={row.botId} seq={row.seq} botName={botName} />;
  if (isLimitNotice(b)) return <LimitNotice row={row} />;
  if (b.type === 'event') return <div className="system-event" data-row-seq={row.seq}><Markdown text={clean(b.text)} />{b.ref?.startsWith('#loop/') && <a href={b.ref.split('?')[0]}>View loop</a>}</div>;
  if (b.type === 'notice' && b.checkpoint) return <CheckpointCard row={row} report={b.checkpoint} rerun={b.rerun} />;
  // A run that resumed after an app restart keeps one quiet line, with no Retry: it is already running again.
  if (b.type === 'notice' && b.resumed) return <div className="system-event" data-row-seq={row.seq} data-recovery-job={b.jobId} data-resumed-note><NoticeText text={clean(b.text)} /></div>;
  if (b.type === 'notice') return <Card className={`notice is-${b.tone ?? 'info'}`} data-row-seq={row.seq} data-recovery-job={b.recovery?.jobId}>
    <NoticeText text={b.text === 'Stopped.' ? 'Request interrupted. Send again to retry.' : clean(redactText(b.text))} />
    {b.credits && <div className="credit-notice">
      <p><ProviderLabel provider={b.credits.provider}>{b.credits.provider}</ProviderLabel> could not fund this request. Check your API balance or wait for other requests to finish, then retry.</p>
      {b.credits.billingUrl && <a href={b.credits.billingUrl} target="_blank" rel="noopener noreferrer">Manage {b.credits.provider} credits</a>}
      <details className="recovery-activity"><summary>Provider error details</summary><p>{b.credits.details}</p></details>
    </div>}
    {b.retry && <button type="button" className="btn btn--secondary notice__retry" disabled={retrying || retried || running} onClick={() => void retry()}>{retrying ? 'Retrying...' : retried ? 'Retried' : 'Retry'}</button>}
    {retryError && <div role="alert">{retryError}</div>}
    {isContextOverflowNotice(b) && <div className="notice__actions">
      <button type="button" className="btn btn--secondary notice__action" onClick={() => void startFreshConversation(row.botId)}>New chat</button>
      <button type="button" className="btn btn--secondary notice__action" onClick={() => useConfigUI.getState().openBotSettings(row.botId, 'general')}>Switch model</button>
    </div>}
    {b.rerun && <RunAgainButton routineId={b.rerun.routineId} />}
    {b.recovery && <details className="recovery-activity">
      <summary>Review activity</summary>
      {b.recovery.activity.length ? <ul>{b.recovery.activity.map((step, index) => <li key={index}>
        <strong>{clean(step.label)}</strong>: {recoveryStatus[step.status]}
        {step.summary && <div>{clean(step.summary)}</div>}
      </li>)}</ul> : <p>No tool actions were recorded for this request.</p>}
    </details>}
  </Card>;
  // display: contents keeps the card layout unchanged while giving deep links (search, Tasks) an anchor.
  if (b.type === 'card') return <div data-row-seq={row.seq} style={{ display: 'contents' }}><CardRow row={row} /></div>;
  return null;
});

function CheckpointCard({ row, report, rerun }: { row: Row; report: NonNullable<import('@shared/types').NoticeBody['checkpoint']>; rerun?: import('@shared/types').NoticeBody['rerun'] }) {
  const [state, setState] = useState<'idle' | 'starting' | 'resumed'>('idle');
  const [error, setError] = useState('');
  const resume = async () => {
    setState('starting'); setError('');
    try { await api.resumeCheckpoint(row.botId, report.jobId); setState('resumed'); }
    catch (e) { setState('idle'); setError(e instanceof Error ? e.message : 'Could not resume. Please try again.'); }
  };
  return <Card className="notice is-warn checkpoint-card" data-row-seq={row.seq} data-recovery-job={report.jobId}>
    <p>{report.reason}</p>
    <strong style={{ display: 'block', marginTop: 12 }}>Completed</strong>
    {report.completed.length ? <ol>{report.completed.map(step => <li key={step.callId} value={step.step}>
      <span>{step.tool}: {step.resultSummary || 'Completed'}</span>
      {step.url && /^https?:\/\//i.test(step.url) && <div><a href={step.url} target="_blank" rel="noopener noreferrer">{step.title || step.url}</a></div>}
      {isInlineImage(step.screenshot) && <a href={artifactPreviewUrl(step.screenshot.artifactId)} target="_blank" rel="noopener noreferrer"><img src={artifactPreviewUrl(step.screenshot.artifactId)} alt={`Screenshot after ${step.tool}`} loading="lazy" style={{ maxWidth: '100%', width: 160, maxHeight: 100, objectFit: 'contain' }} /></a>}
    </li>)}</ol> : <p>No completed steps recorded.</p>}
    {report.failed?.length ? <><strong style={{ display: 'block', marginTop: 12 }}>Failed</strong>
      <ol>{report.failed.map(step => <li key={step.callId} value={step.step}>{step.tool}: {step.resultSummary || 'Returned an error.'}</li>)}</ol></> : null}
    <strong style={{ display: 'block', marginTop: 12 }}>Unknown</strong>
    {report.unknown.length ? <ol>{report.unknown.map(step => <li key={step.callId} value={step.step}>{step.tool}: the process stopped before its outcome was confirmed.</li>)}</ol> : <p>No action has an unknown outcome.</p>}
    <strong style={{ display: 'block', marginTop: 12 }}>Remaining</strong><p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{report.remaining}</p>
    {report.resumable && <button type="button" className="btn btn--secondary" disabled={state !== 'idle'} onClick={() => void resume()}>{state === 'starting' ? 'Resuming...' : state === 'resumed' ? 'Resumed' : 'Resume'}</button>}
    {rerun && <RunAgainButton routineId={rerun.routineId} />}
    <p>{report.resumable ? 'Resume verifies the checkpoint before continuing.' : 'This checkpoint cannot be resumed from here. Send a new message to continue.'}</p>
    {error && <div role="alert">{error}</div>}
  </Card>;
}

/** B6.5: a routine run a restart stopped after a write. The person checks first, then runs the routine once more. */
function RunAgainButton({ routineId }: { routineId: string }) {
  const [state, setState] = useState<'idle' | 'running' | 'done'>('idle');
  const [error, setError] = useState('');
  const run = async () => {
    if (state !== 'idle') return;
    setState('running'); setError('');
    try { await configApi.runRoutine(routineId); setState('done'); }
    catch (e) { setError((e as Error).message); setState('idle'); }
  };
  return <div className="notice__actions">
    <button type="button" className="btn btn--secondary notice__action" disabled={state !== 'idle'} onClick={() => void run()}>{state === 'running' ? 'Starting...' : state === 'done' ? 'Started' : 'Run it again'}</button>
    {error && <div role="alert">{error}</div>}
  </div>;
}

/**
 * Notices that name a Settings tab render it as a real same-tab link to the existing
 * #settings/<section> route. They are short server sentences, so they paint as plain text
 * with links immediately instead of going through deferred Markdown parsing.
 */
function NoticeText({ text }: { text: string }) {
  const parts = settingsReferenceParts(text);
  if (!parts) return <Markdown text={text} />;
  return <div><div className="md" style={{ whiteSpace: 'pre-wrap' }}>
    {parts.map((part, index) => typeof part === 'string' ? part : <a key={index} href={part.hash}>{part.text}</a>)}
  </div></div>;
}

const recoveryStatus: Record<ToolCallBody['status'], string> = {
  done: 'Completed', error: 'Failed', denied: 'Not allowed', uncertain: 'Result unknown',
  interrupted: 'Interrupted before dispatch', queued: 'Queued', running: 'Running', 'awaiting-approval': 'Waiting for approval',
};

/** Frames of unchanged transcript size before history is shown, and the longest it is ever held back. */
const SETTLE_FRAMES = 6;
const SETTLE_MAX_MS = 1500;

interface Props { bot: Bot; generation: number; rows: Row[]; live: LiveState | undefined; loaded: boolean; messageActions?: (row: Row) => ReactNode }

// Card anchors use display: contents, so their child owns the visible rectangle.
const rowRect = (anchor: HTMLElement) => (anchor.style.display === 'contents' && anchor.firstElementChild ? anchor.firstElementChild : anchor).getBoundingClientRect();

export const Transcript = memo(function Transcript({ bot, generation, rows, live, loaded, messageActions }: Props) {
  const runLog = useComponentVisible('chat.runLog');
  const scrollRef = useRef<HTMLDivElement>(null);
  const readingPosition = useRef<{ seq: string; top: number } | null>(null);
  const transcript = useStore(s => s.transcripts[bot.id]);
  const dockSpace = useModelAccessDockSpace(bot.id);
  const paging = transcript?.generation === generation ? transcript : undefined;
  const responseSlot = useRef<HTMLDivElement>(null);
  const responseHeight = useRef(0);
  const responseHeights = useRef(new Map<number, number>());
  const responseTurn = useRef<{ startedAt: number | null; promptSeq: number }>({ startedAt: null, promptSeq: 0 });
  const stick = useRef(true);
  const scrollPosition = useRef({ top: 0, height: 0, viewport: 0 });
  const [showJump, setShowJump] = useState(false);
  const connected = useStore(s => s.sseConnected);
  const exchanges = useAgentExchanges(bot.id, generation, loaded && bot.kind !== 'room', connected);
  const previewDecisions = useCustomization(s => s.previewDecisions);
  const visibleRows = useMemo(() => previewMessageRows(rows.filter(r => !isInternalRow(r)), previewDecisions), [rows, previewDecisions]);
  // The latest browser or screen step in this chat carries Watch and Take over (fix 1205-b).
  const computerSeq = useMemo(() => {
    for (let i = visibleRows.length - 1; i >= 0; i--) { const body = visibleRows[i].body; if (body.type === 'tool-call' && isComputerStep(body.name)) return visibleRows[i].seq; }
    return undefined;
  }, [visibleRows]);
  const savedFileLinks = useMemo(() => savedFileLinksByMessage(visibleRows), [visibleRows]);
  const groups = useMemo(() => groupExchanges(exchanges.exchanges, visibleRows), [exchanges.exchanges, visibleRows]);
  live = userFacingLive(live);

  const running = !!live?.isRunning;
  // The reply so far, streamed over SSE before its validated row exists, shown as a streaming
  // message at the end of the transcript. The real row replaces it in place when it arrives.
  const draft = useStore(s => s.drafts[bot.id]);
  const lastCreatedAt = visibleRows.at(-1)?.createdAt ?? 0;
  const draftRow = useMemo<Row | null>(() => {
    if (!draft?.text || !running || (draft.runId && live?.runId && draft.runId !== live.runId)) return null;
    return { botId: bot.id, generation, seq: DRAFT_SEQ, updatedSeq: 0, kind: 'message', createdAt: Math.max(lastCreatedAt, live?.startedAt ?? 0) + 1,
      body: { type: 'message', role: 'assistant', text: draft.text, streaming: true, jobId: draft.runId ?? live?.runId } } as Row;
  }, [draft, running, live?.runId, live?.startedAt, bot.id, generation, lastCreatedAt]);
  const displayRows = useMemo(() => draftRow ? [...visibleRows, draftRow] : visibleRows, [visibleRows, draftRow]);
  const waiting = !running && (!!live?.awaiting || live?.activity?.kind === 'waiting_for_you');
  const streamingNow = displayRows.some(row => row.body.type === 'message' && row.body.role === 'assistant' && row.body.streaming && row.body.text.trim());
  const promptSeq = visibleRows.findLast(row => row.body.type === 'message' && row.body.role === 'user'
    && row.body.from?.kind !== 'bot' && row.body.from?.kind !== 'routine')?.seq ?? 0;
  // A queued prompt can precede the previous run's answer. Use the run boundary
  // once available, and retain it after stopping so a no-output finish stays put.
  const turn = running && live?.startedAt != null
    ? { startedAt: live.startedAt, promptSeq }
    : promptSeq !== responseTurn.current.promptSeq
      ? { startedAt: null, promptSeq }
      : responseTurn.current;
  const firstReply = displayRows.find(row => row.body.type === 'message' && row.body.role === 'assistant' && row.body.text.trim()
    && (turn.startedAt != null ? row.createdAt >= turn.startedAt : row.seq > turn.promptSeq));
  const items = useMemo(() => {
    const separateReplies = new Set(responseHeights.current.keys());
    if (firstReply && responseHeight.current) separateReplies.add(firstReply.seq);
    return groupReceipts(buildItems(displayRows, groups, separateReplies), item => item.kind === 'row' && item.row.kind === 'handoff' ? item.row.body as unknown as HandoffRowBody : undefined);
  }, [displayRows, groups, firstReply?.seq]);
  const interruptedTurn = !running && visibleRows.some(row => row.seq > promptSeq && row.body.type === 'notice' && (row.body.recovery || row.body.terminal || row.body.tone === 'error' || row.body.text === 'Stopped.'));
  const pendingResponse = loaded && !firstReply && !interruptedTurn && !handoffTurnFinished(visibleRows, promptSeq, running);
  const processing = pendingResponse && running && !live?.awaiting && live?.activity?.kind !== 'waiting_for_you' && !streamingNow;
  const empty = loaded && !paging?.error && !paging?.loading && visibleRows.length === 0 && groups.length === 0;
  const activeTools = visibleRows.some(row => row.body.type === 'tool-call' && ['queued', 'running', 'awaiting-approval'].includes(row.body.status));
  const showActivity = ((running && !streamingNow) || waiting)
    && (!!live?.awaiting || waiting || activeTools);

  // Each reply inherits its own measured slot. Retain earlier reservations so a
  // later turn or a wrapped activity line cannot resize completed history.
  useLayoutEffect(() => {
    responseTurn.current = turn;
    // The validated row takes over the space the preview inherited from the working indicator.
    if (firstReply && firstReply.seq !== DRAFT_SEQ && responseHeights.current.has(DRAFT_SEQ)) {
      responseHeights.current.set(firstReply.seq, Math.max(responseHeights.current.get(firstReply.seq) ?? 0, responseHeights.current.get(DRAFT_SEQ)!));
      responseHeights.current.delete(DRAFT_SEQ);
    }
    if (firstReply && responseHeight.current) {
      responseHeights.current.set(firstReply.seq, responseHeight.current);
      responseHeight.current = 0;
    }
  }, [turn.startedAt, turn.promptSeq, firstReply?.seq]);
  useLayoutEffect(() => {
    const slot = responseSlot.current;
    if (!slot) return;
    const measure = () => {
      responseHeight.current = Math.max(responseHeight.current, slot.offsetHeight);
      slot.style.minHeight = `${responseHeight.current}px`;
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(slot);
    return () => observer.disconnect();
  }, [pendingResponse, turn.startedAt, turn.promptSeq, empty, processing]);

  const rememberPosition = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    scrollPosition.current = { top: el.scrollTop, height: el.scrollHeight, viewport: el.clientHeight };
    // Following the bottom needs no history measurements. For a reader higher
    // up, ordered row anchors let us find the visible row in logarithmic reads.
    if (stick.current) { readingPosition.current = null; return; }
    const top = el.getBoundingClientRect().top;
    const anchors = el.querySelectorAll<HTMLElement>('[data-row-seq]');
    let low = 0, high = anchors.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (rowRect(anchors[mid]).bottom > top) high = mid;
      else low = mid + 1;
    }
    const anchor = anchors[low];
    readingPosition.current = anchor ? { seq: anchor.dataset.rowSeq!, top: rowRect(anchor).top - top } : null;
  }, []);

  // Row updates preserve the visible anchor, including prepends and streaming edits.
  // New content still follows the bottom unless the user has scrolled up.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const previous = readingPosition.current;
    if (!stick.current && previous) {
      const anchor = el.querySelector<HTMLElement>(`[data-row-seq="${previous.seq}"]`);
      if (anchor) el.scrollTop += rowRect(anchor).top - el.getBoundingClientRect().top - previous.top;
    } else if (stick.current) el.scrollTop = el.scrollHeight;
    rememberPosition();
    setShowJump(!stick.current && el.scrollHeight - el.scrollTop - el.clientHeight >= 40);
  }, [rows, loaded, bot.id, exchanges.exchanges, rememberPosition]);
  // Lazy markdown can change height after the rows commit. Keep the latest
  // message in view, or preserve the reader's anchor while older content formats.
  useLayoutEffect(() => {
    const el = scrollRef.current, column = el?.firstElementChild;
    if (!el || !column) return;
    const observer = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
      else {
        const position = readingPosition.current;
        const anchor = position && el.querySelector<HTMLElement>(`[data-row-seq="${position.seq}"]`);
        if (anchor) el.scrollTop += rowRect(anchor).top - el.getBoundingClientRect().top - position!.top;
      }
      rememberPosition();
      setShowJump(!stick.current && el.scrollHeight - el.scrollTop - el.clientHeight >= 40);
    });
    observer.observe(column);
    observer.observe(el);
    return () => observer.disconnect();
  }, [bot.id, rememberPosition]);
  // First layout: history, parsed markdown, run logs, images and setup cards all arrive over a few
  // frames, and pinning to the bottom after each one moved every visible bubble (CLS up to 0.68).
  // The column stays visibility: hidden (still laid out and measured) until its height has been
  // stable for a few frames and it is scrolled to the bottom; the skeleton holds the space meanwhile.
  const settleKey = `${bot.id}:${generation}`;
  const [settledKey, setSettledKey] = useState<string | null>(null);
  const settled = settledKey === settleKey;
  useEffect(() => {
    if (!loaded || settled) return;
    let cancelled = false, frame = 0, stable = 0, last = '', ready = false;
    const done = () => {
      if (cancelled) return;
      cancelled = true;
      const el = scrollRef.current;
      if (el && stick.current) el.scrollTop = el.scrollHeight;
      setSettledKey(settleKey);
    };
    void Promise.all([preloadMarkdown(), document.fonts?.ready]).catch(() => {}).finally(() => { ready = true; });
    const tick = () => {
      if (cancelled) return;
      const el = scrollRef.current;
      if (el && stick.current) el.scrollTop = el.scrollHeight;
      const size = el ? `${el.scrollHeight}:${el.clientHeight}` : '';
      stable = size === last ? stable + 1 : 0;
      last = size;
      if (ready && stable >= SETTLE_FRAMES) done();
      else frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    // Never hold history back for long, including in a background tab where frames pause.
    const cap = setTimeout(done, SETTLE_MAX_MS);
    return () => { cancelled = true; cancelAnimationFrame(frame); clearTimeout(cap); };
  }, [loaded, settled, settleKey]);
  // The Watch / Take over pill sits in a slot above the scroll area while the Bot's browser is in use, so it
  // never covers a message (FIX-G). The slot is a transparent top border on the scroll container, toggled here
  // rather than by render so the visible messages can be measured on both sides of the change: the container's
  // box does not move, and the scroll position absorbs the slot in the same frame, so nothing visible moves (no
  // layout shift). Closing the slot at the very top cannot scroll above 0; that remainder becomes a spacer above
  // the first message (at most the slot's height), cleared when the slot opens again or the chat changes.
  const browserSlot = useComputerLiveVisible(bot);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || el.hasAttribute('data-browser-slot') === browserSlot) return;
    const top = el.getBoundingClientRect().top;
    const anchor = stick.current ? null : [...el.querySelectorAll<HTMLElement>('[data-row-seq]')].find(a => rowRect(a).bottom > top) ?? null;
    const was = anchor ? rowRect(anchor).top : 0;
    el.toggleAttribute('data-browser-slot', browserSlot);
    el.style.removeProperty('--browser-slot-rest');
    if (stick.current) el.scrollTop = el.scrollHeight;
    else if (anchor) {
      el.scrollTop += rowRect(anchor).top - was;
      const rest = Math.round(was - rowRect(anchor).top);
      if (rest > 0) el.style.setProperty('--browser-slot-rest', `${rest}px`);
    }
    rememberPosition();
  }, [browserSlot, rememberPosition]);
  // Jump to bottom when switching bots.
  useLayoutEffect(() => {
    stick.current = true;
    readingPosition.current = null;
    setShowJump(false);
    const el = scrollRef.current;
    el?.style.removeProperty('--browser-slot-rest');
    if (el) el.scrollTop = el.scrollHeight;
  }, [bot.id, generation]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return; // a scroll event can arrive after the chat unmounts (for example when Create opens a new Bot)
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const previous = scrollPosition.current;
    // A queued scroll event can run after markdown, fonts or the composer resize.
    // Distance alone would turn that layout change into a request to read history.
    // Leave bottom-following only when the scroll position actually moves up in
    // the same layout. Our own positioning records its destination above.
    if (stick.current && dist >= 40 && (el.scrollTop >= previous.top - 1
      || el.scrollHeight !== previous.height || el.clientHeight !== previous.viewport)) {
      el.scrollTop = el.scrollHeight;
      rememberPosition();
      setShowJump(false);
      return;
    }
    stick.current = dist < 40;
    setShowJump(!stick.current);
    rememberPosition();
    // Fetch one earlier window when the reader reaches the top. Initial bottom
    // positioning and short transcripts must not walk the entire history.
    if (el.scrollTop < 80 && dist > 200 && paging?.olderCursor != null && !paging.loadingOlder && !paging.olderError) {
      void useStore.getState().loadOlderRows(bot.id).catch(() => {});
    }
  };

  const jump = () => {
    const el = scrollRef.current;
    stick.current = true;
    setShowJump(false);
    // Immediate movement also respects reduced motion and cannot race new deltas.
    el?.scrollTo({ top: el.scrollHeight, behavior: 'auto' });
    rememberPosition();
  };

  return (
    <div className="transcript-wrap" data-ui-id="chat.runLog" data-ui-visibility={runLog}>
    <CompletedReplyAnnouncer key={`${bot.id}:${generation}`} rows={visibleRows} loaded={loaded} botName={bot.name} />
    <ComputerLiveControl bot={bot} />

    <div className="transcript" ref={scrollRef} onScroll={onScroll} data-bot-id={bot.id} data-generation={generation}>
      <Page type="chat" className="transcript-page"><div className={`transcript__col${loaded && !settled ? ' is-settling' : ''}`} aria-busy={loaded && !settled ? true : undefined}>
    {(paging?.error || (loaded && paging?.loading)) && <LoadFeedback label="messages" error={paging?.error} loading={!!paging?.loading || (!loaded && !paging?.error)} stale={loaded || rows.length > 0} onRetry={() => { void useStore.getState().loadRows(bot.id).catch(() => {}); }} />}
        {!loaded && !paging?.error && <MessageSkeleton />}
        {paging?.olderCursor != null && <button type="button" className="transcript__older" disabled={paging.loadingOlder} onClick={() => useStore.getState().loadOlderRows(bot.id).catch(() => {})}>{paging.loadingOlder ? 'Loading earlier messages...' : 'Earlier messages'}</button>}
        {paging?.olderError && <p className="transcript__error" role="status">{paging.olderError}</p>}
        {empty && !processing && <EmptyChat bot={bot} />}
        {exchanges.more && <button type="button" className="agent-exchange__more" disabled={exchanges.loading} onClick={exchanges.loadMore}>Earlier Bot conversations</button>}
        {exchanges.error && <p className="agent-exchange__error" role="status">Could not refresh conversations. <button type="button" onClick={exchanges.retry}>Retry</button></p>}
        {items.map((entry) => {
          if (entry.kind === 'loop') {
            const rows = entry.members.flatMap(item => item.kind === 'row' ? [item.row] : []);
            return <LoopReceiptGroup key={`${bot.id}:${generation}:loop:${rows[0].seq}`} loopId={entry.loopId} rows={rows} />;
          }
          const it = entry.item;
          switch (it.kind) {
            case 'exchange':
              return <AgentExchangeGroup key={`${bot.id}:${generation}:${it.key}`} group={it.group} botId={bot.id} generation={generation} />;
            case 'divider':
              return <div key={it.key} className="divider">{dividerLabel(it.ts)}</div>;
            case 'steps':
              return <Fragment key={it.key}><Steps rows={it.rows} visibility={runLog} computerSeq={computerSeq} /><RunImages rows={it.rows} /></Fragment>;
            case 'row':
              return <SystemRow key={it.key} row={it.row} />;
            case 'failed':
              return <FailedSend key={it.key} notice={it.row} />;
            case 'group': {
              const height = Math.max(0, ...it.rows.map(row => Math.max(responseHeights.current.get(row.seq) ?? 0, row.seq === firstReply?.seq ? responseHeight.current : 0)));
              return (
                <div key={it.key} className={`group is-${it.side}`} style={height ? { minHeight: height } : undefined}>
                  {it.side === 'left' && <AgentMessageHeading bot={bot} from={it.from} />}
                  {it.runRows && <Steps rows={it.runRows} visibility={runLog} computerSeq={computerSeq} reply={it.rows.map(r => (r.body as MessageBody).text ?? '').join(' ')} />}
                  {it.runRows && <RunImages rows={it.runRows} />}
                  {it.from && it.from.kind !== 'bot' && <SenderLabel from={it.from} />}
                  {it.rows.map((r, i) => {
                    // Agent bubbles keep their position key so the validated reply reuses the preview's bubble.
                    const key = it.side === 'left' ? `i${i}` : r.seq;
                    // A streaming reply sits in the same wrapper as the finished one, with its actions laid out but hidden,
                    // so the bubble is kept (not remounted) and nothing moves when the saved reply replaces the preview.
                    return r.body.type === 'message' && r.body.role === 'assistant' && messageActions
                      ? <div className={`ho-finished-message${r.body.streaming ? ' is-streaming' : ''}`} key={key} aria-busy={r.body.streaming || undefined}><Bubble row={r} side={it.side} botName={bot.name} pos={cornerClass(i, it.rows.length)} savedFileLinks={savedFileLinks.get(r.seq)} />{messageActions(r)}</div>
                      : <Bubble key={key} row={r} side={it.side} botName={bot.name} pos={cornerClass(i, it.rows.length)} savedFileLinks={savedFileLinks.get(r.seq)} failed={!!it.failed && i === it.rows.length - 1} />;
                  })}
                  {it.failed && <FailedSendCaption notice={it.failed} />}
                </div>
              );
            }
          }
        })}
        {/* One working indicator: a single flock mark, the run's current step and, when a
            heartbeat is in, the watchdog line under it. Without a visible indicator (for
            example a run that continues after its first reply) the heartbeat stands alone. */}
        {running && !processing && !showActivity && <HeartbeatLine botId={bot.id} live={live} />}
        {pendingResponse && (!empty || processing) && (
          <div ref={responseSlot} className={`first-response${empty ? ' first-response--empty' : ''}`} style={{ minHeight: responseHeight.current || undefined }}>
            {processing ? <div className="live-step-row">
              <div className="first-response__mark" role="status" aria-label="Working">
                <FlockMark size={32} working />
              </div>
              <div className="live-step-stack">
                {showActivity && live ? <ActivityLine bot={bot} live={live} rows={visibleRows} mark={false} /> : <LiveStepLine bot={bot} live={live} />}
                <HeartbeatLine botId={bot.id} live={live} inline />
              </div>
            </div>
              : showActivity && live && <ActivityLine bot={bot} live={live} rows={visibleRows} secondary={running && <HeartbeatLine botId={bot.id} live={live} inline />} />}
          </div>
        )}
        <PlanFeedback />
        {bot.kind !== 'room' && <AgentSetupCard bot={bot} />}
        {!pendingResponse && showActivity && live && <ActivityLine bot={bot} live={live} rows={visibleRows} secondary={running && <HeartbeatLine botId={bot.id} live={live} inline />} />}
        {loaded && !settled && !paging?.error && <MessageSkeleton />}
      </div></Page>
    </div>
      {showJump && (
        <div className="transcript__jump">
          <button type="button" className="jump-btn" onClick={jump} aria-label="Jump to latest">
            <Icon name="arrow_down" size={16} /><span>Jump to latest</span>
          </button>
        </div>
      )}
      {dockSpace > 0 && <div className="transcript__dock-space" style={{ height: dockSpace }} aria-hidden />}
    </div>
  );
});

const SUGGESTIONS: [string, LucideIcon][] = [['Plan my day', CalendarDays], ['Research a topic', Globe], ['Draft a message', PenLine]];

function EmptyChat({ bot }: { bot: Bot }) {
  return <Card className="empty-chat">
    <FlockMark size={56} />
    <h1 className="empty-chat__title">What can I help with?</h1>
    <p className="empty-chat__sub">Give your Bot a task.</p>
    <ButtonGroup stack className="empty-chat__suggestions">
      {SUGGESTIONS.map(([prompt, Glyph]) => <button key={prompt} type="button" className="empty-chat__suggestion" onClick={() => prefillComposer(bot.id, prompt)}><Glyph size={18} aria-hidden />{prompt}</button>)}
    </ButtonGroup>
  </Card>;
}
