import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, test } from 'node:test';
import { chromium, type Browser } from 'playwright';
import type { DashboardGuideTurnInput } from '../../server/src/ui-config/dashboard-guide.js';
import { dashboardLaunchServer } from './fixtures/dashboard-launch.mjs';

let server: Awaited<ReturnType<typeof dashboardLaunchServer>>;
let browser: Browser;
before(async () => {
  server = await dashboardLaunchServer();
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome', args: ['--no-sandbox'] });
});
after(async () => { await browser?.close(); await server?.close(); });

const connections = [
  { id: 'conn-sales', toolkit: 'hubspot', revision: 1, label: 'Sales workspace' },
  { id: 'conn-review', toolkit: 'slack', revision: 1, label: 'Review workspace' },
];

test('team sources reach the first guide request and changes, stop, and retry preserve the next instruction', { timeout: 60_000 }, async () => {
  const account = await server.context(browser);
  const page = await account.context.newPage();
  page.setDefaultTimeout(10_000);
  const evidence = '.context/dashboard-creation';
  fs.mkdirSync(evidence, { recursive: true });
  await page.route('**/api/ui/integrations/connections', route => route.fulfill({ json: { connections } }));
  await page.addInitScript(() => {
    const pending = window as unknown as {
      guideRequests: DashboardGuideTurnInput[];
      guideAborts: number[];
      finishGuideTurn?: () => void;
    };
    pending.guideRequests = [];
    pending.guideAborts = [];
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (request, options) => {
      const path = new URL(request instanceof Request ? request.url : String(request), location.href).pathname;
      if (path !== '/api/ui/dashboard-guide/turn') return originalFetch(request, options);
      const attempt = pending.guideRequests.push(JSON.parse(String(options?.body)));
      const clarification = {
        requestId: `guide-${attempt}`, status: 'clarification', message: 'We can narrow down your reporting window.',
        questions: [{ id: 'range', prompt: 'Which reporting window?' }], limitations: [],
      };
      const proposal = {
        requestId: `guide-${attempt}`, status: 'proposal', message: `Proposal ${attempt} is ready.`, questions: [], limitations: [],
        proposal: { name: 'Campaign dashboard', widgets: [{ type: 'note', title: 'Scope', span: 6, rows: 3, options: { text: 'Campaign review' } }] },
      };
      if (attempt === 1 || attempt === 4) return Response.json(clarification);
      if (attempt > 3) return Response.json(proposal);
      return new Response(new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'progress', message: 'Checking selected sources.' })}\n\n`));
          options?.signal?.addEventListener('abort', () => {
            pending.guideAborts.push(attempt);
            controller.error(options.signal?.reason);
          }, { once: true });
          pending.finishGuideTurn = () => {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'result', response: proposal })}\n\n`));
            controller.close();
          };
        },
      }), { headers: { 'Content-Type': 'text/event-stream' } });
    };
  });
  const requests = () => page.evaluate(() => (window as unknown as { guideRequests: DashboardGuideTurnInput[] }).guideRequests);

  try {
    await page.goto(`${server.base}/#dashboards`);
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Create dashboard', exact: true });
    await dialog.getByRole('textbox', { name: 'Dashboard goal', exact: true }).fill('Review campaign delivery.');
    const sales = dialog.getByRole('checkbox', { name: /HubSpot.*Sales workspace/i });
    await sales.check();
    const instruction = dialog.getByRole('textbox', { name: 'What to show from these sources', exact: true });
    await instruction.fill('Show spring campaign banners.');
    await instruction.scrollIntoViewIfNeeded();
    assert.equal(await dialog.getByRole('button', { name: 'Suggest dashboard', exact: true }).count(), 0);
    await page.screenshot({ path: `${evidence}/source-picker.png` });

    await dialog.getByRole('button', { name: 'Plan with agent', exact: true }).click();
    await dialog.getByRole('textbox', { name: 'Answer: Which reporting window?', exact: true }).waitFor();
    const [first] = await requests();
    assert.deepEqual(first.sourcePreferences, { agentData: true, connectionIds: ['conn-sales'], instructions: 'Show spring campaign banners.' });
    const sources = dialog.locator('details.dashboard-guide-sources');
    const summary = sources.locator('summary');
    assert.equal(await sources.evaluate(details => (details as HTMLDetailsElement).open), false);
    assert.match(await summary.innerText(), /Agent work.*HubSpot.*Sales workspace.*Instructions added/i);
    await dialog.getByRole('button', { name: 'Edit team and goal', exact: true }).click();
    await instruction.fill('Open pipeline from April through June.');
    await dialog.getByRole('button', { name: 'Plan with agent', exact: true }).click();
    await dialog.getByRole('textbox', { name: 'Answer: Which reporting window?', exact: true }).waitFor();
    assert.equal((await requests()).length, 1, 'source-only edits retain the conversation without starting a fresh turn');
    assert.equal(await dialog.getByRole('button', { name: 'Update sources', exact: true }).isEnabled(), true);
    await summary.click();
    await dialog.getByRole('checkbox', { name: 'Agent work', exact: true }).uncheck();
    await dialog.getByRole('checkbox', { name: /Slack.*Review workspace/i }).check();
    assert.equal(await dialog.getByRole('button', { name: 'Review dashboard', exact: true }).count(), 0);

    await dialog.getByRole('button', { name: 'Update sources', exact: true }).click();
    const planning = dialog.getByRole('status').filter({ hasText: 'Checking selected sources.' });
    await planning.waitFor();
    assert.equal(await instruction.isDisabled(), true);
    assert.equal(await sales.isDisabled(), true);
    const composer = dialog.getByRole('textbox', { name: 'Message dashboard agent', exact: true });
    await composer.fill('Add a note about our review process.');
    await composer.press('Control+Enter');
    assert.equal(await dialog.getByRole('button', { name: 'Send', exact: true }).isDisabled(), true);
    assert.equal(await dialog.locator('details.guide-activity').evaluate(details => (details as HTMLDetailsElement).open), false);
    assert.equal((await requests()).length, 2);
    await summary.click();
    await composer.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${evidence}/compact-guide-busy.png` });

    await dialog.getByRole('button', { name: 'Stop', exact: true }).click();
    await dialog.getByRole('alert').getByText(/Planning stopped/).waitFor();
    assert.equal(await composer.inputValue(), 'Add a note about our review process.');
    assert.deepEqual(await page.evaluate(() => (window as unknown as { guideAborts: number[] }).guideAborts), [2]);
    await dialog.getByRole('button', { name: 'Edit team and goal', exact: true }).click();
    await dialog.getByRole('button', { name: 'Plan with agent', exact: true }).click();
    await dialog.getByRole('alert').getByText(/Planning stopped/).waitFor();
    assert.equal(await dialog.getByRole('button', { name: 'Update sources', exact: true }).isEnabled(), true, 'stopping leaves the new sources unacknowledged');
    assert.equal(await composer.inputValue(), 'Add a note about our review process.');
    await dialog.getByRole('button', { name: 'Retry last message', exact: true }).click();
    await planning.waitFor();
    const [, updated, retry] = await requests();
    assert.deepEqual(updated.sourcePreferences, { agentData: false, connectionIds: ['conn-sales', 'conn-review'], instructions: 'Open pipeline from April through June.' });
    assert.deepEqual(updated.messages.at(-1), { role: 'user', content: 'Update the plan using the selected data sources and instructions.' });
    assert.deepEqual(retry, updated);
    await page.evaluate(() => (window as unknown as { finishGuideTurn: () => void }).finishGuideTurn());

    const review = dialog.getByRole('button', { name: 'Review dashboard', exact: true });
    await review.waitFor();
    assert.equal(await review.isEnabled(), true);
    assert.equal(await composer.inputValue(), 'Add a note about our review process.');
    await dialog.getByRole('button', { name: 'Edit team and goal', exact: true }).click();
    await dialog.getByRole('button', { name: 'Plan with agent', exact: true }).click();
    assert.equal(await dialog.getByRole('button', { name: 'Retry last message', exact: true }).count(), 0);

    await summary.click();
    await sales.uncheck();
    assert.equal(await review.isDisabled(), true);
    await dialog.getByRole('button', { name: 'Update sources', exact: true }).click();
    await dialog.getByRole('textbox', { name: 'Answer: Which reporting window?', exact: true }).waitFor();
    assert.equal(await review.isDisabled(), true, 'a clarification leaves the earlier proposal paired with the old sources');
    assert.equal(await composer.inputValue(), 'Add a note about our review process.');
    await dialog.getByRole('button', { name: 'Send', exact: true }).click();
    await dialog.getByText('Proposal 5 is ready.', { exact: true }).waitFor();
    assert.equal(await review.isEnabled(), true);
    const final = (await requests()).at(-1)!;
    assert.deepEqual(final.sourcePreferences?.connectionIds, ['conn-review']);
    assert.equal(final.messages.at(-1)?.content, 'Add a note about our review process.');
  } catch (error) {
    const visible = await page.getByRole('dialog').innerText().catch(() => 'dialog unavailable');
    const attempts = (await requests().catch(() => [])).length;
    throw new Error(`Guide sources failed after ${attempts} turns. ${visible}`, { cause: error });
  } finally { await account.context.close(); }
});

test('the source picker shows loading, safe errors, empty lists, and the 30-account limit', { timeout: 60_000 }, async () => {
  const account = await server.context(browser);
  const page = await account.context.newPage();
  page.setDefaultTimeout(10_000);
  let phase: 'error' | 'empty' | 'ready' = 'error', release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/ui/integrations/connections', async route => {
    if (phase === 'error') {
      await delayed;
      await route.fulfill({ status: 503, json: { message: 'PRIVATE_IMPLEMENTATION_DETAIL' } });
    } else {
      await route.fulfill({ json: { connections: phase === 'empty' ? [] : Array.from({ length: 31 }, (_, i) => ({
        id: `conn-${i + 1}`, toolkit: 'slack', revision: 1, label: `Workspace ${i + 1}`,
      })) } });
    }
  });
  try {
    await page.goto(`${server.base}/#dashboards`);
    const create = page.getByRole('button', { name: 'Create', exact: true });
    await create.click();
    const dialog = page.getByRole('dialog', { name: 'Create dashboard', exact: true });
    const loading = dialog.getByRole('status').filter({ hasText: 'Loading connected accounts' });
    await loading.waitFor();
    release();
    await dialog.getByRole('alert').filter({ hasText: 'Could not load connected accounts. Try again.' }).waitFor();
    assert.doesNotMatch(await dialog.innerText(), /PRIVATE_IMPLEMENTATION_DETAIL/);
    phase = 'empty';
    await dialog.getByRole('button', { name: 'Retry connections', exact: true }).click();
    await dialog.getByText('No connected accounts. Connect an app in Settings to use it here.', { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });

    phase = 'ready';
    await create.click();
    const accountBox = (index: number) => dialog.getByRole('checkbox', { name: new RegExp(`^Slack\\s*Workspace ${index}$`) });
    for (let i = 1; i <= 30; i++) await accountBox(i).check();
    await dialog.getByText('You can choose up to 30 connected accounts.', { exact: true }).waitFor();
    assert.equal(await accountBox(31).isDisabled(), true);
    assert.equal(await accountBox(1).isEnabled(), true);
    await accountBox(1).uncheck();
    await accountBox(31).check();
    assert.equal(await accountBox(31).isChecked(), true);
    assert.equal(await dialog.getByRole('textbox', { name: 'What to show from these sources', exact: true }).getAttribute('maxlength'), '1000');
  } catch (error) {
    const visible = await page.getByRole('dialog').innerText().catch(() => 'dialog unavailable');
    throw new Error(`Source picker failed during ${phase}. ${visible}`, { cause: error });
  } finally { release(); await account.context.close(); }
});
