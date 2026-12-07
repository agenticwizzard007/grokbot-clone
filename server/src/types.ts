export type { UiPreviewCardBody } from './ui-config/service.js';
import type { ConnectionDetails } from './connection-details.js';
// Shared API contract between server and web (web imports these as types only).
import type { BirdAvatarShape } from './avatar-shapes.js';

export type AvatarShape =
  | BirdAvatarShape
  | 'blob' | 'pebble' | 'bean' | 'egg' | 'squircle' | 'tablet' | 'capsule' | 'cylinder' | 'hex'
  | 'gem' | 'crystal' | 'wedge' | 'shield' | 'dome' | 'arch' | 'cloud' | 'teardrop' | 'leaf'
  | 'square' | 'sparkle' | 'clover' | 'flower' | 'heart' | 'house' | 'star';

export type AvatarColor =
  | 'black' | 'brown' | 'red' | 'orange' | 'yellow' | 'green' | 'cyan' | 'blue' | 'violet' | 'magenta' | 'gray';

export interface User { id: string; email: string; name: string; avatarUrl: string | null; timezone?: string | null }

export interface McpServerView {
  id: string; name: string; transport: 'http' | 'sse' | 'stdio';
  url: string; command: string; args: string[]; cwd: string;
  folders: string[];
  enabled: boolean; botIds: string[] | null; requireApproval: boolean;
  oauth?: boolean;
  hasBearerToken: boolean; headerNames: string[]; envNames: string[];
  checkedAt: number | null; error: string | null;
  tools: { name: string; description: string; toolName: string }[];
}
export type McpServerInput = Pick<McpServerView, 'name' | 'transport' | 'url' | 'command' | 'args' | 'cwd' | 'enabled' | 'botIds' | 'requireApproval'> & {
  bearerToken?: string; headers?: Record<string, string>; env?: Record<string, string>; oauth?: boolean; folders?: string[];
};

export interface AgentBrief {
  purpose: string;
  responsibilities: string[];
  out_of_scope: string[];
  success_criteria: string[];
  context_summary: string;
  shared_resources: string[];
  handoff_notes: string[];
  communication_style: string;
  working_principles: string[];
  action_boundaries: string;
  workflows: import('./workflow-plan.js').SetupWorkflow[];
  open_questions: string[];
}

export interface AgentSetupView {
  manifest: { format: string; version: number; brief: AgentBrief; bot: { name: string; label: string; instructions: string }; source?: { creatorBotId?: string; generation?: number; messages: { seq: number; text: string }[]; interviewMessages?: { generation: number; seq: number; text: string }[]; sourceRefs?: { botId: string; generation: number; seq: number; contentHash: string; text: string }[] } };
  computer: { status: 'pending' | 'ready'; error: string | null };
  onboarding: { status: 'interviewing' | 'review' | 'active'; revision: number; confirmedAt: number | null; missing: string[] };
  files: Record<string, string>;
}

export interface CoworkerSetupView extends AgentSetupView { botId: string }

export interface AgentInstructionPreview {
  instructions: string;
  stage: 'interviewing' | 'review' | 'active';
  revision: number | null;
  capturedAt: number;
}

export interface Bot {
  suggestedApps?: import('./suggestion-snapshot.js').SuggestionSnapshot;
  id: string;
  name: string;
  label: string;
  description: string;
  instructions: string;
  avatarShape: AvatarShape;
  avatarColor: AvatarColor;
  mode: 'personal' | 'teammate';
  isPrimary: boolean;
  /** 'room' = group chat (members answer instead of the bot itself). */
  kind?: 'agent' | 'room';
  pinned: boolean;
  effort: Effort;
  /** OpenRouter only: route to the fastest providers (the model's ":nitro" variant). */
  fast: boolean;
  /** This Bot's model, or null for the server default (Settings → API keys). */
  model: string | null;
  /** Voice chat settings: direct provider voice id, speed multiplier (0.7–1.5), BCP-47 language or 'auto'. */
  voice: string;
  voiceSpeed: number;
  voiceLanguage: string;
  generation: number;
  unread: number;
  lastPreview: string | null;
  lastActivityAt: number;
  createdAt: number;
  /** Setup state; 'active' when the Bot has no pending setup interview. */
  onboarding?: { status: 'interviewing' | 'review' | 'active'; revision?: number };
}

