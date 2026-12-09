import { Card, Row } from '../layout';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import type { Bot } from '@shared/types';
import { configApi, type BotAnalytics } from '../../lib/configApi';
import { reportRangeLabel } from '../../lib/usageCopy';
import { niceTicks } from './UsageSection';
import { PriorityNav } from '../PriorityNav';
import { cumulativeHours, slotCentre } from './analyticsSeries';
import '../../styles/analytics.css';

/**
 * A Bot's analytics (Bot settings → Analytics): messages per day and an estimate of the time it saved.
 * Designed in Paper (Swarm — Mobile → Composer & Analytics → Bot settings · Analytics).
 */
type Range = '7d' | '30d' | '90d';
const RANGES: { value: Range; label: string }[] = [{ value: '7d', label: '7 days' }, { value: '30d', label: '30 days' }, { value: '90d', label: '90 days' }];
const dayLabel = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
/** 0.5 → "30 min", 70 → "70 h", 7.5 → "7.5 h". */
export const fmtHours = (min: number) => (min < 60 ? `${Math.round(min)} min` : `${Math.round((min / 60) * 10) / 10} h`);

export function BotAnalyticsTab({ bot }: { bot: Bot }) {
  const [range, setRange] = useState<Range>('7d');
  const [data, setData] = useState<BotAnalytics | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [inspectDay, setInspectDay] = useState('');
  const [detailsOpen, setDetailsOpen] = useState(false);
  const changeRange = (next: Range) => { if (next !== range) { setData(null); setError(null); setInspectDay(''); setRange(next); } };
  useEffect(() => {
    let alive = true;
    configApi.botAnalytics(bot.id, range).then((d) => { if (alive) { setData(d); setError(null); } }).catch((e) => alive && setError((e as Error).message));
    return () => { alive = false; };
  }, [bot.id, range, retry]);

  const rangePicker = <PriorityNav role="group" label="Period">{RANGES.map(item => <button key={item.value} type="button" aria-pressed={range === item.value} onClick={() => changeRange(item.value)}>{item.label}</button>)}</PriorityNav>;
  if (error) return <div className="cfg-page an-page">{rangePicker}<p className="cfg-error" role="alert">{error}</p><button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => { setError(null); setRetry(value => value + 1); }}>Retry analytics</button></div>;
  if (!data || data.range !== range) return <div className="cfg-page an-page">{rangePicker}<p role="status">Loading analytics...</p></div>;
  // Calendar order, the same order the cumulative series is summed in (R2F-035).
  const days = [...data.days].sort((a, b) => a.day.localeCompare(b.day));
  if (!days.length) return <div className="cfg-page an-page">{rangePicker}<p>No analytics available for this period.</p></div>;
  const hoursTotal = data.totals.minutesSaved / 60;
  const r = data.rates;
  const method = `Estimated from what ${bot.name} did: about ${r.pageRead} minutes per page it read, ${r.webSearch} per web search or app action, ${r.command} per command, ${r.computerStep * 60} seconds per computer step, and writing at ${r.wordsPerMinute} words a minute.`;
  const maxBreak = Math.max(...data.breakdown.map((b) => b.minutes), 1);
  const selectedDay = days.find(day => day.day === inspectDay) ?? days[days.length - 1];
  // Days are bucketed on the server in the account time zone (UTC when none is set); labels say which.
  const zoneLabel = (data.timezone || 'UTC').replace(/_/g, ' ');

  return (
    <div className="cfg-page an-page">
      <Row title="Messages" trailing={<strong>{data.totals.messages}</strong>} />
      <Row title="Saved" trailing={<strong title="Estimated time saved">{Math.round(data.totals.minutesSaved)}m</strong>} />
      <details className="pb-disclosure" open={detailsOpen} onToggle={event => setDetailsOpen(event.currentTarget.open)}><summary>Details</summary>
      <div className="an-range">
        <span className="an-range__span">{reportRangeLabel(days, data.timezone)}</span>
        {rangePicker}
      </div>
      <div className="an-cards">
        <Card className="pb-an-card" role="region" aria-label="Messages">
          <div className="an-card__label">Messages</div>
          <div className="an-card__value">{data.totals.messages.toLocaleString('en-US')}</div>
          <div className="an-card__label">Messages per day</div>
          <BarChart days={days} />
        </Card>
        <Card className="pb-an-card is-saved" role="region" aria-label="Estimated time saved">
          <div className="an-card__label">Estimated time saved</div>
          <div className="an-card__value">{hoursTotal < 1 ? Math.round(data.totals.minutesSaved) : Math.round(hoursTotal * 10) / 10}<span className="an-card__unit">{hoursTotal < 1 ? 'minutes' : 'hours'}</span></div>
          <div className="an-card__label">Cumulative time saved</div>
          <CumulativeChart days={days} />
        </Card>
      </div>
      {data.breakdown.length > 0 && (
        <section className="an-where" aria-label="Where the time went">
          <div className="an-where__head"><span>Where the time went</span><span className="an-where__note">Estimated</span></div>
          <ul>
            {data.breakdown.map((b) => (
              <li key={b.key} className="an-where__row">
                <span className="an-where__label">{b.label}</span>
                <span className="an-where__bar" aria-hidden><span style={{ width: `${(b.minutes / maxBreak) * 100}%` }} /></span>
                <span className="an-where__figure">{fmtHours(b.minutes)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      <div className="an-actions">
        <details className="usage-table an-table">
          <summary>Show as a table</summary>
          <div className="an-table__scroll"><table>
            <thead><tr><th>Day ({zoneLabel})</th><th>Messages</th><th>Time saved</th></tr></thead>
            <tbody>{days.map(day => <tr key={day.day}><td>{dayLabel(day.day)}</td><td>{day.messages}</td><td>{day.minutesSaved ? fmtHours(day.minutesSaved) : '-'}</td></tr>)}</tbody>
          </table></div>
        </details>
        <details><summary>Inspect a day</summary><label>Day ({zoneLabel}) <select aria-label={`Day (${zoneLabel})`} value={selectedDay.day} onChange={event => setInspectDay(event.target.value)}>{days.map(day => <option key={day.day} value={day.day}>{dayLabel(day.day)}</option>)}</select></label><p>{selectedDay.messages} messages · {fmtHours(selectedDay.minutesSaved)} estimated time saved</p></details>
        <details><summary>How time saved is estimated</summary><p className="an-method">{method}</p></details>
      </div>
      </details>
    </div>
  );
}

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [w, setW] = useState(300);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(e.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

/** Shared frame: grid, y values on the right, three date labels, a per-day hover/tap readout. */
function Frame({ days, ticks, top, children, readout, onPick, pick }: {
  days: BotAnalytics['days']; ticks: number[]; top: number; children: (w: number) => ReactNode; readout: (i: number) => string; onPick: (i: number | null) => void; pick: number | null;
}) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const H = 150;
  const at = (e: ReactPointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    onPick(Math.min(days.length - 1, Math.max(0, Math.floor(((e.clientX - r.left) / r.width) * days.length))));
  };
  const mid = Math.floor((days.length - 1) / 2);
  // The readout sits over its day but is measured and kept inside the plot: a fixed left, centre or right
  // alignment pushed the last day's readout past the edge when there were only a few days.
  const tip = useRef<HTMLDivElement>(null);
  const tipText = pick !== null && days[pick] ? readout(pick) : null;
  const [tipLeft, setTipLeft] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = tip.current;
    if (!el || pick === null) { setTipLeft(null); return; }
    const width = el.offsetWidth;
    setTipLeft(Math.max(0, Math.min(w - width, slotCentre(pick, days.length) * w - width / 2)));
  }, [pick, w, days.length, tipText]);
  return (
    <div className="an-chart">
      <div className="an-chart__row">
        <div ref={ref} className="an-plot" style={{ height: H }} onPointerDown={at} onPointerMove={at} onPointerLeave={(e) => { if (e.pointerType === 'mouse') onPick(null); }} role="img" aria-label={readout(days.length - 1)}>
          {ticks.map((t) => <div key={t} className="an-grid" style={{ bottom: `${(t / top) * 100}%` }} />)}
          {children(w)}
          {tipText !== null && <div ref={tip} className="an-tip" style={{ left: tipLeft ?? 0, visibility: tipLeft === null ? 'hidden' : undefined }}>{tipText}</div>}
        </div>
        <div className="an-axis" style={{ height: H }} aria-hidden>{ticks.map((t) => <span key={t} style={{ bottom: `${(t / top) * 100}%` }}>{Math.round(t * 10) / 10}</span>)}</div>
      </div>
      {/* R2F-035: date labels sit under their day's slot, where the bars and line points are drawn, so the
          last point lines up with the last date instead of reading as a peak half a slot early. */}
      <div className="an-dates" aria-hidden>{[...new Set([0, mid, days.length - 1])].map(i => {
        // Centred on the slot, but never past the plot's edges when slots are narrower than a label.
        const at = `${slotCentre(i, days.length) * 100}%`;
        const left = i === 0 ? `max(20px, ${at})` : i === days.length - 1 ? `min(calc(100% - 20px), ${at})` : at;
        return <span key={i} style={{ left }}>{dayLabel(days[i].day)}</span>;
      })}</div>
    </div>
  );
}

function BarChart({ days }: { days: BotAnalytics['days'] }) {
  const [pick, setPick] = useState<number | null>(null);
  const ticks = niceTicks(Math.max(...days.map((d) => d.messages), 1));
  const top = ticks[ticks.length - 1] || 1;
  return (
    <Frame days={days} ticks={ticks} top={top} pick={pick} onPick={setPick}
      readout={(i) => `${dayLabel(days[i].day)}: ${days[i].messages} message${days[i].messages === 1 ? '' : 's'}`}>
      {() => (
        <div className="an-bars">
          {days.map((d, i) => (
            <div key={d.day} className={`an-bar-slot${pick !== null && pick !== i ? ' is-dim' : ''}`}>
              {d.messages > 0 && <div className="an-bar" style={{ height: `${(d.messages / top) * 100}%` }} />}
            </div>
          ))}
        </div>
      )}
    </Frame>
  );
}

function CumulativeChart({ days }: { days: BotAnalytics['days'] }) {
  const [pick, setPick] = useState<number | null>(null);
  const cum = useMemo(() => cumulativeHours(days), [days]);
  const ticks = niceTicks(Math.max(cum[cum.length - 1] ?? 0, 1));
  const top = ticks[ticks.length - 1] || 1;
  const H = 150;
  return (
    <Frame days={days} ticks={ticks} top={top} pick={pick} onPick={setPick}
      readout={(i) => `${dayLabel(days[i].day)}: ${fmtHours(days[i].minutesSaved)} that day · ${fmtHours(cum[i] * 60)} so far`}>
      {(w) => {
        const x = (i: number) => slotCentre(i, days.length) * w; // slot centres, like the bars, dates and readout
        const y = (v: number) => H - (v / top) * H;
        const line = cum.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join(' ');
        return (
          <svg className="an-line" width={w} height={H} viewBox={`0 0 ${w} ${H}`} aria-hidden>
            <path d={`${line} L${x(cum.length - 1).toFixed(1)} ${H} L${x(0).toFixed(1)} ${H} Z`} className="an-line__area" />
            <path d={line} className="an-line__stroke" />
            {pick !== null && <><line x1={x(pick)} x2={x(pick)} y1={0} y2={H} className="an-line__cross" /><circle cx={x(pick)} cy={y(cum[pick])} r={4} className="an-line__dot" /></>}
          </svg>
        );
      }}
    </Frame>
  );
}
