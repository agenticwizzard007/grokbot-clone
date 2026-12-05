import { useStore } from '../../store';
import { waitingCount } from '../../../../server/src/needs-you-count';
import { navigation, useConfigUI } from '../../configStore';
import { Glyph } from './glyphs';
import { useNeedsYou, useTasks } from './taskData';
import { taskCountState, taskCountText } from '../../lib/taskCount';
import { TaskCount } from './TaskCount';

/** Sidebar entry with the number of tasks waiting on the user. */
export function TasksIsland() {
  const view = useConfigUI((s) => s.view);
  const settingsOpen = useConfigUI((s) => s.appSettings !== null);
  const tab = useConfigUI(s => s.workRoute.tab);
  const modal = useStore(s => s.modal);
  const active = view === 'tasks' && tab !== 'Reports' && !settingsOpen && !modal;
  const { tasks, error } = useTasks();
  const attention = useNeedsYou();
  // One number for everything open that needs the user. The server reads items and tasks in
  // one pass (`count`), so the badge never adds two snapshots taken at different moments; the
  // local fallback applies the same rule.
  const waiting = attention.count ?? (attention.items ? waitingCount(attention.items, tasks ?? []) : 0);
  const countState = taskCountState(attention.count !== null ? [{ known: attention.items !== null, ...attention }] : [{ known: tasks !== null, error }, { known: attention.items !== null, ...attention }]);
  return (
    <button type="button" className={`sidebar-island${active ? ' is-active' : ''}`} onClick={() => useConfigUI.getState().requestLeaveBotSettings(() => {
      navigation.navigate({ kind: 'work', route: { tab: 'Tasks' } });
    })} title={countState !== 'ready' ? `Pending input count ${countState}` : waiting ? `${waiting} ${waiting === 1 ? 'item needs' : 'items need'} your input` : 'Tasks'} aria-label={`Tasks${countState === 'ready' && waiting > 0 ? ` ${taskCountText(waiting)}` : ''}`} aria-pressed={active}>
      <span className="sidebar-island__icon"><Glyph name="tasks" size={18} /></span><span className="sidebar-island__label">Tasks</span>{' '}
      <TaskCount className="sidebar-island__count" state={countState} count={waiting} label={`${waiting} waiting on you`} quietZero />
    </button>
  );
}