/** A transcript row. `seq` orders rows; `updatedSeq` is a per-bot revision counter (rows are rewritten while streaming). */
export interface Row {
  audience?: 'user'|'internal';
  botId: string;
  generation: number;
  seq: number;
  updatedSeq: number;
  kind: RowKind;
  body: RowBody;
  createdAt: number;
}

export type RowKind = 'message' | 'tool-call' | 'card' | 'event' | 'notice' | 'handoff';

export type RowBody = (
  | MessageBody
  | ToolCallBody
  | CardBody
  | EventBody
  | NoticeBody) & { audience?: 'user'|'internal'; jobId?: string };

export interface MessageBody {
  type: 'message';
  role: 'user' | 'assistant';
  text: string;
  streaming?: boolean;
  interrupted?: boolean;
  /** Set when a message came from another bot, a routine, a voice call or a text message rather than the user typing in the app. */
  from?: { kind: 'bot' | 'routine' | 'voice' | 'imessage' | 'sms' | 'whatsapp'; id: string; name: string; utteranceId?: string };
  citations?: { url: string; title?: string }[];
  /** The opening setup greeting; a rename rewrites it to the new name. */
  greeting?: boolean;
  /** Files the user attached to this message (see server/src/uploads). */
  attachments?: AttachmentRef[];
  /** Sent with mode 'steer' into a running turn (flag turn_steer); its status is on LiveState.steers. */
  steerId?: string;
  /** A steer arrived after its target turn ended and was admitted as a normal message. */
  steerStatus?: 'converted';
}

/** A file on a user message. The bytes stay in upload storage; history keeps only this reference. */
export interface AttachmentRef { id: string; name: string; mimeType: string; size: number; kind: 'image' | 'file' }

/**
 * A file the agent saved to Artifacts. artifactId and mimeType are present for saves made since
 * inline images shipped, and resolved on read for older rows when the match is unique. width and
 * height are the image's intrinsic size when it is an inline image type and the size is known.
 */
export interface CheckpointStep {
  callId: string; step: number; tool: string; argsSummary: string; argsHash: string;
  status: string; startedAt: number; finishedAt?: number; resultSummary?: string;
  url?: string; title?: string; screenshot?: ToolCallBody['savedFile'];
}
/** failed: the tool returned an error (a known outcome). unknown: dispatched with no recorded result. */
export interface CheckpointReport { jobId: string; completed: CheckpointStep[]; unknown: CheckpointStep[]; failed?: CheckpointStep[]; remaining: string; reason: string; resumable: boolean }
export interface SavedFile { filename: string; href: string; artifactId?: string; mimeType?: string; width?: number; height?: number }

export interface ToolCallBody {
  type: 'tool-call';
  callId: string;
  name: string;
  /** Human phrase, e.g. "Clicking on screen". */
  label: string;
  status: 'queued' | 'running' | 'done' | 'error' | 'awaiting-approval' | 'denied' | 'interrupted' | 'uncertain';
  /** Decision for this exact call, independent of execution progress. */
  approval?: { id: string; status: ApprovalStatus };
  startedAt?: number;
  completedAt?: number;
  args?: unknown;
  summary?: string;
  /** Explicit model commentary attached to this call, when provided. */
  reason?: string;
  commentary?: string;
  /** Successful file save, persisted for provider-independent transcript navigation. */
  savedFile?: SavedFile;
  /** Data URL thumbnail for computer actions. */
  screenshot?: string;
}

export type ApprovalStatus = 'pending' | 'allowed' | 'always' | 'denied' | 'expired';

