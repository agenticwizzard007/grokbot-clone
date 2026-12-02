import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { chromium } from 'playwright';
import { dashboardLaunchServer } from './fixtures/dashboard-launch.mjs';

let server: any, browser: any;
before(async () => { server = await dashboardLaunchServer(); browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] }); });
after(async () => { await browser?.close(); await server?.close(); });

function seed(userId: string, png: Buffer) {
  const db = new Database(server.dbPath), now = Date.now(), botId = `${userId.slice(0, 8)}-designer`;
  db.prepare('INSERT INTO bots(id,user_id,name,label,description,mode,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)').run(botId, userId, 'Content Studio', 'Content strategy', 'Create LinkedIn campaign banners and review content strategy.', 'teammate', now, now);
  for (let index = 0; index < 33; index++) {
    const id = `${botId}-asset-${index}`, filename = index === 32 ? 'Autumn strategy banner.png' : `Spring strategy banner ${index + 1}.png`;
    const dir = path.join(path.dirname(server.dbPath), 'files', botId, 'Deliverables', id); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, filename), png);
    db.prepare('INSERT INTO output_artifacts(id,user_id,bot_id,filename,mime_type,size,sha256,source_key,created_at) VALUES(?,?,?,?,?,?,?,?,?)').run(id, userId, botId, filename, 'image/png', png.length, createHash('sha256').update(png).digest('hex'), id, now - index);
  }
  db.close(); return botId;
}

