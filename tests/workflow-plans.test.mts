import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { workflowPlanSchema } from '../server/src/workflow-plan-schema.js';
import { workflowPlan, type WorkflowPlan } from '../server/src/workflow-plan.js';
import { layoutPlan } from '../web/src/flow/plan-layout.js';
import { qaWorkflow } from './fixtures/workflow-plan.mjs';
const schema = workflowPlanSchema(max => z.string().trim().min(1).max(max));
const graph = qaWorkflow.graph as WorkflowPlan;

test('agent maps preserve sources, labeled branches and explicit retest connections', () => {
  assert.deepEqual(schema.parse(graph), graph);
  assert.deepEqual(workflowPlan(qaWorkflow as any), graph);
  const portableSchema = z.toJSONSchema(schema, { io: 'input' });
  assert.equal(portableSchema.type, 'object');
});

test('invalid, disconnected and ambiguous maps are rejected', () => {
  const bad = (edit: (copy: WorkflowPlan) => void) => { const copy = structuredClone(graph); edit(copy); assert.equal(schema.safeParse(copy).success, false); };
  bad(g => g.nodes.push({ ...g.nodes[0] }));
  bad(g => { g.edges[0].to = 'missing'; });
  bad(g => { g.edges[0].to = g.edges[0].from; });
  bad(g => { delete g.edges[3].label; });
  bad(g => g.edges.push({ ...g.edges[0] }));
  bad(g => g.nodes.push({ id: 'orphan', kind: 'action', label: 'Disconnected work' }));
  bad(g => { g.nodes = g.nodes.filter(n => n.kind !== 'output'); g.edges = g.edges.filter(e => e.to !== 'report'); });
  bad(g => { g.edges = g.edges.filter(e => e.from !== 'source'); });
});

test('older briefs render only the known ordered steps without fabricated sources or loops', () => {
  const { graph: _graph, ...legacy } = qaWorkflow;
  const plan = workflowPlan(legacy);
  assert.equal(plan.nodes.length, legacy.steps.length + 2);
  assert.equal(plan.edges.length, plan.nodes.length - 1);
  assert.deepEqual(plan.nodes.map(n => n.label), [legacy.trigger, ...legacy.steps, legacy.output]);
  assert.ok(plan.nodes.every(n => n.kind !== 'source' && n.kind !== 'decision'));
});

test('layout preserves every edge and keeps nodes within desktop and mobile canvases', () => {
  for (const width of [240, 320, 700, 1040]) {
    const layout = layoutPlan(graph, width);
    assert.equal(layout.edges.length, graph.edges.length);
    assert.equal(layout.edges.filter(e => e.returning).length, 1);
    for (const node of layout.nodes) {
      assert.ok(node.x >= 0 && node.y >= 0 && node.x + node.width <= layout.width && node.y + node.height <= layout.height);
      for (const other of layout.nodes.filter(n => n.id !== node.id)) assert.ok(node.x + node.width <= other.x || other.x + other.width <= node.x || node.y + node.height <= other.y || other.y + other.height <= node.y);
    }
    assert.ok(layout.edges.every(e => !/NaN|undefined/.test(e.path)));
    if (width < 700) assert.equal(layout.width, width);
  }
});
