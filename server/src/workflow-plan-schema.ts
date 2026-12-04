import { z } from 'zod';

/** Graph ids are local references, never app/account identifiers. */
const id = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/);
export function workflowPlanSchema(copy: (max: number) => z.ZodType<string, string>) {
  return z.object({
    nodes: z.array(z.object({
      id,
      kind: z.enum(['trigger', 'source', 'action', 'decision', 'output']),
      label: copy(100),
      detail: copy(2000).optional().describe('What happens here, including the named app, file, person or destination. State unknown access honestly.'),
    }).strict()).min(3).max(32),
    edges: z.array(z.object({ from: id, to: id, label: copy(80).optional() }).strict()).min(2).max(64),
  }).strict().superRefine((graph, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
    const ids = new Set(graph.nodes.map(node => node.id));
    if (ids.size !== graph.nodes.length) fail('Workflow node ids must be unique.');
    for (const kind of ['trigger', 'action', 'output']) {
      if (!graph.nodes.some(node => node.kind === kind)) fail(`Include a ${kind} node.`);
    }
    const seen = new Set<string>();
    for (const edge of graph.edges) {
      if (!ids.has(edge.from) || !ids.has(edge.to)) fail('Every connector must reference an existing node.');
      if (edge.from === edge.to) fail('Connect a repeat to an earlier step, not to itself.');
      const key = JSON.stringify([edge.from, edge.to, edge.label ?? '']);
      if (seen.has(key)) fail('Do not repeat an identical connector.');
      seen.add(key);
    }
    for (const node of graph.nodes) {
      const outgoing = graph.edges.filter(edge => edge.from === node.id);
      if (node.kind !== 'output' && !outgoing.length) fail(`Connect ${node.id} to its next step or output.`);
      if (node.kind === 'decision' && (outgoing.length < 2 || outgoing.some(edge => !edge.label))) fail('Decisions need at least two labeled branches.');
    }
    // Sources may enter midway through the process. Every node must be on a path
    // from a start/source to an output; explicit retry/recurrence edges are allowed.
    const walk = (seeds: string[], reverse = false) => {
      const reached = new Set(seeds), queue = [...seeds];
      for (let i = 0; i < queue.length; i++) for (const edge of graph.edges) {
        const from = reverse ? edge.to : edge.from, to = reverse ? edge.from : edge.to;
        if (from === queue[i] && !reached.has(to)) { reached.add(to); queue.push(to); }
      }
      return reached;
    };
    const fromStart = walk(graph.nodes.filter(node => node.kind === 'trigger' || node.kind === 'source').map(node => node.id));
    const toOutput = walk(graph.nodes.filter(node => node.kind === 'output').map(node => node.id), true);
    if (graph.nodes.some(node => !fromStart.has(node.id) || !toOutput.has(node.id))) fail('Every node must connect a trigger or information source to an output.');
  });
}
