/** The agent's explanation of a workflow, not an execution graph or permission grant. */
export interface WorkflowPlan {
  nodes: { id: string; kind: 'trigger' | 'source' | 'action' | 'decision' | 'output'; label: string; detail?: string }[];
  edges: { from: string; to: string; label?: string }[];
}

export interface SetupWorkflow {
  name: string;
  trigger: string;
  steps: string[];
  output: string;
  graph?: WorkflowPlan;
}

/** Legacy briefs remain readable. Only connect the ordered steps that were actually saved. */
export function workflowPlan(workflow: SetupWorkflow): WorkflowPlan {
  if (workflow.graph) return workflow.graph;
  const nodes: WorkflowPlan['nodes'] = [
    { id: 'start', kind: 'trigger', label: workflow.trigger },
    ...workflow.steps.map((label, i) => ({ id: `step-${i}`, kind: 'action' as const, label })),
    { id: 'output', kind: 'output', label: workflow.output },
  ];
  return { nodes, edges: nodes.slice(1).map((node, i) => ({ from: nodes[i].id, to: node.id })) };
}
