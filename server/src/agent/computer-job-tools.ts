import type { ToolDef } from './tools.js';
import { db } from '../db.js';
import { flagMode } from '../lib/flags.js';

/**
 * Background jobs on the Bot's cloud computer: long-running commands that keep running while the Bot
 * does other work, across app restarts and deploys (see computers/jobs.ts). Offered only when the
 * account's computer supports them (capabilities.jobs: the hosted cloud VM).
 */

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const jobs = () => import('../computers/jobs.js');
const json = (v: unknown) => JSON.stringify(v);

const WAKE_ON_EXIT = {
  type: 'boolean',
  description: 'Wake once when this background job ends, with its result.',
};
/** Resolve from the owning bot on both discovery and dispatch. Missing context fails closed. */
export function jobWakeOffered(botId?: string, userId?: string): boolean {
  const bot = botId && db.prepare('SELECT user_id FROM bots WHERE id=?').get(botId) as { user_id: string } | undefined;
  return !!bot && (!userId || userId === bot.user_id)
    && flagMode('job_notify', bot.user_id) === 'on' && flagMode('bot_waits', bot.user_id) === 'on';
}
export function computerJobParameters(tool: ToolDef, botId?: string, userId?: string) {
  if (tool.name !== 'computer_job_start' || !jobWakeOffered(botId, userId)) return tool.parameters;
  return { ...tool.parameters, properties: { ...(tool.parameters.properties as object), wake_on_exit: WAKE_ON_EXIT } };
}

export const COMPUTER_JOB_TOOL_NAMES = new Set(['computer_job_start', 'computer_job_poll', 'computer_job_tail', 'computer_job_cancel', 'computer_job_list']);

export const COMPUTER_JOB_TOOLS: ToolDef[] = [
  {
    name: 'computer_job_start',
    description: "Start a long-running bash command as a background job on your cloud computer (as the Bots' user, in your own folder). It runs detached, keeps running while you do other work and across app restarts, and keeps the computer awake until it ends. Returns its job_id right away: use that exact job_id when calling job tools. Refer to the job by its name when speaking to the user; keep job IDs out of visible messages. Use it for builds, downloads, data processing or anything over a minute or two; use shell for quick commands. For anything that should stop on its own (a temporary server, a watcher), set time_limit_minutes instead of adding your own timeout.",
    parameters: obj({
      command: { type: 'string', description: 'The bash command or script to run.' },
      name: { type: 'string', description: 'A short name shown in Activity, e.g. "Build the site".' },
      time_limit_minutes: { type: 'integer', minimum: 1, maximum: 1440, description: 'Optional. Stop the job after this many minutes (1 to 1440). A job stopped this way reports status timed_out, not failed.' },
    }, ['command']),
    activity: 'running_commands',
    label: 'Starting a background job',
    impl: async (a, ctx) => {
      const { startComputerJob, jobView } = await jobs();
      const limit = a.time_limit_minutes === undefined || a.time_limit_minutes === null ? undefined : Number(a.time_limit_minutes);
      const wake = a.wake_on_exit === true && jobWakeOffered(ctx.botId, ctx.userId) ? { wakeOnExit: true } : {};
      const row = await startComputerJob(ctx, { command: String(a.command ?? ''), name: a.name ? String(a.name) : undefined, timeLimitMinutes: limit, ...wake });
      // A plain sentence first: the id is the one thing the model must repeat exactly.
      const lead = `Started background job "${row.name}" with job_id ${row.id}.${limit ? ` It stops after ${limit} min.` : ''}${'wakeOnExit' in wake ? ' You will be woken once when it ends.' : ''}`;
      return { output: `${lead}\n${json({ ...jobView(row), note: 'Check it with computer_job_poll (wait_seconds waits for it to finish) and read output with computer_job_tail, using this exact job_id.' })}`, summary: `Started ${row.name}` };
    },
  },
  {
    name: 'computer_job_poll',
    description: 'Check a background job: status (starting, running, succeeded, failed, timed_out, cancelled, lost; timed_out means it reached its time limit), exit code, last heartbeat time and a short output excerpt. With wait_seconds (up to 280), waits for the job to finish first. Wakes the computer if it is asleep.',
    parameters: obj({ job_id: { type: 'string' }, wait_seconds: { type: 'integer', description: 'Wait up to this long for the job to finish (0 to 280). Default 0.' } }, ['job_id']),
    activity: 'waiting_on_command',
    label: 'Checking a background job',
    impl: async (a, ctx) => {
      const { pollComputerJob, jobView } = await jobs();
      const row = await pollComputerJob(ctx, String(a.job_id ?? ''), Number(a.wait_seconds ?? 0));
      const view = jobView(row);
      return { output: json(view), summary: `${row.name}: ${view.status.replace('_', ' ')}${row.exit_code !== null ? ` (exit ${row.exit_code})` : ''}` };
    },
  },
  {
    name: 'computer_job_tail',
    description: 'Read the last lines of a background job\'s stdout and stderr (secrets are redacted). Wakes the computer if it is asleep.',
    parameters: obj({ job_id: { type: 'string' }, lines: { type: 'integer', description: 'How many lines of each stream (1 to 500). Default 50.' } }, ['job_id']),
    activity: 'waiting_on_command',
    label: 'Reading job output',
    impl: async (a, ctx) => {
      const { tailComputerJob, jobView } = await jobs();
      const { row, stdout, stderr } = await tailComputerJob(ctx, String(a.job_id ?? ''), Number(a.lines ?? 50));
      const { output_excerpt: _excerpt, ...view } = jobView(row);
      return { output: json({ ...view, stdout, stderr }), summary: `Read output of ${row.name}` };
    },
  },
  {
    name: 'computer_job_cancel',
    description: 'Stop a running background job (its whole process group). Wakes the computer if it is asleep.',
    parameters: obj({ job_id: { type: 'string' } }, ['job_id']),
    activity: 'running_commands',
    label: 'Stopping a background job',
    impl: async (a, ctx) => {
      const { cancelComputerJob, jobView } = await jobs();
      const row = await cancelComputerJob(ctx, String(a.job_id ?? ''));
      const view = jobView(row);
      return { output: json(view), summary: `${row.name}: ${view.status.replace('_', ' ')}` };
    },
  },
  {
    name: 'computer_job_list',
    description: 'List your recent background jobs with their status, exit code and last heartbeat.',
    parameters: obj({ limit: { type: 'integer', description: '1 to 100. Default 20.' } }),
    activity: 'waiting_on_command',
    label: 'Listing background jobs',
    impl: async (a, ctx) => {
      const { listComputerJobs, jobView } = await jobs();
      const rows = await listComputerJobs(ctx, Number(a.limit ?? 20));
      return { output: json({ jobs: rows.map(jobView) }), summary: `${rows.length} background job${rows.length === 1 ? '' : 's'}` };
    },
  },
];
