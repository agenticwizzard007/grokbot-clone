import { useEffect, useState } from 'react';
import type { Bot } from '@shared/types';
import { Card, Row, Section } from '../layout';
import { configApi, type BotAnalytics } from '../../lib/configApi';
import { useNeedsYou, useTasks } from './taskData';
import { openNeedsYou } from './TaskCards';
import { navigation, openConversation, useConfigUI } from '../../configStore';
import { MembersCard } from '../MembersCard';
import { VoiceSettings } from '../VoiceSettings';
import { fmtHours } from './BotAnalyticsTab';
import { HandoffList } from '../../handoffs/HandoffList';
import { ComputerJobsSection } from './ComputerJobs';
import { Check, CircleAlert, CircleDot, ClipboardCheck, MessageCircleQuestion, Plug, ShieldAlert } from 'lucide-react';
import type { NeedsYouItem } from '../../lib/api';
import { feedTime } from '../../lib/time';
import { ActivityFeed } from '../../activity/ActivityFeed';

const ATTENTION_ICON: Record<NeedsYouItem['type'], typeof Check> = { approval: ShieldAlert, question: MessageCircleQuestion, setup_review: ClipboardCheck, connect: Plug };
const TASK_ICON = { done: [Check, 'success'], working: [CircleDot, 'primary'], needs_input: [CircleAlert, 'warn'] } as const;
const feedIcon = (Icon: typeof Check, tone: string) => <Icon size={18} className={`pb-status-icon pb-status-icon--${tone}`} aria-hidden />;
const time = (ts: number) => <span className="pb-feed__time">{feedTime(ts)}</span>;

export function BotActivity({ bot }: { bot: Bot }) {
  const tasks = useTasks(bot.id);
  const attention = useNeedsYou(bot.id);
  const [runs, setRuns] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/jobs', { credentials: 'include', signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error('Runs unavailable');
      const { jobs } = await response.json() as { jobs?: { bot_id: string; created_at: number }[] };
      if (!jobs || controller.signal.aborted) return;
      const since = Date.now() - 7 * 86400000;
      const count = jobs.filter(job => job.bot_id === bot.id && job.created_at >= since).length;
      setRuns(`${count}${jobs.length >= 200 && jobs[jobs.length - 1].created_at >= since ? '+' : ''}`);
    }).catch(() => {});
    return () => controller.abort();
  }, [bot.id]);
  const [analytics, setAnalytics] = useState<BotAnalytics | null>(null);
  useEffect(() => { let current = true; configApi.botAnalytics(bot.id, '7d').then(value => { if (current) setAnalytics(value); }).catch(() => {}); return () => { current = false; }; }, [bot.id]);
  return <>
    <Section><div className="pb-activity-stats">
      <Card><span>Runs this week</span><strong>{runs ?? '-'}</strong><small>Last 7 days</small></Card>
      <Card><span>Approvals</span><strong>{attention.items ? attention.items.filter(item => item.type === 'approval').length : '-'}</strong><small>Pending</small></Card>
      <Card><span>Time saved</span><strong>{analytics?.totals ? fmtHours(analytics.totals.minutesSaved) : '-'}</strong><small>Estimated</small></Card>
    </div></Section>
    {bot.kind !== 'room' && <Section><ActivityFeed key={bot.id} botId={bot.id} /></Section>}
    <Section title="Activity">
      {(tasks.error || attention.error) && <Row title="Could not refresh" trailing={<button className="cfg-btn cfg-btn--secondary" onClick={() => { tasks.retry(); attention.retry(); }}>Retry</button>} />}
      {attention.items?.map(item => <Row key={`${item.type}:${item.id}`} className="pb-feed-row" leading={feedIcon(ATTENTION_ICON[item.type] ?? CircleAlert, item.type === 'connect' ? 'danger' : 'warn')} title={item.title} trailing={<>{time(item.createdAt)}<button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => openNeedsYou(item)}>Review</button></>} />)}
      {tasks.tasks?.slice(0, 5).map(task => {
        const [Icon, tone] = TASK_ICON[task.state] ?? TASK_ICON.working;
        return <Row key={task.id} className="pb-feed-row" leading={feedIcon(Icon, tone)} title={task.title} trailing={<>{time(task.updatedAt)}<button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => openConversation(bot.id)}>{task.state === 'done' ? 'View result' : 'Open chat'}</button></>} />;
      })}
      {!tasks.error && !attention.error && (tasks.tasks === null || attention.items === null) && <p role="status">Loading activity...</p>}
      {!tasks.error && !attention.error && tasks.tasks !== null && attention.items !== null && !tasks.tasks.length && !attention.items.length && <p>No tasks or approvals yet.</p>}
    </Section>
    {bot.kind !== 'room' && <ComputerJobsSection botId={bot.id} />}
    {bot.kind !== 'room' && <HandoffList key={bot.id} botId={bot.id} />}
    {bot.kind === 'room' ? <Section title="Members"><MembersCard room={bot} /></Section> : <details className="pb-disclosure"><summary>More</summary>
      <Row title="Routines" trailing={<button className="cfg-btn cfg-btn--secondary" onClick={() => useConfigUI.getState().openBotSettings(bot.id, 'routines')}>Manage routines</button>} />
      <Row title="Computer" trailing={<button className="cfg-btn cfg-btn--secondary" onClick={() => useConfigUI.getState().openAppSettings('computer')}>Computer settings</button>} />
      <Row title="Goals" trailing={<button className="cfg-btn cfg-btn--secondary" onClick={() => navigation.navigate({ kind: 'work', route: { tab: 'Goals' } })}>Open goals</button>} />
      <VoiceSettings bot={bot} compact />
    </details>}
  </>;
}
