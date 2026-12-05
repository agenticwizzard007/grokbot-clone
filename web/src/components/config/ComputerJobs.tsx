import { useEffect, useState } from 'react';
import { CircleAlert, CircleDot, Check, CircleSlash, TimerOff } from 'lucide-react';
import { Row, Section } from '../layout';
import { configApi, type ComputerJob } from '../../lib/configApi';
import { useVersion } from '../../configStore';
import { feedTime } from '../../lib/time';

const STATUS: Record<ComputerJob['status'], { label: string; icon: typeof Check; tone: string }> = {
  starting: { label: 'Starting', icon: CircleDot, tone: 'primary' },
  running: { label: 'Running', icon: CircleDot, tone: 'primary' },
  succeeded: { label: 'Finished', icon: Check, tone: 'success' },
  failed: { label: 'Failed', icon: CircleAlert, tone: 'danger' },
  timed_out: { label: 'Stopped at time limit', icon: TimerOff, tone: 'neutral' },
  cancelled: { label: 'Cancelled', icon: CircleSlash, tone: 'warn' },
  lost: { label: 'Stopped unexpectedly', icon: CircleAlert, tone: 'danger' },
};

function detail(job: ComputerJob) {
  const active = job.status === 'starting' || job.status === 'running';
  if (active) {
    const beat = job.heartbeat_age_seconds === null ? 'waiting for its first heartbeat'
      : job.heartbeat_age_seconds < 60 ? `last heartbeat ${job.heartbeat_age_seconds} s ago` : `last heartbeat ${Math.round(job.heartbeat_age_seconds / 60)} min ago`;
    return `${STATUS[job.status].label} · ${beat}`;
  }
  // Reaching its own limit is how such a job ends: no exit code or error.
  if (job.status === 'timed_out') return `${STATUS.timed_out.label}${job.time_limit_minutes ? ` · ${job.time_limit_minutes} min limit` : ''}`;
  return `${STATUS[job.status].label}${job.exit_code !== null ? ` · exit code ${job.exit_code}` : ''}${job.error && job.status !== 'succeeded' ? ` · ${job.error}` : ''}`;
}

/** Background jobs on the Bot's cloud computer (started by the Bot with computer_job_start). Hidden when there are none. */
export function ComputerJobsSection({ botId, onLoad }: { botId: string; onLoad?: () => void }) {
  const version = useVersion(`computer-jobs:${botId}`);
  const [jobs, setJobs] = useState<ComputerJob[] | null>(null);
  useEffect(() => {
    let current = true;
    configApi.computerJobs(botId).then(r => { if (current) setJobs(r.jobs); }).catch(() => {}).finally(() => { if (current) onLoad?.(); });
    return () => { current = false; };
  }, [botId, version, onLoad]);
  // Heartbeat ages move while a job runs, even without a server event.
  const active = !!jobs?.some(j => j.status === 'starting' || j.status === 'running');
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => { configApi.computerJobs(botId).then(r => setJobs(r.jobs)).catch(() => {}); }, 15_000);
    return () => clearInterval(timer);
  }, [botId, active]);
  if (!jobs?.length) return null;
  return (
    <Section title="Background jobs">
      {jobs.map(job => {
        const s = STATUS[job.status] ?? STATUS.running;
        const Icon = s.icon;
        const when = Date.parse(job.finished_at ?? job.started_at ?? '') || null;
        return <Row key={job.job_id} className="pb-feed-row"
          leading={<Icon size={18} className={`pb-status-icon pb-status-icon--${s.tone}`} aria-hidden />}
          title={job.name}
          subtitle={<><div className="cfg-row__sub">{detail(job)}</div>{job.output_excerpt && <pre className="cfg-row__sub computer-job__excerpt">{job.output_excerpt}</pre>}</>}
          trailing={when ? <span className="pb-feed__time">{feedTime(when)}</span> : undefined} />;
      })}
    </Section>
  );
}