export type CardBody =
  | ({ type: 'card' } & import('./ui-config/service.js').UiPreviewCardBody)
  | {
      type: 'card';
      card: 'approval';
      computer?: 'mac' | 'cloud';
      approvalId: string;
      /** Helper-owned approval shown in a visible parent conversation. */
      approvalSourceBotId?: string;
      /** Durable run that requested the decision, used to follow continuations. */
      jobId?: string;
      title: string;
      detail: string;
      /** Verified connected account label, separate from the exact action arguments. */
      accountLabel?: string;
      tool: string;
      toolkit?: string;
      toolkitName?: string;
      logo?: string;
      args: unknown;
      status: ApprovalStatus;
      /** A resumed run asks before repeating a write that already completed at this checkpoint step. Never a standing grant. */
      repeatOf?: number;
    }
  | {
      type: 'card';
      card: 'question';
      question: string;
      jobId?: string;
      answerJobId?: string;
      options: string[];
      status: 'pending' | 'answered' | 'dismissed';
      answer?: string;
      /** The question asks the user to sign in or take over on this Bot's screen: the card shows its live screen and Take over. */
      takeoverBotId?: string;
    }
  | {
      type: 'card';
      card: 'takeover';
      computer?: 'mac' | 'cloud';
      /** The Bot whose screen (and browser) the user takes over. */
      botId: string;
      jobId?: string;
      reason: string;
      checkpoint?: string;
      /** waiting: the Bot needs the user on its screen; done: access returned or the user finished; expired: the wait ended. */
      status: 'waiting' | 'done' | 'expired';
    }
  | {
      type: 'card';
      card: 'mcp';
      /** Random id binding the decision to this card. */
      requestId: string;
      jobId?: string;
      name: string;
      url: string;
      transport: 'http' | 'sse';
      /** Assign the server to the requesting agent only, or to all agents. */
      assign: 'agent' | 'all';
      reason?: string;
      /**
       * pending: waiting for Allow / Don't allow. denied: not saved. testing: saved, connection test running.
       * needs_auth: saved and assigned, the user connects it with the MCP OAuth flow from the card.
       * connected: tested with toolCount tools. failed: the save or the test failed (error).
       */
      status: 'pending' | 'denied' | 'testing' | 'needs_auth' | 'connected' | 'failed';
      serverId?: string;
      toolCount?: number;
      error?: string;
    }
  | {
      type: 'card';
      card: 'connect';
      jobId?: string;
      answerJobId?: string;
      toolkit: string;
      toolkitName: string;
      logo?: string;
      reason: string;
      connectedAccountId?: string;
      accountDetails?: ConnectionDetails;
      connectionAttempt?: string;
      /** The toolkit needs no login; Connect enables it without a sign-in window. */
      noAuth?: boolean;
      status: 'pending' | 'connected' | 'skipped' | 'expired';
    }
  | {
      type: 'card';
      card: 'vault';
      /** Random id binding the secure form to this card. Secrets never enter this row. */
      requestId: string;
      jobId?: string;
      site: string;
      label: string;
      reason?: string;
      status: 'pending' | 'saved' | 'dismissed';
      /** Set once saved: the new vault item (metadata only). */
      itemId?: string;
    }
  | {
      type: 'card';
      card: 'draft';
      channel: 'email' | 'slack' | 'message';
      to: string;
      subject?: string;
      text: string;
      approvalId: string;
      status: 'pending' | 'sent' | 'discarded';
    };

export interface EventBody {
  type: 'event';
  event: 'routine-created' | 'routine-updated' | 'routine-run' | 'task-changed' | 'bot-message' | 'conversation-cleared' | 'computer' | 'computer-job' | 'voice-call' | 'setup-saved' | 'limit' | 'follow-up';
  text: string;
  ref?: string;
  /** computer-job only: how the job's state changed, so a pill can be styled without reading its text. */
  outcome?: 'started' | 'succeeded' | 'failed' | 'timed_out' | 'cancelled' | 'lost' | 'running' | 'starting';
  /** voice-call only: the call record (set on the end-of-call row). */
  call?: VoiceCallRecord;
}

