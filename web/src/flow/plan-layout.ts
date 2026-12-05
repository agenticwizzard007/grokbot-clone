import type { WorkflowPlan } from '@shared/workflow-plan';

export const PLAN_NODE_HEIGHT = 120;
const GAP = 92;
/** Node chrome around the label: 14px padding top and bottom, the 16px kind line, an 8px gap and the border. */
const NODE_CHROME = 14 + 16 + 8 + 14 + 4;
const LABEL_LINE = 20;
/** Labels wrap up to this many lines; anything longer is clamped and keeps its full text in a tooltip. */
export const PLAN_LABEL_MAX_LINES = 8;
/** Horizontal padding and border inside a node, so the label wraps inside nodeWidth - this. */
const NODE_INSET = 16 * 2 + 2;

/** Width in px of a run of label text. Browsers pass canvas text metrics; tests use an average glyph width. */
export type MeasureText = (text: string) => number;
const averageGlyph: MeasureText = text => text.length * 8.2;

/** Lines a label takes when wrapped at word boundaries (long words break anywhere, like overflow-wrap: anywhere). */
export function labelLines(label: string, width: number, measure: MeasureText = averageGlyph): number {
  const words = label.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return 1;
  let lines = 1, line = '';
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (measure(next) <= width) { line = next; continue; }
    if (line) { lines++; line = ''; }
    // A word wider than the line breaks across as many lines as it needs.
    let rest = word;
    while (measure(rest) > width && rest.length > 1) {
      let cut = rest.length - 1;
      while (cut > 1 && measure(rest.slice(0, cut)) > width) cut--;
      rest = rest.slice(cut); lines++;
    }
    line = rest;
  }
  return lines;
}

/** Layer the saved edges, preserving explicit cycle edges for separate return paths. */
export function layoutPlan(graph: WorkflowPlan, viewportWidth: number, measure?: MeasureText) {
  const ranks = new Map(graph.nodes.map(node => [node.id, 0]));
  const visited = new Set<string>(), visiting = new Set<string>(), returns = new Set<number>();
  const visit = (id: string) => {
    visiting.add(id);
    graph.edges.forEach((edge, index) => {
      if (edge.from !== id) return;
      if (visiting.has(edge.to)) returns.add(index);
      else if (!visited.has(edge.to)) visit(edge.to);
    });
    visiting.delete(id); visited.add(id);
  };
  graph.nodes.forEach(node => { if (!visited.has(node.id)) visit(node.id); });
  // Without DFS back edges, relaxation terminates at the longest DAG path.
  for (let pass = 0; pass < graph.nodes.length; pass++) graph.edges.forEach((edge, index) => {
    if (!returns.has(index)) ranks.set(edge.to, Math.max(ranks.get(edge.to) ?? 0, (ranks.get(edge.from) ?? 0) + 1));
  });
  const levels: WorkflowPlan['nodes'][] = [];
  graph.nodes.forEach(node => { (levels[ranks.get(node.id)!] ??= []).push(node); });
  const vertical = viewportWidth < 700;
  const columnGap = 48;
  const nodeWidth = vertical ? Math.max(132, Math.min(240, viewportWidth - 76)) : Math.max(176, Math.min(208, (viewportWidth - 40 - (levels.length - 1) * columnGap) / levels.length));
  const width = vertical ? Math.max(viewportWidth, nodeWidth + 76) : Math.max(viewportWidth, levels.length * (nodeWidth + columnGap) - columnGap + 40);
  // Every node in a chart shares one height, tall enough for the longest label (up to the line cap),
  // so labels show in full instead of being cut to "..." at a fixed 120px.
  const lines = Math.min(PLAN_LABEL_MAX_LINES, Math.max(1, ...graph.nodes.map(node => labelLines(node.label, nodeWidth - NODE_INSET, measure))));
  const nodeHeight = Math.max(PLAN_NODE_HEIGHT, NODE_CHROME + lines * LABEL_LINE);
  const slots = Math.max(...levels.map(level => level.length));
  const height = vertical ? graph.nodes.length * (nodeHeight + GAP) - GAP + 88 : slots * (nodeHeight + GAP) - GAP + 88;
  let ordinal = 0;
  const nodes = levels.flatMap((level, rank) => level.map((node, slot) => {
    const order = ordinal++;
    return { ...node, rank, x: vertical ? (width - nodeWidth) / 2 : 20 + rank * (nodeWidth + columnGap),
      y: vertical ? 44 + order * (nodeHeight + GAP) : (height - (level.length * (nodeHeight + GAP) - GAP)) / 2 + slot * (nodeHeight + GAP),
      width: nodeWidth, height: nodeHeight, order };
  }));
  const byId = new Map(nodes.map(node => [node.id, node]));
  const edges = graph.edges.flatMap((edge, index) => {
    const from = byId.get(edge.from), to = byId.get(edge.to);
    if (!from || !to) return [];
    const direct = vertical ? to.order === from.order + 1 : to.rank === from.rank + 1;
    const lane = 14 + (index % 3) * 8;
    let path: string, labelX: number, labelY: number;
    if (vertical) {
      const x = from.x + nodeWidth / 2, y = from.y + from.height, endY = to.y;
      if (direct) { path = `M ${x} ${y} V ${endY - 3}`; labelX = x; labelY = (y + endY) / 2; }
      else {
        const startY = from.y + from.height / 2, targetY = to.y + to.height / 2;
        path = returns.has(index)
          ? `M ${from.x + nodeWidth} ${startY} H ${width - lane} V ${targetY} H ${to.x + nodeWidth + 3}`
          : `M ${from.x} ${startY} H ${lane} V ${targetY} H ${to.x - 3}`;
        labelX = x; labelY = from.y + from.height + GAP / 2;
      }
    } else {
      const x = from.x + nodeWidth, y = from.y + from.height / 2, endX = to.x, endY = to.y + to.height / 2;
      if (direct) {
        const mid = (x + endX) / 2;
        path = `M ${x} ${y} H ${mid} V ${endY} H ${endX - 3}`;
        labelX = to.x + nodeWidth / 2; labelY = to.y - 24;
      } else {
        const startX = Math.min(width - 8, from.x + nodeWidth + 16), targetX = Math.max(8, to.x - 16);
        const bottom = height - lane;
        path = `M ${from.x + nodeWidth} ${y} H ${startX} V ${bottom} H ${targetX} V ${endY} H ${to.x - 3}`;
        labelX = (startX + targetX) / 2; labelY = bottom;
      }
    }
    return [{ ...edge, path, labelX, labelY, returning: returns.has(index) }];
  });
  return { nodes, edges, width, height, vertical, nodeHeight, labelLines: lines };
}