test('real guide model flow asks follow-up questions, creates a gallery dashboard, and preserves edits and dragging', async () => {
  const account = await server.context(browser, 1280, 'light', 960), page = await account.context.newPage(), errors: string[] = [];
  page.setDefaultTimeout(15000);
  page.on('pageerror', (error: Error) => errors.push(error.message));
  try {
    await page.goto(server.base);
    const image = await page.evaluate(() => {
      const canvas = document.createElement('canvas'); canvas.width = 960; canvas.height = 320;
      const ctx = canvas.getContext('2d')!; ctx.fillStyle = '#15283c'; ctx.fillRect(0, 0, 960, 320);
      ctx.fillStyle = '#90d3c3'; ctx.fillRect(650, 0, 310, 320); ctx.fillStyle = '#ffffff'; ctx.font = 'bold 46px sans-serif'; ctx.fillText('Ideas worth sharing.', 44, 125);
      ctx.font = '24px sans-serif'; ctx.fillText('SPRING STRATEGY · CONTENT STUDIO', 44, 185);
      return canvas.toDataURL('image/png').split(',')[1];
    });
    const botId = seed(account.user.id, Buffer.from(image, 'base64'));
    const goal = 'Show banners for my LinkedIn strategy and help me coordinate content work.';
    server.scripts.set(goal, `mock: read_agent_context {} | clarify_dashboard ${JSON.stringify({ message: 'Which strategy should the banner gallery follow?', questions: [{ id: 'strategy', prompt: 'Which strategy should we track?', options: ['Spring strategy', 'Autumn strategy'] }], limitations: [] })}`);
    const answer = 'Which strategy should we track?\nSpring strategy';
    const proposal = { name: 'Content strategy workspace', description: 'Spring content and campaign artwork.', widgets: [
      { type: 'gallery', title: 'Campaign banners', span: 12, rows: 4, options: { query: 'Spring strategy', botIds: [botId], columns: 3, fit: 'contain' }, refreshSec: 60 },
      { type: 'note', title: 'Strategy focus', span: 6, rows: 2, options: { text: 'Review each draft and its matching banner before publication.' } },
      { type: 'taskBoard', title: 'Content work', span: 6, rows: 3, source: { id: 'tasks.list', params: { botIds: [botId], limit: 25 } }, options: {} },
    ], widgetReasons: [{ index: 0, reason: 'Review all saved artwork matching the strategy you selected.' }] };
    server.scripts.set(answer, `mock: submit_dashboard ${JSON.stringify({ message: 'I prepared a gallery for the Spring strategy and a view of your content work.', questions: [], limitations: [], proposal })}`);
    await page.goto(`${server.base}/#dashboards`); await page.reload();
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await page.getByRole('radio', { name: 'Content Studio', exact: true }).check();
    await page.getByLabel('Dashboard goal').fill(goal);
    await page.getByRole('button', { name: 'Plan with agent', exact: true }).click();
    await page.getByRole('button', { name: 'Spring strategy', exact: true }).click();
    assert.equal((await account.request('GET', '/ui/config')).body.doc.dashboards.length, 0);
    await page.getByRole('button', { name: 'Send answers', exact: true }).click();
    await page.getByRole('button', { name: 'Review dashboard', exact: true }).waitFor();
    fs.mkdirSync('.context/dashboard-refinement', { recursive: true });
    await page.screenshot({ path: '.context/dashboard-refinement/agent-conversation.png' });
    await page.getByRole('button', { name: 'Review dashboard', exact: true }).click();
    await page.getByRole('button', { name: 'Configure Campaign banners', exact: true }).click();
    await page.getByLabel('Width (columns)', { exact: true }).fill('8');
    await page.getByLabel('Height (rows)', { exact: true }).fill('4');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByRole('button', { name: 'Create dashboard', exact: true }).click();
    await page.getByRole('button', { name: 'Switch dashboard: Content strategy workspace', exact: true }).waitFor();
    const gallery = page.getByRole('region', { name: 'Campaign banners', exact: true });
    await gallery.locator('img').first().waitFor();
    await page.waitForFunction(() => [...document.querySelectorAll('.dashboard-widget--gallery img')].some((img: any) => img.complete && img.naturalWidth > 0), undefined, { timeout: 15000 });
    let pages = 0;
    while (await gallery.getByRole('button', { name: /Load more|Show more/i }).isVisible()) {
      assert.ok(pages++ < 10); await gallery.getByRole('button', { name: /Load more|Show more/i }).click();
      await gallery.locator('[aria-busy="true"]').waitFor({ state: 'hidden' });
    }
    assert.equal(await gallery.locator('img').count(), 32, 'Every matching banner is reachable beyond the first page');
    assert.equal(await gallery.getByText('Autumn strategy banner.png').count(), 0);
    const noteHeight = (await page.getByRole('region', { name: 'Strategy focus', exact: true }).boundingBox())!.height;
    assert.ok(noteHeight >= 192, 'Saved rows set the visible card height, not just its grid slot');
    await page.getByRole('button', { name: 'Edit layout', exact: true }).click();
    let saved = (await account.request('GET', '/ui/config')).body.doc.dashboards[0];
    const galleryId = saved.widgets[0].id, noteId = saved.widgets[1].id;
    await page.getByRole('button', { name: 'Drag to reorder: Campaign banners', exact: true }).dragTo(page.locator(`[data-widget-id="${noteId}"]`));
    await page.waitForFunction(async (id: string) => (await import('/src/customization/store.ts')).useCustomization.getState().saved.dashboards[0].widgets[1].id === id, galleryId);
    await page.getByRole('button', { name: 'Settings: Strategy focus', exact: true }).click();
    await page.getByLabel('Note', { exact: true }).fill('Ship approved Spring content every Tuesday.');
    await page.getByLabel('Width (columns)', { exact: true }).fill('4');
    await page.getByLabel('Height (rows)', { exact: true }).fill('3');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByRole('button', { name: 'Confirm layout', exact: true }).click();
    await page.reload();
    await page.getByText('Ship approved Spring content every Tuesday.').waitFor();
    saved = (await account.request('GET', '/ui/config')).body.doc.dashboards[0];
    assert.equal(saved.widgets[0].id, noteId); assert.equal(saved.widgets[0].span, 4); assert.equal(saved.widgets[1].span, 8);
    assert.equal(saved.widgets[0].rows, 3);
    assert.ok((await page.getByRole('region', { name: 'Strategy focus', exact: true }).boundingBox())!.height >= noteHeight + 100, 'The card grows when its height changes and preserves that size after reload');
    await page.screenshot({ path: '.context/dashboard-refinement/created-dashboard.png' });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: 'Edit layout', exact: true }).click();
    const handle = page.getByRole('button', { name: 'Drag to reorder: Strategy focus', exact: true });
    await handle.scrollIntoViewIfNeeded();
    const box = await handle.boundingBox(); assert.ok(box);
    const target = page.locator(`[data-dashboard-slot="${galleryId}"]`);
    const targetBox = await target.boundingBox(); assert.ok(targetBox);
    // Real touch input exercises pointer capture without HTML drag transfers.
    const touch = await account.context.newCDPSession(page);
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + 10, y: box.y + 10 }] });
    await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: targetBox.x + 20, y: targetBox.y + 30 }] });
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForFunction(async (id: string) => (await import('/src/customization/store.ts')).useCustomization.getState().saved.dashboards[0].widgets[0].id === id, galleryId);
    await touch.detach();
    // Keyboard alternative is also always available on touch layouts.
    await handle.focus(); await page.keyboard.press('ArrowUp');
    await page.screenshot({ path: '.context/dashboard-refinement/mobile-editor.png' });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
    assert.deepEqual(errors, []);
  } catch (error) {
    fs.mkdirSync('.context/dashboard-refinement', { recursive: true });
    await page.screenshot({ path: '.context/dashboard-refinement/failure.png' });
    throw error;
  } finally { await account.context.close(); }
});