export interface VoiceCallRecord {
  id: string;
  phase: 'started' | 'ended';
  durationMs?: number;
  summary?: string;
  /** Structured end-of-call facts. Approval status is resolved when serialized. */
  baseText?: string;
  discussion?: string;
  approvals?: VoiceApprovalReference[];
  transcript?: { role: 'user' | 'assistant'; text: string }[];
  tasks?: string[];
}

export interface VoiceApprovalReference {
  approvalId: string;
  botId: string;
  generation: number;
  rowSeq: number;
  botName: string;
  /** Exact subject from saved arguments, or the saved card title. */
  detail: string;
}

export interface VoiceOption { id: string; name: string; gender?: string }

export interface NoticeBody {
  type: 'notice'; text: string; tone?: 'info' | 'warn' | 'error';
  /** The run this notice belongs to resumed automatically after an app update. */
  resumed?: boolean;
  /** Terminal runs must not retain an empty pending reply. Retry starts a fresh user request. */
  terminal?: boolean;
  retry?: { text: string };
  /** Set once Retry re-ran this request on its original message; a second Retry returns the same job. */
  retriedJobId?: string;
  /**
   * needs-model-access: owner-fixable state shown as a connect prompt (see lib/model-access.ts).
   * context-overflow: B13.2, shown with "New chat" and "Switch model" (agent/overflow-recovery.ts).
   * Neither carries retry.
   */
  code?: 'needs-model-access' | 'context-overflow';
  credits?: { provider: string; billingUrl?: string; details: string };
  /** A durable snapshot keeps the affected activity available after transcript paging. */
  checkpoint?: CheckpointReport;
  recovery?: { jobId: string; activity: Pick<ToolCallBody, 'label' | 'status' | 'summary'>[] };
  /** A plan usage limit (flag plan_limit_hold on, B5.1 to B5.3). The reset is also in the text, in the account zone. */
  limit?: LimitNoticeInfo;
  /** B6.5 (routine_recovery on): a routine run a restart stopped after a write; "Run it again" runs the routine now. */
  rerun?: { routineId: string; runId: string };
}
export interface LimitNoticeInfo {
  provider: 'claude' | 'codex';
  /** S22 (multi_plan_accounts on): the plan account that is held. Absent: the provider's default. */
  accountRef?: string;
  window: string;
  /** UTC ms, or null when the plan did not say. */
  resetsAt: number | null;
  /** The request "Continue when it resets" carries on. */
  jobId?: string;
  /** "Continue when it resets" and "Not now" are offered. */
  actions: boolean;
  status?: 'continuing' | 'dismissed';
  waitId?: string;
}

export type ActivityKind =
  | 'thinking' | 'working' | 'searching_web' | 'reading_web' | 'browsing_web' | 'on_its_computer'
  | 'running_commands' | 'waiting_on_command' | 'messaging_named' | 'connecting_service'
  | 'waiting_for_you' | 'drafting_file' | 'remembering' | 'queued';

export interface LiveState {
  /** Durable job identity and monotonically increasing live-state revision. */
  runId?: string;
  revision?: number;
  audience?: 'user'|'internal';
  botId: string;
  isRunning: boolean;
  activity: { kind: ActivityKind; detail?: string; since: number } | null;
  awaiting: { reason: string; since: number } | null;
  startedAt: number | null;
  /** The tool call running now, from the run itself. Null or absent between calls. */
  step?: import('./activity/types.js').LiveStep | null;
  /** Steers of the most recently steered turn (flag turn_steer), for tagging the person's messages. */
  steers?: { id: string; status: 'pending' | 'applied' | 'converted' | 'dropped'; note?: string }[];
}

export interface Routine {
  id: string; botId: string; name: string; prompt: string; schedule: string; timezone: string;
  enabled: boolean; nextRunAt: number | null; lastRunAt: number | null; description: string;
  activationPending?: boolean; activationError?: string | null; activationTarget?: boolean | null;
  importReconnectNote?: string;
}

export interface Task { id: string; botId: string; title: string; state: 'working' | 'needs_input' | 'done'; note: string; updatedAt: number }

export interface Memory { id: string; botId: string; text: string; createdAt: number; source?: 'chat' | 'learned' }

