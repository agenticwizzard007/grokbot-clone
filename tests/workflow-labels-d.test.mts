// FIX-D item 6: workflow map nodes grow to fit their labels instead of cutting them to "..." at 120px.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { labelLines, layoutPlan, PLAN_LABEL_MAX_LINES, PLAN_NODE_HEIGHT } from '../web/src/flow/plan-layout.js';

const glyph = (text: string) => text.length * 8;

test('labels wrap at word boundaries and long words break across lines', () => {
  assert.equal(labelLines('Short label', 200, glyph), 1);
  assert.equal(labelLines('one two three four five six', 80, glyph), 3);
  assert.equal(labelLines('Supercalifragilisticexpialidocious', 80, glyph), 4);
  assert.equal(labelLines('', 80, glyph), 1);
});

const plan = (labels: string[]) => ({
  nodes: labels.map((label, i) => ({ id: `n${i}`, kind: i === 0 ? 'trigger' as const : 'action' as const, label })),
  edges: labels.slice(1).map((_, i) => ({ from: `n${i}`, to: `n${i + 1}` })),
});

test('short labels keep the 120px node; long labels make every node taller', () => {
  const short = layoutPlan(plan(['Start', 'Do the work', 'Send it']), 900, glyph);
  assert.equal(short.nodeHeight, PLAN_NODE_HEIGHT);
  assert.ok(short.nodes.every(node => node.height === PLAN_NODE_HEIGHT));
  const long = 'Collect the approved brand colors, fonts, logos and legal copy for the region from the brand library';
  const tall = layoutPlan(plan(['A regional lead posts a brief', long, 'Send it']), 900, glyph);
  const needed = labelLines(long, tall.nodes[0].width - 34, glyph);
  assert.ok(needed > 3, 'fixture label needs more than the old 3 lines');
  assert.equal(tall.labelLines, needed);
  assert.equal(tall.nodeHeight, 56 + needed * 20);
  assert.ok(tall.nodes.every(node => node.height === tall.nodeHeight), 'one height per chart keeps rows aligned');
  // Rows and edges follow the taller nodes: no overlap, arrows still meet the node edges.
  const vertical = layoutPlan(plan(['A regional lead posts a brief', long, 'Send it']), 390, glyph);
  for (let i = 1; i < vertical.nodes.length; i++) assert.ok(vertical.nodes[i].y >= vertical.nodes[i - 1].y + vertical.nodeHeight + 40);
  assert.ok(vertical.height >= vertical.nodes.at(-1)!.y + vertical.nodeHeight);
});

test('a label longer than the cap is clamped at the cap', () => {
  const huge = Array.from({ length: 80 }, (_, i) => `word${i}`).join(' ');
  const layout = layoutPlan(plan(['Start', huge]), 900, glyph);
  assert.equal(layout.labelLines, PLAN_LABEL_MAX_LINES);
});
