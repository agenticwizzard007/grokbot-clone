export type RoutineRunStatus = 'queued' | 'running' | 'waiting' | 'completed' | 'failed' | 'unknown' | 'cancelled';
export type DeliveryStatus = 'pending' | 'sending' | 'delivered' | 'failed' | 'unknown';
export type DeliveryChannel = 'library' | 'imessage' | 'sms' | 'whatsapp';

export interface RoutineRun {
  id: string; botId: string; routineId: string; routineName: string; jobId: string | null;
  kind: string; status: RoutineRunStatus; error: string | null;
  createdAt: number; startedAt: number | null; finishedAt: number | null;
  /** Catch-up or missed-run copy (routine_occurrences on only). */
  note?: string;
  /** S7 (routine_strip on only): the truthful outcome (B2.1, B2.3), a running row's last step (B2.2), and true on a skipped or missed occurrence that never became a run. */
  outcome?: import('../routines/strip-types.js').StripOutcome;
  progress?: import('../routines/strip-types.js').RunProgress;
  occurrence?: true;
}
export interface Artifact {
  id: string; botId: string; runId: string | null; jobId: string | null;
  filename: string; mimeType: string; size: number; sha256: string; createdAt: number;
  libraryPath: string; downloadUrl: string;
}
export interface DeliveryAttempt {
  id: string; number: number; status: DeliveryStatus; error: string | null;
  startedAt: number; finishedAt: number | null; externalId: string | null;
}
export interface ArtifactDelivery {
  id: string; artifactId: string; channel: DeliveryChannel; status: DeliveryStatus;
  error: string | null; createdAt: number; updatedAt: number; attempts: DeliveryAttempt[];
  acknowledgement?: 'provider'|'owner'|'library'|null;
  reconciliations?: {id:string;outcome:'delivered'|'not_sent';evidence:string;attemptId:string;createdAt:number}[];
}
export class DeliverableError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 | 413 | 503 = 400) { super(message); }
}
/** Only use before any external send has been invoked. Generic/network errors are uncertain. */
export class DeliveryNotSentError extends Error {}

export type ArtifactRole = 'owner' | 'viewer' | 'commenter';
export interface CollaborativeArtifact extends Artifact {
  role: ArtifactRole; ownerName: string; botName: string; memberCount: number; commentCount: number;
}
export interface ArtifactMember { userId: string; name: string; email: string; role: ArtifactRole }
export interface ArtifactComment { id: string; userId: string; authorName: string; body: string; createdAt: number }
