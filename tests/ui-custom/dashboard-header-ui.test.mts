import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { chromium } from 'playwright';
import { dashboardLaunchServer } from './fixtures/dashboard-launch.mjs';

test('top agent refines the existing dashboard and the pen opens a confirmable, persistent layout', async () => {
  const server = await dashboardLaunchServer(), browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  const account = await server.context(browser, 1280, 'light', 960), page = await account.context.newPage();
  page.setDefaultTimeout(15000);
  const errors: string[] = []; page.on('pageerror', (error: Error) => errors.push(error.message));
  const output = '.context/dashboard-header'; fs.mkdirSync(output, { recursive: true });
  try {
    const botId = `${account.user.id.slice(0, 8)}-lead`, leadName = 'LinkedIn Content and Creative Studio', goal = 'Help me improve the campaign dashboard.';
    const db = new Database(server.dbPath), now = Date.now();
    db.prepare('INSERT INTO bots(id,user_id,name,label,description,mode,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)').run(botId, account.user.id, leadName, 'Content strategy', 'Coordinate campaign artwork and editorial reviews.', 'teammate', now, now); db.close();
    const config = (await account.request('GET', '/ui/config')).body;
    const created = await account.request('PATCH', '/ui/config', [{ op: 'add', path: '/dashboards/-', value: {
      id: '$new1', name: 'Campaign workspace', icon: 'layout-dashboard', context: { leadBotId: botId, botIds: [botId], goal }, widgets: [
        { id: '$new2', type: 'note', title: 'Campaign priorities', span: 6, rows: 2, refreshSec: 0, options: { text: 'Review campaign artwork before publication.' } },
        { id: '$new3', type: 'note', title: 'Upcoming reviews', span: 6, rows: 2, refreshSec: 0, options: { text: 'Monday: editorial review. Thursday: final approval.' } },
      ],
    } }], config.revision);
    assert.equal(created.status, 200);
    const dashboardId = created.body.doc.dashboards[0].id;
    const read = async () => (await account.request('GET', '/ui/config')).body;
    const currentDashboard = async () => (await read()).doc.dashboards.find((item: any) => item.id === dashboardId);
    await page.goto(`${server.base}/#dash/${dashboardId}`);
    const ask = page.getByRole('button', { name: `Ask agent ${leadName} about this dashboard`, exact: true });
    await ask.waitFor();
    const edit = page.getByRole('button', { name: 'Edit layout', exact: true });
    assert.equal(await edit.locator('.lucide-pencil').count(), 1);
    assert.ok((await ask.boundingBox())!.y < (await page.getByRole('region', { name: 'Campaign priorities', exact: true }).boundingBox())!.y);
    await page.screenshot({ path: `${output}/agent-and-edit.png` });
    await edit.click();
    const confirm = page.getByRole('button', { name: 'Confirm layout', exact: true });
    await confirm.waitFor();
    const before = await currentDashboard();
    await page.getByRole('button', { name: 'Drag to reorder: Campaign priorities', exact: true }).dragTo(page.locator(`[data-widget-id="${before.widgets[1].id}"]`));
    await page.waitForFunction(async ({ dashboardId, widgetId }: any) => (await import('/src/customization/store.ts')).useCustomization.getState().saved.dashboards.find(d => d.id === dashboardId)?.widgets[1].id === widgetId, { dashboardId, widgetId: before.widgets[0].id });
    await page.getByText('Changes saved automatically. Confirm when ready.', { exact: true }).waitFor();
    await page.screenshot({ path: `${output}/edit-layout.png` });
    await confirm.click();
    await page.getByText('Layout confirmed. Your changes are saved.', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Drag to reorder: Campaign priorities', exact: true }).count(), 0);
    await page.reload();
    const reordered = await currentDashboard();
    assert.equal(reordered.widgets[1].id, before.widgets[0].id);

    const proposal = { name: reordered.name, widgets: [
      ...reordered.widgets.map(({ id, ...widget }: any) => widget),
      { type: 'note', title: 'Approval checklist', span: 12, rows: 2, refreshSec: 0, options: { text: 'Check the banner, caption, and destination link.' } },
    ] };
    const script = `mock: submit_dashboard ${JSON.stringify({ message: 'I added a review checklist while keeping your existing widgets.', questions: [], limitations: [], proposal })}`;
    server.scripts.set(goal, script);
    await ask.click();
    await page.getByRole('dialog', { name: 'Customize dashboard', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Review dashboard', exact: true }).click();
    assert.equal((await currentDashboard()).widgets.length, 2, 'Planning does not save a new dashboard or alter this one');
    // Another dashboard can be inserted before this one while the assistant is open.
    const latest = await read();
    const unrelated = await account.request('PATCH', '/ui/config', [{ op: 'add', path: '/dashboards/0', value: { id: '$new100', name: 'Other workspace', icon: 'layout-dashboard', widgets: [] } }], latest.revision);
    assert.equal(unrelated.status, 200);
    await page.waitForFunction(async (id: string) => (await import('/src/customization/store.ts')).useCustomization.getState().saved.dashboards[1]?.id === id, dashboardId);
    await page.getByRole('button', { name: 'Apply changes', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await page.getByRole('region', { name: 'Approval checklist', exact: true }).waitFor();
    const updated = await currentDashboard();
    assert.equal((await read()).doc.dashboards.length, 2);
    assert.deepEqual(updated.widgets.slice(0, 2).map((widget: any) => widget.id), reordered.widgets.map((widget: any) => widget.id));
    await confirm.click();

    // The reviewed proposal must not overwrite another editor's widget change.
    server.scripts.set(goal, `mock: submit_dashboard ${JSON.stringify({ message: 'The revised layout is ready.', questions: [], limitations: [], proposal })}`);
    await ask.click();
    await page.getByRole('button', { name: 'Review dashboard', exact: true }).click();
    const baseline = await read();
    const concurrent = await account.request('PATCH', '/ui/config', [{ op: 'replace', path: '/dashboards/1/widgets/0/options/text', value: 'A newer edit from another session.' }], baseline.revision);
    assert.equal(concurrent.status, 200);
    await page.waitForFunction(async () => (await import('/src/customization/store.ts')).useCustomization.getState().saved.dashboards[1]?.widgets[0].options.text === 'A newer edit from another session.');
    await page.getByRole('button', { name: 'Apply changes', exact: true }).click();
    await page.getByRole('alert').getByText(/changed while you were planning/).waitFor();
    assert.equal((await read()).revision, concurrent.body.revision);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    for (const width of [320, 390, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      await edit.click();
      await confirm.waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false, `No overflow at ${width}px`);
      assert.ok(await ask.isVisible());
      if (width === 390) await page.screenshot({ path: `${output}/mobile-layout.png` });
      await confirm.click();
    }
    await page.reload();
    await page.getByRole('region', { name: 'Approval checklist', exact: true }).waitFor();
    assert.deepEqual(errors, []);
  } catch (error) {
    await page.screenshot({ path: `${output}/failure.png` }); throw error;
  } finally { await account.context.close(); await browser.close(); await server.close(); }
});
