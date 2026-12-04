import type { ToolDef } from './tools.js';

/**
 * Background jobs on the Bot's cloud computer: long-running commands that keep running while the Bot
 * does other work, across app restarts and deploys (see computers/jobs.ts). Offered only when the
 * account's computer supports them (capabilities.jobs: the hosted cloud VM).
 */

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const jobs = () => import('../computers/jobs.js');
const json = (v: unknown) => JSON.stringify(v);

export const COMPUTER_JOB_TOOL_NAMES = new Set(['computer_job_start', 'computer_job_poll', 'computer_job_tail', 'computer_job_cancel', 'computer_job_list']);

export const COMPUTER_JOB_TOOLS: ToolDef[] = [
  {
    name: 'computer_job_start',
    description: "Start a long-running bash command as a background job on your cloud computer (as the Bots' user, in your own folder). It runs detached, keeps running while you do other work and across app restarts, and keeps the computer awake until it ends. Returns a job_id right away. Use it for builds, downloads, data processing or anything over a minute or two; use shell for quick commands.",
    parameters: obj({ command: { type: 'string', description: 'The bash command or script to run.' }, name: { type: 'string', description: 'A short name shown in Activity, e.g. "Build the site".' } }, ['command']),
    activity: 'running_commands',
    label: 'Starting a background job',
    impl: async (a, ctx) => {
      const { startComputerJob, jobView } = await jobs();
      const row = await startComputerJob(ctx, { command: String(a.command ?? ''), name: a.name ? String(a.name) : undefined });
      return { output: json({ ...jobView(row), note: 'Check it with computer_job_poll (wait_seconds waits for it to finish) and read output with computer_job_tail.' }), summary: `Started ${row.name}` };
    },
  },
  {
    name: 'computer_job_poll',
    description: 'Check a background job: status (starting, running, succeeded, failed, cancelled, lost), exit code, last heartbeat time and a short output excerpt. With wait_seconds (up to 280), waits for the job to finish first. Wakes the computer if it is asleep.',
    parameters: obj({ job_id: { type: 'string' }, wait_seconds: { type: 'integer', description: 'Wait up to this long for the job to finish (0 to 280). Default 0.' } }, ['job_id']),
    activity: 'waiting_on_command',
    label: 'Checking a background job',
    impl: async (a, ctx) => {
      const { pollComputerJob, jobView } = await jobs();
      const row = await pollComputerJob(ctx, String(a.job_id ?? ''), Number(a.wait_seconds ?? 0));
      return { output: json(jobView(row)), summary: `${row.name}: ${row.status}${row.exit_code !== null ? ` (exit ${row.exit_code})` : ''}` };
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
      return { output: json(jobView(row)), summary: `${row.name}: ${row.status}` };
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
