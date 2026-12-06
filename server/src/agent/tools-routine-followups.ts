import type { ToolDef } from './tools.js';
import { requestRunAgain, saveRoutineNote, NOTES_MAX_CHARS, RUN_AGAIN_MAX_MINUTES, RUN_AGAIN_MIN_MINUTES } from '../routines/followups.js';

export { ROUTINE_FOLLOWUP_TOOL_NAMES, routineFollowupsOffered } from '../routines/followups.js';

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });

/**
 * S11 (flag routine_followups). Registered in TOOLS with one line; functionSchemas offers them only on
 * turns of a scheduled routine run (not S6 test runs) while the flag is on (routineFollowupsOffered).
 * Effect classes (agent/effects.ts): routine_note is local (the routine's own notes, same call same result),
 * routine_run_again is write_idempotent (one extra run per run; asking again changes nothing).
 */
export const ROUTINE_FOLLOWUP_TOOLS: ToolDef[] = [
  {
    name: 'routine_note',
    effect: 'local',
    description: `Save notes for the next run of this routine, up to ${NOTES_MAX_CHARS.toLocaleString('en-US')} characters. Replaces the notes saved before (it does not append), so include anything earlier you still want to keep. The next run sees the notes and the last two reports.`,
    parameters: obj({ text: { type: 'string', description: 'The full notes for the next run.' } }, ['text']),
    activity: 'remembering',
    label: 'Saving a note for the next run',
    impl: async (a, ctx) => {
      const result = saveRoutineNote({ userId: ctx.userId, botId: ctx.botId, jobId: ctx.jobId, text: String(a.text ?? '') });
      return { output: result.text, summary: result.ok ? 'Saved a note for the next run' : 'Note not saved', ...(result.ok ? {} : { isError: true }) };
    },
  },
  {
    name: 'routine_run_again',
    effect: 'write_idempotent',
    description: `Run this routine once more, ${RUN_AGAIN_MIN_MINUTES} to ${RUN_AGAIN_MAX_MINUTES} minutes from now, when something is still pending (for example a reply you are waiting for). At most 3 extra runs in a row and a daily limit per routine. One per run.`,
    parameters: obj({ in_minutes: { type: 'integer', minimum: RUN_AGAIN_MIN_MINUTES, maximum: RUN_AGAIN_MAX_MINUTES, description: 'Minutes from now.' } }, ['in_minutes']),
    activity: 'working',
    label: 'Setting another run',
    impl: async (a, ctx) => {
      const result = requestRunAgain({ userId: ctx.userId, botId: ctx.botId, jobId: ctx.jobId, inMinutes: Number(a.in_minutes) });
      return { output: result.text, summary: result.ok ? 'Set another run' : 'Another run not set', ...(result.ok ? {} : { isError: true }) };
    },
  },
];
