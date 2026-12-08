import { Card, Page } from './layout';

/**
 * Loading placeholders for screens whose code or data is still arriving. Each one
 * uses the paddings, heights and grid of the screen it stands in for (styles in
 * skeletons.css, loaded with the entry bundle), so the loaded screen replaces it
 * without moving the shell around it. Bars pulse only without reduced motion.
 */
function Bar({ width, height, className }: { width?: number | string; height?: number; className?: string }) {
  return <span className={`skeleton-bar${className ? ` ${className}` : ''}`} style={{ width, height }} />;
}

function Lines({ widths = ['42%', '100%', '78%'] }: { widths?: string[] }) {
  return <div className="skeleton-lines">{widths.map((width, index) => <Bar key={index} width={width} height={index ? 14 : 16} />)}</div>;
}

/** Generic page: a title and a few cards (Bots, Create a Bot, Bot settings). */
export function PageSkeleton({ label = 'Loading' }: { label?: string }) {
  return <main className="skeleton-page" role="status" aria-label={label}>
    <Page type="list"><div className="skeleton-stack" aria-hidden>
      <div className="skeleton-heading"><Bar width="38%" height={28} /><Bar width="56%" /></div>
      <Card className="skeleton-card"><Lines /></Card>
      <Card className="skeleton-card"><Lines widths={['36%', '92%']} /></Card>
      <Card className="skeleton-card"><Lines widths={['48%', '84%']} /></Card>
    </div></Page>
  </main>;
}

/** Bot details: the section tabs, then cards in the details page column. */
export function DetailsSkeleton() {
  return <div className="skeleton-details" role="status" aria-label="Loading Bot details">
    <div className="skeleton-details__tabs" aria-hidden>
      {Array.from({ length: 6 }, (_, index) => <span key={index} className="skeleton-details__tab"><Bar width={18} height={18} className="skeleton-details__icon" /><Bar width={56} height={12} /></span>)}
    </div>
    <Page type="form"><div className="skeleton-stack" aria-hidden>
      <Card className="skeleton-card"><Lines widths={['30%', '64%']} /></Card>
      <div className="skeleton-pills"><Bar width={64} height={20} /><Bar width={150} height={20} /></div>
      <Card className="skeleton-card"><Lines /></Card>
      <Card className="skeleton-card"><Lines widths={['44%', '90%', '70%']} /></Card>
    </div></Page>
  </div>;
}

/** The Setup tab below its status row: section tabs and the first sections. */
export function SetupSkeleton() {
  return <div className="skeleton-setup">
    <p className="sr-only" role="status">Loading configuration...</p>
    <div className="skeleton-setup__tabs" aria-hidden>{Array.from({ length: 4 }, (_, index) => <Bar key={index} height={44} />)}</div>
    <div className="skeleton-stack" aria-hidden>
      <Lines widths={['32%', '100%', '86%', '64%']} />
      <Lines widths={['40%', '94%', '72%']} />
    </div>
  </div>;
}

/** Tasks toolbar and status columns while the first task list loads. */
export function TasksBoardSkeleton() {
  return <div className="skeleton-tasks-board" role="status" aria-label="Loading tasks">
    <div className="skeleton-tasks-board__toolbar" aria-hidden>
      <div className="skeleton-tasks-board__filters">{Array.from({ length: 4 }, (_, index) => <Bar key={index} height={44} />)}</div>
      <div className="skeleton-tasks-board__tools"><Bar height={44} /><Bar height={44} /></div>
    </div>
    <div className="skeleton-tasks-board__columns" aria-hidden>
      {Array.from({ length: 3 }, (_, index) => <div key={index} className="skeleton-tasks-board__column">
        <Bar width="48%" height={18} />
        <Card className="skeleton-card"><Lines widths={['86%', '54%']} /></Card>
      </div>)}
    </div>
  </div>;
}

/** The whole Tasks page while its code loads: tabs, heading and board. */
export function TasksSkeleton() {
  return <main className="skeleton-tasks" role="status" aria-label="Loading Tasks">
    <Page type="list"><div className="skeleton-tasks__inner" aria-hidden>
      <div className="skeleton-tasks__tabs">{Array.from({ length: 4 }, (_, index) => <Bar key={index} width={64} height={16} />)}</div>
      <div className="skeleton-tasks__heading"><div className="skeleton-lines"><Bar width={120} height={28} /><Bar width={210} /></div><Bar className="skeleton-tasks__add" height={44} /></div>
      <TasksBoardSkeleton />
    </div></Page>
  </main>;
}

/** Signed-in shell while its code loads: sidebar or phone bars around a page. */
export function BootSkeleton() {
  return <div className="boot boot-skeleton" role="status" aria-label="Loading Swarm">
    <div className="boot-skeleton__sidebar" aria-hidden>
      <Bar width={120} height={28} />
      <div className="skeleton-lines">{Array.from({ length: 3 }, (_, index) => <Bar key={index} height={36} />)}</div>
      <div className="skeleton-lines">{Array.from({ length: 3 }, (_, index) => <Bar key={index} height={48} />)}</div>
    </div>
    <div className="boot-skeleton__main" aria-hidden>
      <div className="boot-skeleton__header"><Bar width={140} height={18} /></div>
      <div className="boot-skeleton__content"><Page type="list"><div className="skeleton-stack">
        <div className="skeleton-heading"><Bar width="38%" height={28} /><Bar width="56%" /></div>
        <Card className="skeleton-card"><Lines /></Card>
        <Card className="skeleton-card"><Lines widths={['36%', '92%']} /></Card>
      </div></Page></div>
      <div className="boot-skeleton__tabs">{Array.from({ length: 4 }, (_, index) => <Bar key={index} width={22} height={22} />)}</div>
    </div>
  </div>;
}