export interface Skill { id: string; botId: string; name: string; description: string; body: string; createdAt: number; updatedAt: number }

export interface LibraryFile { name: string; size: number; modifiedAt: number; isDir: boolean }

export interface ComputerState {
  executionTarget?: 'mac' | 'cloud';
  status: 'absent' | 'creating' | 'starting' | 'running' | 'suspending' | 'suspended' | 'resuming' | 'error' | 'stopped';
  orgoId: string | null;
  error: string | null;
  screens: { botId: string; screenId: string }[];
  /** Which kind of computer this is: an Orgo cloud VM, or a browser on the user's own PC. */
  provider?: 'orgo' | 'local' | 'cloudvm';
  /** For 'local': the connected PC. */
  device?: { name: string; platform: string } | null;
  /** For 'local': Bots use the PC's full desktop and a shell, not a private browser. */
  desktop?: boolean;
}

export interface Toolkit {
  slug: string; name: string; logo?: string; description?: string; categories: string[];
  managedAuth: boolean; noAuth: boolean; connected: boolean;
  accounts?: Array<{ id: string; status: string; isDisabled?: boolean } & Partial<ConnectionDetails>>;
}

/** Server-sent events on GET /api/events */
export type ServerEvent = (
  | { type: 'usage' }
  | { type: 'handoff'; id: string; status: import('./handoffs/contracts.js').HandoffStatus }
  | { type: 'loop'; id: string; status: import('./handoffs/contracts.js').LoopStatus; iteration: number }
  | { type: 'flow'; botId: string; version: number }
  | { type: 'output'; id: string; botId: string }
  | { type: 'ui_config'; revision: number }
  | { type: 'ui_preview'; previewId: string; botId: string; state: 'pending' | 'applied' | 'discarded' | 'expired' }
  | { type: 'native'; cursor: number }
  | { type: 'hello'; serverTime: number }
  | { type: 'rows'; botId: string; generation: number; rows: Row[] }
  | { type: 'cleared'; botId: string; generation: number }
  | { type: 'live'; state: LiveState }
  /**
   * Live reply preview for the running turn: the reply text so far (not durable, no row). An empty
   * text withdraws it. The validated message row replaces it when the model finishes.
   */
  | { type: 'draft'; botId: string; text: string }
  | { type: 'roster' }
  | { type: 'bot'; bot: Bot }
  | { type: 'computer'; state: ComputerState }
  /** A Bot's background computer jobs changed (started, heartbeat, finished). */
  | { type: 'computer-jobs'; botId: string }
  | { type: 'routines'; botId: string }
  | { type: 'tasks'; botId: string }
  | { type: 'memories'; botId: string }
  | { type: 'setup'; botId: string }
  | { type: 'connections' }
  | { type: 'messaging' }
  /** Daily synopsis or check-in schedule changed (for example the account time zone moved). */
  | { type: 'synopses'; timezone?: string }
  | { type: 'ping' }
  /** One tool call snapshot from a run (see activity/types.ts). `event.id` is the replay cursor. */
  | { type: 'activity'; event: import('./activity/types.js').ActivityEvent }
  /** Watchdog heartbeat for a running turn; not durable, sent every SWARM_RUN_HEARTBEAT_MS. */
  | { type: 'heartbeat'; heartbeat: import('./activity/types.js').RunHeartbeat }) & { runId?: string; runBotId?: string };

/**
 * How hard the model thinks. The OpenRouter levels; 'ultra', Codex's level above max (max reasoning
 * plus the CLI's automatic task delegation, offered only where the Codex catalog lists it); and
 * 'ultracode': a Swarm prompt mode (the model's max level plus an instruction to plan and verify).
 * 'ultra' and 'ultracode' are unrelated. Each model accepts a subset; the server snaps to the
 * nearest one the model supports.
 */
export type Effort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'ultracode';
export const EFFORTS: readonly Effort[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'ultracode'];
export const isEffort = (v: unknown): v is Effort => typeof v === 'string' && (EFFORTS as readonly string[]).includes(v);
