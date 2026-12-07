import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { preview } from '../web/node_modules/vite/dist/node/index.js';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';
import { qaWorkflow } from './fixtures/workflow-plan.mjs';
const server = await preview({ root: path.resolve('web'), preview: { host: '127.0.0.1', port: 0 } });
process.env.UI_ORIGIN = `http://127.0.0.1:${server.httpServer.address().port}`;
const { shellFixture } = await import('./paper-shell-fixture.mjs');
const origin = process.env.UI_ORIGIN;
const dir = '.context/workflow-ui'; await fs.mkdir(dir, { recursive: true });
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const makeSetup = (workflow = qaWorkflow) => ({
  botId: 'research-bot',
  manifest: { format: 'swarm.bot-setup', version: 2, bot: { name: 'QA Test Bot', label: 'Quality assurance', instructions: 'Use evidence. Do not claim untested work passed.' },
    brief: { purpose: 'Continuously improve Swarm through functional QA and validated repairs.', responsibilities: ['Test the agreed product behavior', 'Validate repairs with evidence'], success_criteria: ['An evidence-backed report with passed, failed, blocked and untested areas'], out_of_scope: ['Production releases without approval'], context_summary: 'Test ordinary product behavior in the approved test account.', shared_resources: ['Swarm test account', 'Conductor MCP'], handoff_notes: ['Return QA results to the project owner in chat'], communication_style: 'Clear and concise', working_principles: [], action_boundaries: 'Run QA in the approved test account. Ask before production releases or external messages.', workflows: [workflow], open_questions: [] }, source: { messages: [] } },
  onboarding: { status: 'review', revision: 4, confirmedAt: null, missing: [] }, computer: { status: 'ready', error: null }, files: {},
});
try {
  for (const [width, theme] of [[1440, 'light'], [1280, 'dark'], [390, 'light'], [320, 'dark']]) {
    const context = await browser.newContext();
    const f = await shellFixture({ newPage: options => context.newPage().then(async page => { await page.setViewportSize(options.viewport); await page.emulateMedia({ colorScheme: options.colorScheme, reducedMotion: 'reduce' }); return page; }) }, width, theme);
    const { page, fixture } = f;
    fixture.bots[1].name = 'QA Test Bot'; fixture.bots[1].onboarding = { status: 'review', revision: 4 };
    let setup = makeSetup(), fail = false;
    const respond = fixture.respond;
    fixture.respond = req => {
      if (req.path === '/api/bots/research-bot/setup') return fail ? { status: 503, json: { error: 'Temporary failure' } } : { json: setup };
      if (req.path === '/api/bots/coordinator/coworker-setups') return { json: { setups: [setup] } };
      return respond(req);
    };
    await page.goto(origin + '/#tasks');
    const panel = page.getByRole('region', { name: 'Agent workflow plan', exact: true });
    await panel.getByRole('heading', { name: 'Agent workflow', exact: true }).waitFor();
    assert.equal(await panel.locator('.workflow-plan__node').count(), qaWorkflow.graph.nodes.length);
    assert.equal(await panel.locator('.workflow-plan__edge').count(), qaWorkflow.graph.edges.length);
    const paths = await panel.locator('.workflow-plan__edge').evaluateAll(edges => edges.map(edge => edge.getTotalLength()));
    assert.ok(paths.every(length => length > 10));
    await panel.getByRole('button', { name: 'Decision Do all checks pass?', exact: true }).click();
    await panel.locator('.workflow-plan__detail').getByText('Compare observed behavior', { exact: false }).waitFor();
    assert.equal(await panel.locator('.workflow-plan__connections button').count(), 3);
    await panel.locator('.workflow-plan__connections').getByRole('button', { name: /Needs repair/ }).click();
    assert.equal(await panel.getByRole('button', { name: 'Agent action Repair in Conductor, then retest', exact: true }).getAttribute('aria-pressed'), 'true');
    await panel.getByRole('button', { name: 'Agent action Run the relevant QA checks', exact: true }).click();
    // Scroll back to the beginning without changing the selected action.
    await panel.locator('.workflow-plan__viewport').evaluate(el => { el.scrollLeft = 0; el.scrollTop = 0; });
    await page.locator('.tasks-view__scroll').evaluate(el => { el.scrollTop = 0; });
    await page.screenshot({ path: `${dir}/tasks-${width}-${theme}.png`, fullPage: true });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'page never overflows');
    const audit = await new AxeBuilder({ page }).include('.agent-workflow').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    assert.deepEqual(audit.violations.map(v => ({ id: v.id, targets: v.nodes.map(n => n.target) })), []);

    // Both setup tabs show the same real saved graph, including the final review.
    await page.goto(origin + '/#bot/research-bot');
    await page.getByRole('button', { name: 'Review agent: QA Test Bot', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: /Set up QA Test Bot/ });
    await dialog.getByRole('tab', { name: 'How it works', exact: true }).click();
    assert.equal(await dialog.getByRole('tabpanel').locator('.workflow-plan__edge').count(), qaWorkflow.graph.edges.length);
    await dialog.getByRole('tab', { name: 'Review & activate', exact: true }).click();
    const review = dialog.getByRole('tabpanel');
    assert.equal(await review.locator('.workflow-plan__edge').count(), qaWorkflow.graph.edges.length);
    await dialog.locator('.setup-review__body').evaluate(el => { el.scrollTop = 0; });
    await page.screenshot({ path: `${dir}/review-${width}-${theme}.png`, fullPage: true });
    assert.deepEqual(await dialog.evaluate(el => [el, ...el.querySelectorAll('.setup-review__body, footer')].filter(area => area.scrollWidth > area.clientWidth + 1).map(area => area.className)), []);
    const reviewAudit = await new AxeBuilder({ page }).include('.setup-review').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    assert.deepEqual(reviewAudit.violations.map(v => ({ id: v.id, targets: v.nodes.map(n => n.target) })), []);
    await dialog.getByRole('button', { name: 'Close review', exact: true }).click();
    assert.equal(f.writes.filter(w => w.path.endsWith('/setup/activate')).length, 0, 'looking at a graph never activates it');

    // The per-agent Tasks page exposes the same saved graph.
    await page.goto(origin + '/#bot/research-bot');
    await page.getByRole('button', { name: width <= 760 ? 'Show details' : 'Open QA Test Bot details', exact: true }).click();
    const details = page.getByRole('complementary', { name: 'Conversation details', exact: true });
    await details.getByRole('navigation', { name: 'Conversation details sections' }).getByRole('button', { name: 'Tasks', exact: true }).click();
    const ownPlan = details.getByRole('region', { name: 'Agent workflow plan', exact: true });
    await ownPlan.locator('.workflow-plan__node').first().waitFor();
    assert.equal(await ownPlan.locator('.workflow-plan__edge').count(), qaWorkflow.graph.edges.length);
    await ownPlan.getByRole('button', { name: 'Hide map', exact: true }).click();
    assert.equal(await ownPlan.locator('.workflow-plan__viewport').isVisible(), false);
    await ownPlan.getByRole('button', { name: 'Show map', exact: true }).click();
    await ownPlan.locator('.workflow-plan__viewport').waitFor();

    // Same API and component handle empty/legacy/multiple workflows and retry.
    const { graph, ...legacy } = qaWorkflow;
    setup = makeSetup(legacy);
    await page.goto(origin + '/#tasks');
    await panel.getByText('Connected from the saved steps.', { exact: false }).waitFor();
    assert.equal(await panel.locator('.workflow-plan__node.is-source').count(), 0);
    setup = makeSetup(); setup.manifest.brief.workflows.push({ ...legacy, name: 'A second workflow' });
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('swarm:event', { detail: { type: 'setup', botId: 'research-bot' } })));
    await panel.getByLabel('Workflow', { exact: true }).selectOption('1');
    await panel.getByText('Connected from the saved steps.', { exact: false }).waitFor();
    fail = true;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await panel.getByRole('button', { name: 'Retry workflow', exact: true }).waitFor();
    assert.equal(await panel.locator('.workflow-plan__node').count(), 0, 'failed refresh never presents a stale graph as current');
    fail = false; setup.manifest.brief.workflows = [];
    await panel.getByRole('button', { name: 'Retry workflow', exact: true }).click();
    await panel.getByText('The agent hasn’t mapped this workflow yet.', { exact: true }).waitFor({ state: 'hidden' });
    await page.getByRole('heading', { name: 'No tasks yet', exact: true }).waitFor();
    await panel.getByLabel('Workflow for', { exact: true }).waitFor();
    // web-2: the empty Tasks board leads; mapping remains available in Bot details.
    await page.goto(origin + '/#bot/research-bot/details/tasks');
    await ownPlan.getByText('The agent hasn’t mapped this workflow yet.', { exact: true }).waitFor();
    await ownPlan.getByRole('button', { name: 'Map workflow with QA Test Bot', exact: true }).click();
    assert.match(page.url(), /qa-test-bot|research-bot/);
    assert.deepEqual(f.errors, []);
    await context.close();
    console.log(`${width}px ${theme}: tasks, review, connections, empty/legacy/retry, accessibility passed`);
  }
} finally { await browser.close(); await server.close(); }
