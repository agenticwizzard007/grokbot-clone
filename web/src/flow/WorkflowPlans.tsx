import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { ArrowRight, Database, GitBranch, Play, Send, Sparkles, Workflow } from 'lucide-react';
import { workflowPlan, type SetupWorkflow, type WorkflowPlan } from '@shared/workflow-plan';
import { stripInternalIds } from '../lib/stripInternalIds';
import { layoutPlan, type MeasureText } from './plan-layout';
import './workflow-plans.css';

const kinds = {
  trigger: { label: 'Starts when', icon: Play }, source: { label: 'Source', icon: Database },
  action: { label: 'Agent action', icon: Sparkles }, decision: { label: 'Decision', icon: GitBranch },
  output: { label: 'Delivers to', icon: Send },
};
const clean = stripInternalIds;

export function WorkflowPlans({ workflows, onRequest, requestLabel = 'Ask agent to map the workflow', headingLevel = 3 }: {
  workflows: SetupWorkflow[]; onRequest?: () => void; requestLabel?: string; headingLevel?: 2 | 3;
}) {
  const [index, setIndex] = useState(0);
  const currentIndex = Math.min(index, Math.max(0, workflows.length - 1));
  const workflow = workflows[currentIndex];
  const id = useId();
  const Heading = headingLevel === 2 ? 'h2' : 'h3', Subheading = headingLevel === 2 ? 'h3' : 'h4';
  return <section className="workflow-plans" aria-labelledby={`${id}-title`}>
    <div className="workflow-plans__heading"><div><Heading id={`${id}-title`}><Workflow size={18} aria-hidden="true" />Agent workflow</Heading><p>The saved plan. Select a step to explore how information moves.</p></div><span className="workflow-plans__badge">Plan · Not live activity</span></div>
    {!workflow ? <div className="workflow-plans__empty"><p>The agent hasn't mapped this workflow yet.</p><p>Ask it to explain where information comes from, each action it takes, and where results go.</p>{onRequest && <button type="button" className="workflow-plans__request" onClick={onRequest}>{requestLabel}<ArrowRight size={16} aria-hidden="true" /></button>}</div> : <>
      {workflows.length > 1 ? <label className="workflow-plans__picker">Workflow<select aria-label="Workflow" value={currentIndex} onChange={event => setIndex(Number(event.target.value))}>{workflows.map((item, i) => <option key={i} value={i}>{clean(item.name)}</option>)}</select></label> : <Subheading className="workflow-plans__name">{clean(workflow.name)}</Subheading>}
      <WorkflowDiagram key={JSON.stringify(workflow)} workflow={workflow} headingLevel={headingLevel} />
      {!workflow.graph && <div className="workflow-plans__legacy"><p>Connected from the saved steps. Separate sources, destinations and decision branches haven't been mapped yet.</p>{onRequest && <button type="button" className="workflow-plans__request" onClick={onRequest}>{requestLabel}<ArrowRight size={16} aria-hidden="true" /></button>}</div>}
    </>}
  </section>;
}

function WorkflowDiagram({ workflow, headingLevel }: { workflow: SetupWorkflow; headingLevel: 2 | 3 }) {
  const Heading = headingLevel === 2 ? 'h3' : 'h4';
  const graph = useMemo(() => workflowPlan(workflow), [workflow]);
  const [selected, setSelected] = useState(graph.nodes.find(node => node.kind === 'action')?.id ?? graph.nodes[0].id);
  const [width, setWidth] = useState(700);
  const [expanded, setExpanded] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const id = useId().replace(/:/g, '');
  useLayoutEffect(() => {
    const element = container.current;
    if (!element) return;
    const measure = () => { if (element.clientWidth) setWidth(element.clientWidth); };
    measure();
    // The map can mount inside a display: none board (Tasks holds it behind a skeleton), where it has no
    // width yet. Apply the first real width before that frame paints, not one frame after it.
    const observer = new ResizeObserver(() => flushSync(measure)); observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const measure = useMemo(labelMeasure, []);
  const layout = useMemo(() => layoutPlan(graph, width, measure), [graph, width, measure]);
  const node = graph.nodes.find(node => node.id === selected)!;
  const select = (target: string) => {
    setSelected(target);
    buttons.current.get(target)?.focus({ preventScroll: true });
    buttons.current.get(target)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };
  const connected = (edge: WorkflowPlan['edges'][number]) => edge.from === selected || edge.to === selected;
  return <>
    <div className="workflow-plans__tools"><span>{graph.nodes.length} steps · {graph.edges.length} connections</span>{layout.height > 460 && <button type="button" onClick={() => setExpanded(value => !value)} aria-expanded={expanded} aria-controls={`${id}-viewport`}>{expanded ? 'Collapse chart' : 'Expand chart'}</button>}</div>
    <div ref={container} id={`${id}-viewport`} className={`workflow-plan__viewport${expanded ? ' is-expanded' : ''}`} tabIndex={0} role="region" aria-label={`${clean(workflow.name)} flowchart. Scroll to explore all steps.`}>
      <div className="workflow-plan__canvas" style={{ width: layout.width, height: layout.height }}>
        <svg className="workflow-plan__connectors" width={layout.width} height={layout.height} aria-hidden="true">
          <defs><marker id={`${id}-arrow`} className="workflow-plan__arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" /></marker><marker id={`${id}-arrow-selected`} className="workflow-plan__arrow is-connected" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" /></marker></defs>
          {layout.edges.map((edge, i) => <g key={i} className={`${connected(edge) ? 'is-connected' : ''}${edge.returning ? ' is-return' : ''}`} data-from={edge.from} data-to={edge.to}>
            <path className="workflow-plan__edge" d={edge.path} markerEnd={`url(#${id}-arrow${connected(edge) ? '-selected' : ''})`} />
            {edge.label && <foreignObject x={edge.labelX - 43} y={edge.labelY - 22} width="86" height="44"><div className="workflow-plan__edge-label" title={clean(edge.label)}>{clean(edge.label)}</div></foreignObject>}
          </g>)}
        </svg>
        {layout.nodes.map(item => {
          const { icon: Icon, label } = kinds[item.kind];
          return <button key={item.id} ref={element => { if (element) buttons.current.set(item.id, element); else buttons.current.delete(item.id); }}
            type="button" className={`workflow-plan__node is-${item.kind}${selected === item.id ? ' is-selected' : ''}`}
            style={{ left: item.x, top: item.y, width: item.width, height: item.height, ['--plan-label-lines' as string]: Math.max(3, layout.labelLines) }}
            title={clean(item.label)}
            aria-pressed={selected === item.id} aria-controls={`${id}-detail`}
            onClick={() => setSelected(item.id)}>
            <span className="workflow-plan__kind"><Icon size={14} aria-hidden="true" />{label}</span><strong>{clean(item.label)}</strong>
          </button>;
        })}
      </div>
    </div>
    <div className="workflow-plan__detail" id={`${id}-detail`} aria-live="polite" aria-atomic="true">
      <div><span className="workflow-plan__detail-kind">{kinds[node.kind].label}</span><Heading>{clean(node.label)}</Heading>{node.detail && <p>{clean(node.detail)}</p>}</div>
      <div className="workflow-plan__connections">{(['from', 'to'] as const).map(direction => {
        const edges = graph.edges.filter(edge => direction === 'from' ? edge.to === selected : edge.from === selected);
        if (!edges.length) return null;
        return <div key={direction}><strong>{direction === 'from' ? 'Receives from' : 'Sends to'}</strong><ul>{edges.map((edge, i) => {
          const other = graph.nodes.find(item => item.id === edge[direction])!;
          return <li key={i}><button type="button" onClick={() => select(other.id)}>{edge.label && <span>{clean(edge.label)} → </span>}{clean(other.label)}<ArrowRight size={14} aria-hidden="true" /></button></li>;
        })}</ul></div>;
      })}</div>
    </div>
    <details className="workflow-plan__text"><summary>Read all steps and connections</summary><ol>{graph.nodes.map(item => <li key={item.id}><strong>{kinds[item.kind].label}: {clean(item.label)}</strong>{item.detail && <p>{clean(item.detail)}</p>}<ul>{graph.edges.filter(edge => edge.from === item.id).map((edge, i) => <li key={i}>{edge.label ? `${clean(edge.label)} → ` : 'Then → '}{clean(graph.nodes.find(other => other.id === edge.to)!.label)}</li>)}</ul></li>)}</ol></details>
  </>;
}

/**
 * Canvas text metrics for node labels (600 14px in the app font), so the layout knows each label's
 * wrapped height before the first paint. 4% slack covers the fallback font used before Inter loads.
 */
function labelMeasure(): MeasureText | undefined {
  if (typeof document === 'undefined') return undefined;
  const context = document.createElement('canvas').getContext('2d');
  if (!context) return undefined;
  const family = getComputedStyle(document.body).fontFamily || 'Inter, sans-serif';
  context.font = `600 14px ${family}`;
  return text => context.measureText(text).width * 1.04;
}
