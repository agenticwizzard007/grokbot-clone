import { useState } from 'react';
import type { Bot } from '@shared/types';
import { CircleAlert, CircleCheck, CircleDot, Plus } from 'lucide-react';
import { Row, Section } from '../layout';
import { useTasks, useNeedsYou } from './taskData';
import { TaskActions, TaskHandoffProvider, openNeedsYou, type HandoffTask } from './TaskCards';
import { openConversation } from '../../configStore';
import { prefillComposer } from '../Composer';
import { feedTime } from '../../lib/time';
import { PriorityNav } from '../PriorityNav';
import { AgentWorkflowPanel } from '../../flow/AgentWorkflowPanel';

export function BotTasksPage({ bot }: { bot: Bot }) {
  return <TaskHandoffProvider><BotTasksContent bot={bot} /></TaskHandoffProvider>;
}

// Tasks have no completion toggle, so the leading slot shows the state as an icon.
const TASK_STATE = {
  done: { label: 'Done', tone: 'success', Icon: CircleCheck },
  working: { label: 'Doing', tone: 'primary', Icon: CircleDot },
  needs_input: { label: 'Needs you', tone: 'warn', Icon: CircleAlert },
} as const;

function BotTasksContent({ bot }: { bot: Bot }) {
  const tasks = useTasks(bot.id), attention = useNeedsYou(bot.id);
  const [filter, setFilter] = useState('open');
  const visible = tasks.tasks?.filter(task => filter === 'all' || (filter === 'done') === (task.state === 'done'));
  const showAttention = filter !== 'done';
  const empty = tasks.tasks !== null && (filter === 'done' || attention.items !== null) && !visible?.length && (!showAttention || !attention.items?.length);
  const addTask = (placement: 'bar' | 'end') => <button className={`cfg-btn cfg-btn--secondary pb-tasks__add pb-tasks__add--${placement}`} type="button" onClick={() => { prefillComposer(bot.id, 'Please add a task: '); openConversation(bot.id); }}><Plus size={16} aria-hidden />Add task</button>;
  return <Section className="pb-tasks">
    <AgentWorkflowPanel bots={[bot]} botId={bot.id} headingLevel={2} />
    <div className="pb-tasks__bar">
      <PriorityNav role="radiogroup" label="Task filter">{['Open', 'Done', 'All'].map(label => <button key={label} type="button" role="radio" aria-checked={filter === label.toLowerCase()} onClick={() => setFilter(label.toLowerCase())}>{label}</button>)}</PriorityNav>
      {addTask('bar')}
    </div>
    {(tasks.error || attention.error) && <Row title="Could not refresh" trailing={<button className="cfg-btn cfg-btn--secondary" onClick={() => { tasks.retry(); attention.retry(); }}>Retry</button>} />}
    {showAttention && attention.items?.map(item => <Row key={`${item.type}:${item.id}`} className="pb-task-row" leading={<CircleAlert size={20} className="pb-status-icon pb-status-icon--warn" aria-hidden />} title={item.title} subtitle={feedTime(item.createdAt)} trailing={<button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => openNeedsYou(item)}>Review</button>} />)}
    {visible?.map((task: HandoffTask) => {
      const state = TASK_STATE[task.state] ?? TASK_STATE.working;
      return <Row key={task.id} className="pb-task-row" leading={<state.Icon size={20} className={`pb-status-icon pb-status-icon--${state.tone}`} aria-hidden />} title={task.title} subtitle={feedTime(task.updatedAt)}
        trailing={<><span className={`pb-pill pb-pill--${state.tone}`}>{state.label}</span><button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => openConversation(bot.id)}>Open chat</button></>}><TaskActions task={task} bot={bot} /></Row>;
    })}
    {!tasks.error && !attention.error && (tasks.tasks === null || showAttention && attention.items === null) && <p role="status">Loading tasks...</p>}
    {empty && !tasks.error && (!showAttention || !attention.error) && <p>No tasks yet.</p>}
    {addTask('end')}
  </Section>;
}
