import type { WorkflowPlan } from '@shared/workflow-plan';

export const PLAN_NODE_HEIGHT = 120;
const GAP = 92;

/** Layer the saved edges, preserving explicit cycle edges for separate return paths. */
export function layoutPlan(graph: WorkflowPlan, viewportWidth: number) {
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
  const nodeWidth = vertical ? Math.max(132, Math.min(240, viewportWidth - 76)) : Math.max(152, Math.min(208, (viewportWidth - 40 - (levels.length - 1) * columnGap) / levels.length));
  const width = vertical ? Math.max(viewportWidth, nodeWidth + 76) : Math.max(viewportWidth, levels.length * (nodeWidth + columnGap) - columnGap + 40);
  const slots = Math.max(...levels.map(level => level.length));
  const height = vertical ? graph.nodes.length * (PLAN_NODE_HEIGHT + GAP) - GAP + 88 : slots * (PLAN_NODE_HEIGHT + GAP) - GAP + 88;
  let ordinal = 0;
  const nodes = levels.flatMap((level, rank) => level.map((node, slot) => {
    const order = ordinal++;
    return { ...node, rank, x: vertical ? (width - nodeWidth) / 2 : 20 + rank * (nodeWidth + columnGap),
      y: vertical ? 44 + order * (PLAN_NODE_HEIGHT + GAP) : (height - (level.length * (PLAN_NODE_HEIGHT + GAP) - GAP)) / 2 + slot * (PLAN_NODE_HEIGHT + GAP),
      width: nodeWidth, height: PLAN_NODE_HEIGHT, order };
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
  return { nodes, edges, width, height, vertical };
}
