/**
 * Live activity: one persisted snapshot per tool call, derived from the same
 * transcript tool-call rows the agent loop writes for every run (API models,
 * Claude Code and Codex CLI runs, connected app calls and setup turns).
 *
 * Every state change stores a new snapshot with a larger `id`, so `id` is a
 * replay cursor: a client that saw id N asks for events after N and merges
 * them by `key`, keeping the snapshot with the largest id.
 */
export type ActivityStatus = 'queued' | 'running' | 'done' | 'error' | 'awaiting-approval' | 'denied' | 'interrupted' | 'uncertain';

/** Where the call ran, used for the icon and the source hint. */
export type ActivitySource = 'composio' | 'mcp' | 'shell' | 'computer' | 'web' | 'swarm';

export interface ActivityEvent {
  /** Monotonic per server, the replay cursor. */
  id: number;
  /** Stable per tool call: `${botId}:${generation}:${seq}`. */
  key: string;
  botId: string;
  generation: number;
  /** Transcript row that carries the call. */
  seq: number;
  callId: string;
  runId: string | null;
  audience: 'user' | 'internal';
  /** Raw tool name, for example SWARM_APPS_EXECUTE or shell. */
  tool: string;
  /** Display name of the app or tool, for example GitHub, Shell, Gmail. */
  app: string;
  /** Connected app toolkit slug when known, for its logo. */
  appSlug: string | null;
  /** True when the app catalog has artwork for appSlug, so the client shows the logo instead of a letter. */
  appLogo?: boolean;
  source: ActivitySource;
  /** Short action, for example "List pull requests". */
  action: string;
  /** One line argument summary, secrets redacted. */
  args: string;
  /** Redacted, truncated arguments as pretty JSON, for the expanded view. */
  argsDetail: string | null;
  /** Missing on legacy snapshots, whose arguments may already be shortened. */
  argsTruncated?: boolean;
  reason?: string;
  attempts?: number;
  errors?: string[];
  actions?: { action: string; url?: string }[];
  /** The live step line, for example "Calling GitHub: list pull requests". */
  stepText: string;
  status: ActivityStatus;
  startedAt: number | null;
  completedAt: number | null;
  durationMs: number | null;
  /** Short outcome from the tool, redacted. */
  summary: string | null;
  /** Redacted, truncated tool output. */
  result: string | null;
  /** An image the step saved and the chat shows inline (a screenshot, show_image), for the step's thumbnail. */
  image?: { artifactId: string; filename: string; mimeType: string; width?: number; height?: number } | null;
  resultTruncated: boolean;
  createdAt: number;
  updatedAt: number;
}

/** Current step of a running Bot, carried on LiveState for the sidebar and the chat step line. */
export interface LiveStep {
  callId: string;
  app: string;
  text: string;
  since: number;
}

/** Watchdog heartbeat for a running turn (activity/watchdog.ts). */
export interface RunHeartbeat {
  botId: string;
  runId: string;
  at: number;
  startedAt: number;
  elapsedMs: number;
  /** Time since the last row, step, tool result or streamed token. */
  idleMs: number;
  /** The run is ended after this much idle time. */
  stallAfterMs: number;
  lastStep: { label: string; status: ActivityStatus; summary: string | null; timeoutSeconds: number | null } | null;
  /** This heartbeat ended the run. */
  stalled: boolean;
}