test('connected app editor discovers fields, saves provider totals, and switches to table and chart with persisted mappings', async () => {
  const account = await server.context(browser, 1280, 'light', 960), page = await account.context.newPage();
  page.setDefaultTimeout(15000);
  const connection = { id: 'account-crm', toolkit: 'hubspot', revision: 1, label: 'Sales workspace' };
  const options = { connectionId: connection.id, connectionRevision: 1, toolSlug: 'HUBSPOT_GET_DEALS', arguments: {} };
  const mapping = { scalars: [{ path: ['totalValue'], kind: 'number', example: 125000 }], collections: [{ path: ['deals'], returnedRows: 2, fields: [{ path: ['name'], kind: 'string', example: 'Acme' }, { path: ['amount'], kind: 'number', example: 80000 }] }] };
  const result = (settings: any, preview = false) => ({ fetchedAt: Date.now(), partial: true, pagination: 'detected', returnedRows: 2, sampledRows: 2, numericRows: 2,
    mappingRequired: settings.display === 'stat' ? settings.aggregation === 'value' && !settings.valuePath : !settings.rowsPath || settings.display === 'table' && !settings.columns?.length || settings.display === 'chart' && (!settings.labelPath || !settings.valuePath),
    ...(settings.display === 'stat' ? { value: settings.aggregation === 'value' ? 125000 : 2, valueBasis: settings.aggregation === 'value' ? 'provider_scalar' : 'returned_count' } : {}),
    rows: settings.display === 'stat' ? [] : [['Acme', 80000], ['Globex', 45000]], ...(preview ? { mapping } : {}) });
  try {
    await page.route('**/api/ui/integrations/**', async (route: any) => {
      const url = new URL(route.request().url()); let body: any;
      if (url.pathname.endsWith('/connections')) body = { connections: [connection] };
      else if (url.pathname.endsWith('/tools')) body = { connection, tools: [{ slug: options.toolSlug, description: 'Read deal totals and the current page of deals.', readOnly: true, advanced: false, parameters: { type: 'object', properties: { stage: { type: 'string', enum: ['open', 'won'] } } } }] };
      else if (url.pathname.endsWith('/preview')) body = result(route.request().postDataJSON(), true);
      else {
        const request = route.request().postDataJSON(), current = (await account.request('GET', '/ui/config')).body;
        assert.equal(request.revision, current.revision);
        const widget = current.doc.dashboards.find((d: any) => d.id === request.dashboardId)?.widgets.find((w: any) => w.id === request.widgetId);
        assert.ok(widget); body = result(widget.options);
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    });
    await page.goto(`${server.base}/#dashboards`);
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await page.getByRole('button', { name: 'Start blank', exact: true }).click();
    await page.getByLabel('Name', { exact: true }).fill('Sales insights');
    await page.getByRole('button', { name: 'Create dashboard', exact: true }).click();
    await page.getByRole('button', { name: 'Add widget', exact: true }).click();
    await page.getByRole('button', { name: /^Connected app Live metrics/ }).click();
    await page.getByRole('textbox', { name: 'Title', exact: true }).fill('Open CRM pipeline');
    await page.getByRole('combobox', { name: 'Connected account', exact: true }).selectOption(connection.id);
    await page.getByRole('combobox', { name: 'Read tool', exact: true }).selectOption(options.toolSlug);
    await page.getByRole('combobox', { name: 'Stage', exact: true }).selectOption('0');
    await page.getByRole('combobox', { name: 'Aggregation', exact: true }).selectOption('value');
    await page.getByRole('button', { name: 'Test and preview', exact: true }).click();
    await page.getByRole('combobox', { name: 'Provider value field', exact: true }).selectOption(JSON.stringify(['totalValue']));
    await page.getByRole('button', { name: 'Test and preview', exact: true }).click();
    await page.getByLabel('Last read preview', { exact: true }).getByText('125,000', { exact: true }).waitFor();
    await page.getByRole('dialog').getByRole('button', { name: 'Add widget', exact: true }).click();
    const widget = page.getByRole('region', { name: 'Open CRM pipeline', exact: true });
    await widget.getByText('125,000', { exact: true }).waitFor();
    await widget.getByText(/More pages are available/).waitFor();
    await page.getByRole('button', { name: 'Settings: Open CRM pipeline', exact: true }).click();
    await page.getByRole('combobox', { name: 'Display', exact: true }).selectOption('table');
    await page.getByRole('button', { name: 'Test and preview', exact: true }).click();
    await page.getByRole('combobox', { name: 'Rows collection', exact: true }).selectOption(JSON.stringify(['deals']));
    await page.getByRole('group', { name: 'Table columns', exact: true }).getByRole('checkbox', { name: 'Name', exact: true }).check();
    await page.getByRole('group', { name: 'Table columns', exact: true }).getByRole('checkbox', { name: 'Amount', exact: true }).check();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await widget.getByRole('cell', { name: 'Acme', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Settings: Open CRM pipeline', exact: true }).click();
    await page.getByRole('combobox', { name: 'Display', exact: true }).selectOption('chart');
    await page.getByRole('button', { name: 'Test and preview', exact: true }).click();
    await page.getByRole('combobox', { name: 'Chart labels', exact: true }).selectOption(JSON.stringify(['name']));
    await page.getByRole('combobox', { name: 'Numeric field', exact: true }).selectOption(JSON.stringify(['amount']));
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByRole('button', { name: 'Confirm layout', exact: true }).click();
    await page.reload();
    await widget.getByRole('list', { name: 'Returned values by label', exact: true }).waitFor();
    const saved = (await account.request('GET', '/ui/config')).body.doc.dashboards[0].widgets[0];
    assert.equal(saved.options.display, 'chart'); assert.deepEqual(saved.options.labelPath, ['name']); assert.deepEqual(saved.options.valuePath, ['amount']); assert.deepEqual(saved.options.arguments, { stage: 'open' });
    fs.mkdirSync('.context/dashboard-refinement', { recursive: true });
    await page.screenshot({ path: '.context/dashboard-refinement/connected-data.png' });
  } catch (error) {
    fs.mkdirSync('.context/dashboard-refinement', { recursive: true });
    await page.screenshot({ path: '.context/dashboard-refinement/integration-failure.png' }); throw error;
  } finally { await account.context.close(); }
});

test('stopping and retrying a slow guide preserves the edited draft and does not duplicate the user message', async () => {
  const account = await server.context(browser, 1280, 'light', 960), page = await account.context.newPage();
  page.setDefaultTimeout(15000);
  const requests: any[] = [];
  page.on('request', (request: any) => { if (request.url().endsWith('/dashboard-guide/turn')) requests.push(request.postDataJSON()); });
  try {
    const db = new Database(server.dbPath), now = Date.now(), botId = `${account.user.id.slice(0, 8)}-planner`;
    db.prepare('INSERT INTO bots(id,user_id,name,label,description,mode,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)').run(botId, account.user.id, 'Campaign Planner', 'Planning', 'Coordinate content work.', 'teammate', now, now); db.close();
    const goal = 'Keep campaign priorities visible.\nSpring launch — April', message = 'Review the edited campaign priority.';
    const proposal = { name: 'Campaign priorities', widgets: [{ type: 'note', title: 'Priority', span: 12, rows: 2, options: { text: 'Review this week’s content.' } }] };
    const script = (draft: any) => `mock: submit_dashboard ${JSON.stringify({ message: 'Your campaign priority dashboard is ready.', questions: [], limitations: [], proposal: draft })}`;
    server.scripts.set(goal, script(proposal));
    await page.goto(`${server.base}/#dashboards`);
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await page.getByRole('radio', { name: 'Campaign Planner', exact: true }).check();
    await page.getByLabel('Dashboard goal').fill(goal);
    await page.getByRole('button', { name: 'Plan with agent', exact: true }).click();
    await page.getByRole('button', { name: 'Review dashboard', exact: true }).click();
    await page.getByRole('button', { name: 'Configure Priority', exact: true }).click();
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Configure Priority', exact: true }).click();
    await page.getByLabel('Note', { exact: true }).fill('Approve the launch banners on Monday.');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByRole('checkbox', { name: 'Show Priority', exact: true }).uncheck();
    assert.equal(await page.getByRole('button', { name: 'Discuss with agent', exact: true }).isDisabled(), true);
    await page.getByRole('checkbox', { name: 'Show Priority', exact: true }).check();
    await page.getByRole('button', { name: 'Add a widget', exact: true }).click();
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Edit team and goal', exact: true }).click();
    await page.getByRole('button', { name: 'Plan with agent', exact: true }).click();
    await page.getByRole('button', { name: 'Review dashboard', exact: true }).click();
    await page.getByRole('button', { name: 'Configure Priority', exact: true }).click();
    assert.equal(await page.getByLabel('Note', { exact: true }).inputValue(), 'Approve the launch banners on Monday.', 'Going back to team selection does not roll back widget edits');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Discuss with agent', exact: true }).click();
    proposal.widgets[0].options.text = 'Approve the launch banners on Monday.';
    server.scripts.set(message, `mock-delay:10000 ${script(proposal)}`);
    await page.getByLabel('Message dashboard agent', { exact: true }).fill(message);
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await page.locator('.guide-activity').waitFor();
    await page.getByRole('button', { name: 'Stop', exact: true }).click();
    await page.getByText('Planning stopped. Your conversation and draft are still here.', { exact: true }).waitFor();
    assert.equal((await account.request('GET', '/ui/config')).body.doc.dashboards.length, 0);
    assert.equal(requests[1].proposal.widgets[0].options.text, proposal.widgets[0].options.text);
    assert.equal(await page.getByRole('log').getByText(message, { exact: true }).count(), 1);
    server.scripts.set(message, script(proposal));
    await page.getByRole('button', { name: 'Retry last message', exact: true }).click();
    await page.getByRole('button', { name: 'Review dashboard', exact: true }).click();
    assert.deepEqual(requests[2].messages, requests[1].messages, 'Retry sends the same bounded transcript without a duplicate user message');
    assert.equal(requests[2].proposal.widgets[0].options.text, proposal.widgets[0].options.text);
    await page.getByRole('button', { name: 'Create dashboard', exact: true }).click();
    await page.getByText(proposal.widgets[0].options.text, { exact: true }).waitFor();
    assert.equal((await account.request('GET', '/ui/config')).body.doc.dashboards[0].context.goal, 'Keep campaign priorities visible. Spring launch - April');
  } finally { await account.context.close(); }
});
