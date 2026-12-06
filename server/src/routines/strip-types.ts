// S7 run outcome strip (flag routine_strip): types shared by the server and the web app.
// Type only, so the web app can import it without loading the database.

/** One dot in a routine's strip (B2.1). */
export type StripKind = 'ran' | 'quiet' | 'failed' | 'missed' | 'skipped' | 'checked';

export interface StripOutcome {
  kind: StripKind;
  /** When the outcome happened (run finished, slot missed or skipped, check tick). */
  at: number;
  /** The tooltip, exactly one of the B2.1 forms. */
  label: string;
  runId?: string;
}

/** Fields GET /api/bots/:id/routines adds per routine while routine_strip is on. */
export interface RoutineStripFields {
  /** Last 7 outcomes, oldest first. */
  strip: StripOutcome[];
  /** Outcomes in the last 7 days: ok counts Ran and Quiet; total counts every run outcome (checks excluded). */
  week: { ok: number; total: number };
  nextAt: number | null;
  /** "Next: Today 6:00 PM", in the routine's time zone; null when nothing is scheduled. */
  nextLabel: string | null;
  checkedAt: number | null;
}

/** A running row's age and last step from the activity log (B2.2). */
export interface RunProgress {
  startedAt: number;
  step: { label: string; at: number } | null;
}
