import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import AxeBuilder from '@axe-core/playwright';
import Database from 'better-sqlite3';
import { chromium, type Browser, type Locator, type Page } from 'playwright';
import type { DashboardGuideProposal, DashboardGuideTurnInput } from '../../server/src/ui-config/dashboard-guide.js';
import { dashboardLaunchServer } from './fixtures/dashboard-launch.mjs';

let server: Awaited<ReturnType<typeof dashboardLaunchServer>>;
let browser: Browser;
const evidence = '.context/dashboard-creation';
const agent = 'Layout Planner';
const tasks = 'Campaign tasks';
const note = 'Publishing checkpoints for next week';
const artwork = 'Ready banner images';
const excluded = 'Optional reminder';

before(async () => {
  server = await dashboardLaunchServer();
  browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  fs.mkdirSync(evidence, { recursive: true });
});
after(async () => {
  await browser?.close();
  await server?.close();
});

function seedAgent(userId: string) {
  const botId = `${userId.slice(0, 8)}-layout-planner`;
  const db = new Database(server.dbPath);
  try {
    const now = Date.now();
    db.prepare(`INSERT INTO bots(id,user_id,name,label,description,mode,created_at,updated_at)
      VALUES(?,?,?,?,?,'teammate',?,?)`).run(botId, userId, agent, 'Planning', 'Coordinate campaign assets and publication.', now, now);
  } finally { db.close(); }
  return botId;
}

const proposal: DashboardGuideProposal = {
  name: 'Campaign review',
  widgets: [
    { type: 'list', title: tasks, span: 12, rows: 2, source: { id: 'tasks.list', params: { state: 'working' } }, options: { limit: 5 } },
    { type: 'note', title: excluded, span: 12, rows: 2, options: { text: 'Check the launch brief.' } },
    { type: 'note', title: note, span: 12, rows: 2, options: { text: 'Approve the final copy by Thursday.' } },
    { type: 'gallery', title: artwork, span: 12, rows: 2, options: { columns: 2 } },
  ],
};

const button = (scope: Page | Locator, name: string) => scope.getByRole('button', { name, exact: true });
const card = (preview: Locator, title: string) => preview.getByRole('article', { name: title, exact: true });
const editor = (page: Page) => page.getByRole('dialog', { name: 'Create dashboard', exact: true });
const preview = (page: Page) => editor(page).getByRole('region', { name: 'Dashboard layout preview', exact: true });
const widgetSettings = (page: Page) => page.getByRole('dialog', { name: 'Widget settings', exact: true });

async function setTaskSize(page: Page, span: number, rows: number) {
  const settings = widgetSettings(page);
  await button(preview(page), `Edit ${tasks}`).click();
  await settings.getByLabel('Width (columns)', { exact: true }).fill(String(span));
  await settings.getByLabel('Height (rows)', { exact: true }).fill(String(rows));
  await button(settings, 'Save').click();
  await settings.waitFor({ state: 'detached' });
  await card(preview(page), tasks).getByText(`${span} of 12 columns · ${rows} rows high`, { exact: true }).waitFor();
}

async function expectOrder(layout: Locator, expected: string[]) {
  await layout.page().waitForFunction(({ expected }) => {
    const layout = document.querySelector('[aria-label="Dashboard layout preview"]');
    const cards = [...layout?.querySelectorAll('article[data-dashboard-slot]') ?? []];
    return JSON.stringify(cards.map(card => card.getAttribute('aria-label'))) === JSON.stringify(expected);
  }, { expected });
  assert.deepEqual(await layout.locator('article[data-dashboard-slot]').evaluateAll(cards => cards.map(card => card.getAttribute('aria-label'))), expected);
}

async function slotIds(layout: Locator) {
  return layout.locator('article[data-dashboard-slot]').evaluateAll(cards => Object.fromEntries(cards.map(card => [
    card.getAttribute('aria-label'), card.getAttribute('data-dashboard-slot'),
  ])) as Record<string, string>);
}

async function centerOf(locator: Locator) {
  const box = await locator.boundingBox();
  assert.ok(box, 'The drag surface has rendered bounds.');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function dragPoints(layout: Locator, fromTitle: string, toTitle: string) {
  const handle = button(layout, `Drag ${fromTitle}`);
  await handle.evaluate(element => element.scrollIntoView({ block: 'center' }));
  const from = await centerOf(handle);
  const to = await centerOf(card(layout, toTitle).getByText(toTitle, { exact: true }));
  const hit = ({ x, y }: { x: number; y: number }) => layout.page().evaluate(({ x, y }) =>
    document.elementFromPoint(x, y)?.closest('article')?.getAttribute('aria-label'), { x, y });
  assert.equal(await hit(from), fromTitle);
  assert.equal(await hit(to), toTitle);
  return { from, to };
}

async function openDraft(page: Page, goal: string) {
  server.scripts.set(goal, `mock: submit_dashboard ${JSON.stringify({
    message: 'I prepared a layout for ongoing campaign review.', questions: [], limitations: [], proposal,
  })}`);
  await page.goto(`${server.base}/#dashboards`);
  await button(page, 'Create').click();
  await editor(page).getByRole('radio', { name: agent, exact: true }).check();
  await editor(page).getByLabel('Dashboard goal', { exact: true }).fill(goal);
  await button(editor(page), 'Plan with agent').click();
  await button(editor(page), 'Review dashboard').click();
  await expectOrder(preview(page), [tasks, excluded, note, artwork]);
}

function observeGuideRequests(page: Page) {
  const requests: DashboardGuideTurnInput[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/ui/dashboard-guide/turn') requests.push(request.postDataJSON());
  });
  return requests;
}

async function expectNoOverflow(page: Page) {
  await preview(page).scrollIntoViewIfNeeded();
  const overflow = await page.evaluate(() => {
    const dialog = document.querySelector('dialog[aria-label="Create dashboard"]')!;
    const layout = dialog.querySelector('[aria-label="Dashboard layout preview"]')!;
    const elements = [document.documentElement, dialog, layout, ...layout.querySelectorAll('article')];
    return elements.filter(element => element.scrollWidth > element.clientWidth + 1).map(element => ({
      label: element.getAttribute('aria-label') ?? element.tagName, width: element.clientWidth, scrollWidth: element.scrollWidth,
    }));
  });
  assert.deepEqual(overflow, [], 'The builder dialog, preview, and cards fit without horizontal scrolling.');
}

async function expectAccessibleLayout(page: Page) {
  await expectNoOverflow(page);
  const grips = await preview(page).locator('button[draggable="true"] svg').evaluateAll(icons => icons.map(icon => {
    const { width, height } = icon.getBoundingClientRect();
    return { width, height };
  }));
  assert.equal(grips.length, await preview(page).getByRole('article').count());
  assert.ok(grips.every(grip => grip.width >= 14 && grip.height >= 14), `Every drag grip is legible: ${JSON.stringify(grips)}`);
  const results = await new AxeBuilder({ page }).include('.builder-draft-layout')
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  assert.deepEqual(results.violations.map(({ id, nodes }) => ({ id, targets: nodes.map(node => node.target) })), []);
}

async function captureLayout(page: Page, filename: string) {
  await preview(page).evaluate(element => element.scrollIntoView({ block: 'start' }));
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(evidence, filename) });
}

test('desktop draft supports native drag, keyboard and move buttons before saving the reviewed order', async () => {
  const account = await server.context(browser, 1280, 'light', 960);
  const page: Page = await account.context.newPage();
  const requests = observeGuideRequests(page);
  page.setDefaultTimeout(15000);
  try {
    const botId = seedAgent(account.user.id);
    await openDraft(page, 'Plan the layout for the desktop campaign review.');
    const review = editor(page), layout = preview(page);
    const initialIds = await slotIds(layout);
    assert.equal(new Set(Object.values(initialIds)).size, 4);
    assert.ok(Object.values(initialIds).every(Boolean));
    await card(layout, tasks).getByText('Tasks · Layout Planner', { exact: true }).waitFor();
    await card(layout, tasks).getByText('Working', { exact: true }).waitFor();
    await card(layout, note).getByText('Your note', { exact: true }).waitFor();
    await card(layout, artwork).getByText(/Saved images · Layout Planner/).waitFor();

    const excludedText = 'Recheck launch copy after the legal review.';
    await button(layout, `Edit ${excluded}`).click();
    const settings = widgetSettings(page);
    await settings.getByLabel('Note', { exact: true }).fill(excludedText);
    await button(settings, 'Save').click();
    await settings.waitFor({ state: 'detached' });
    const includeOptional = review.getByRole('checkbox', { name: `Show ${excluded}`, exact: true });
    await includeOptional.uncheck();
    await expectOrder(layout, [tasks, note, artwork]);
    assert.equal(await button(layout, `Earlier ${tasks}`).isDisabled(), true);
    assert.equal(await button(layout, `Later ${artwork}`).isDisabled(), true);

    const handle = button(layout, `Drag ${artwork}`);
    assert.equal(await handle.getAttribute('draggable'), 'true');
    const { from, to } = await dragPoints(layout, artwork, note);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 12 });
    await page.mouse.move(to.x + 1, to.y);
    await page.mouse.up();
    await expectOrder(layout, [tasks, artwork, note]);
    await button(layout, `Drag ${artwork}`).press('ArrowUp');
    await expectOrder(layout, [artwork, tasks, note]);
    await button(layout, `Drag ${artwork}`).press('ArrowDown');
    await expectOrder(layout, [tasks, artwork, note]);
    await button(layout, `Earlier ${note}`).click();
    await expectOrder(layout, [tasks, note, artwork]);
    await button(layout, `Later ${tasks}`).click();
    const order = [note, tasks, artwork];
    await expectOrder(layout, order);
    await layout.getByRole('status').filter({ hasText: 'Campaign tasks moved to position 2 of 3.' }).waitFor();
    assert.deepEqual(await slotIds(layout), Object.fromEntries(order.map(title => [title, initialIds[title]])));
    assert.equal(await includeOptional.isChecked(), false);

    await setTaskSize(page, 1, 4);
    await expectNoOverflow(page);
    await setTaskSize(page, 8, 4);
    await expectAccessibleLayout(page);
    await captureLayout(page, 'draft-layout-desktop.png');

    await button(review, 'Edit team and goal').click();
    await button(review, 'Continue reviewing').click();
    await expectOrder(layout, order);
    await card(layout, tasks).getByText('8 of 12 columns · 4 rows high', { exact: true }).waitFor();
    assert.equal(await includeOptional.isChecked(), false);
    await button(review, 'Discuss with agent').click();
    await button(review, 'Review dashboard').click();
    await expectOrder(layout, order);
    await includeOptional.waitFor();
    assert.equal(await includeOptional.isChecked(), false);
    assert.equal(requests.length, 1, 'Returning to review without a message keeps the original draft.');
    await includeOptional.check();
    assert.equal(await card(layout, excluded).getAttribute('data-dashboard-slot'), initialIds[excluded]);
    assert.deepEqual(await layout.locator('article[data-dashboard-slot]').evaluateAll((cards, omitted) => cards
      .map(card => card.getAttribute('aria-label')).filter(title => title !== omitted), excluded), order);
    await button(layout, `Edit ${excluded}`).click();
    assert.equal(await settings.getByLabel('Note', { exact: true }).inputValue(), excludedText);
    await button(settings, 'Cancel').click();
    await includeOptional.uncheck();
    await expectOrder(layout, order);
    assert.equal((await account.request('GET', '/ui/config')).body.doc.dashboards.length, 0);

    const message = 'Check the layout order I reviewed.';
    server.scripts.set(message, `mock: clarify_dashboard ${JSON.stringify({
      message: 'The existing order fits the campaign.', questions: [{ id: 'ownership', prompt: 'Who will approve the campaign?' }], limitations: [],
    })}`);
    await button(review, 'Discuss with agent').click();
    await review.getByLabel('Message dashboard agent', { exact: true }).fill(message);
    await button(review, 'Send').click();
    await review.getByText('Who will approve the campaign?', { exact: true }).waitFor();
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1].proposal?.widgets.map(widget => widget.title), order);
    const plannedTasks = requests[1].proposal?.widgets.find(widget => widget.title === tasks);
    assert.equal(plannedTasks?.span, 8);
    assert.equal(plannedTasks?.rows, 4);
    assert.deepEqual(plannedTasks?.source?.params.botIds, [botId]);
    await button(review, 'Review dashboard').click();
    await expectOrder(layout, order);
    assert.equal((await account.request('GET', '/ui/config')).body.doc.dashboards.length, 0);
    await button(review, 'Create dashboard').click();
    await review.waitFor({ state: 'detached' });
    const saved = (await account.request('GET', '/ui/config')).body.doc.dashboards[0];
    assert.deepEqual(saved.widgets.map((widget: { title: string }) => widget.title), order);
    assert.equal(saved.widgets[1].span, 8);
    assert.equal(saved.widgets[1].rows, 4);

    await page.reload();
    const renderedWidgets = page.locator('.dashboard-grid [data-dashboard-slot] h2');
    await renderedWidgets.last().waitFor();
    assert.deepEqual(await renderedWidgets.allTextContents(), order);
  } catch (error) {
    await page.screenshot({ path: path.join(evidence, 'draft-layout-desktop-failure.png') });
    throw error;
  } finally { await account.context.close(); }
});

test('changing only source instructions carries the edited draft into planning and keeps the revised proposal through team navigation', async () => {
  const account = await server.context(browser, 1280, 'light', 960);
  const page: Page = await account.context.newPage();
  page.setDefaultTimeout(15000);
  const requests = observeGuideRequests(page);
  const goal = 'Organize the draft before refining its data.';
  const instructions = 'Show saved artwork from the last 30 days.';
  const updateSourcesMessage = 'Update the plan using the selected data sources and instructions.';
  const followup = 'Use the last 30 days and keep the layout changes.';
  try {
    const botId = seedAgent(account.user.id);
    await openDraft(page, goal);
    const review = editor(page), layout = preview(page);
    await button(layout, `Earlier ${artwork}`).click();
    const order = [tasks, excluded, artwork, note];
    await expectOrder(layout, order);
    await setTaskSize(page, 8, 4);

    await button(review, 'Edit team and goal').click();
    assert.equal(await review.getByLabel('Dashboard goal', { exact: true }).inputValue(), goal);
    assert.equal(await review.getByRole('radio', { name: agent, exact: true }).isChecked(), true);
    await review.getByRole('textbox', { name: 'What to show from these sources', exact: true }).fill(instructions);
    assert.equal(await button(review, 'Continue reviewing').count(), 0);
    assert.equal(await button(review, 'Review existing draft').isEnabled(), true, 'Changed source instructions still allow manual draft review.');
    await button(review, 'Plan with agent').click();
    const reviewDraft = button(review, 'Review dashboard');
    await review.getByText('Review will be available when the proposal uses your current sources.', { exact: true }).waitFor();
    assert.equal(await reviewDraft.isDisabled(), true);
    assert.equal(requests.length, 1);

    const question = 'Should the 30-day window apply only to artwork?';
    server.scripts.set(updateSourcesMessage, `mock: clarify_dashboard ${JSON.stringify({
      message: 'I need to check where to apply your source instructions.', questions: [{ id: 'window', prompt: question }], limitations: [],
    })}`);
    await button(review, 'Update sources').click();
    await review.getByText(question, { exact: true }).waitFor();
    assert.equal(requests.length, 2);
    const update = requests[1];
    assert.equal(update.goal, goal);
    assert.deepEqual(update.botIds, [botId]);
    assert.deepEqual(update.sourcePreferences, { agentData: true, connectionIds: [], instructions });
    assert.ok(update.proposal, 'The source update carries the edited review draft.');
    assert.deepEqual(update.proposal.widgets.map(widget => widget.title), order);
    assert.equal(update.proposal.widgets[0].span, 8);
    assert.equal(update.proposal.widgets[0].rows, 4);
    assert.equal(await reviewDraft.isDisabled(), true, 'A clarification still leaves the earlier proposal tied to the earlier instructions.');

    const updatedName = 'Campaign review with current sources';
    const replacement = {
      ...update.proposal, name: updatedName,
      widgets: update.proposal.widgets.map(widget => widget.type === 'gallery'
        ? { ...widget, options: { ...widget.options, range: '30d' } } : widget),
    };
    server.scripts.set(followup, `mock: submit_dashboard ${JSON.stringify({
      message: 'I scoped artwork to the last 30 days.', questions: [], limitations: [], proposal: replacement,
    })}`);
    await review.getByLabel('Message dashboard agent', { exact: true }).fill(followup);
    await button(review, 'Send').click();
    await review.getByText(updatedName, { exact: true }).waitFor();
    assert.equal(await reviewDraft.isEnabled(), true);
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[2].proposal, update.proposal);

    await button(review, 'Edit team and goal').click();
    await button(review, 'Plan with agent').click();
    await review.getByText(updatedName, { exact: true }).waitFor();
    assert.equal(await reviewDraft.isEnabled(), true);
    await reviewDraft.click();
    await expectOrder(layout, order);
    await layout.getByRole('heading', { name: updatedName, exact: true }).waitFor();
    await card(layout, tasks).getByText('8 of 12 columns · 4 rows high', { exact: true }).waitFor();
    await card(layout, artwork).getByText('Last 30 days', { exact: true }).waitFor();
    assert.equal(requests.length, 3, 'Returning from team selection does not restart planning.');
    assert.equal((await account.request('GET', '/ui/config')).body.doc.dashboards.length, 0);
  } catch (error) {
    await page.screenshot({ path: path.join(evidence, 'draft-layout-source-instructions-failure.png') });
    throw error;
  } finally { await account.context.close(); }
});

test('390px draft accepts an actual touch drag and preserves the new order after saving', async () => {
  const account = await server.context(browser, 390, 'light', 844);
  const page: Page = await account.context.newPage();
  page.setDefaultTimeout(15000);
  try {
    seedAgent(account.user.id);
    await openDraft(page, 'Plan the layout for the phone campaign review.');
    const review = editor(page), layout = preview(page);
    await review.getByRole('checkbox', { name: `Show ${excluded}`, exact: true }).uncheck();
    const { from, to } = await dragPoints(layout, tasks, note);

    const cdp = await account.context.newCDPSession(page);
    try {
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] });
      for (const fraction of [1 / 3, 2 / 3, 1]) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{
        x: from.x + fraction * (to.x - from.x), y: from.y + fraction * (to.y - from.y),
      }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } finally { await cdp.detach(); }
    const order = [note, tasks, artwork];
    await expectOrder(layout, order);
    await layout.getByRole('status').filter({ hasText: 'Widget moved.' }).waitFor();
    await setTaskSize(page, 1, 2);
    await expectNoOverflow(page);
    await setTaskSize(page, 8, 2);
    await expectAccessibleLayout(page);
    await captureLayout(page, 'draft-layout-phone.png');
    await button(review, 'Create dashboard').click();
    await review.waitFor({ state: 'detached' });
    await page.reload();
    const renderedWidgets = page.locator('.dashboard-grid [data-dashboard-slot] h2');
    await renderedWidgets.last().waitFor();
    assert.deepEqual(await renderedWidgets.allTextContents(), order);
  } catch (error) {
    await page.screenshot({ path: path.join(evidence, 'draft-layout-phone-failure.png') });
    throw error;
  } finally { await account.context.close(); }
});

test('desktop drag scrolls the draft dialog to a card outside the viewport', async () => {
  const account = await server.context(browser, 1280, 'light', 960);
  const page: Page = await account.context.newPage();
  page.setDefaultTimeout(15000);
  try {
    seedAgent(account.user.id);
    await openDraft(page, 'Plan a long, scrollable campaign review.');
    const review = editor(page), layout = preview(page);
    const first = button(layout, `Drag ${tasks}`);
    const lastTitle = card(layout, artwork).getByText(artwork, { exact: true });
    await first.evaluate(element => element.scrollIntoView({ block: 'center' }));
    const from = await centerOf(first);
    const before = await review.evaluate(dialog => ({
      scrollTop: dialog.scrollTop, scrollHeight: dialog.scrollHeight, bottom: dialog.getBoundingClientRect().bottom,
    }));
    assert.ok((await centerOf(lastTitle)).y >= before.bottom, 'The landing card starts below the dialog viewport.');

    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    try {
      const edge = { x: from.x, y: before.bottom - 5 };
      await page.mouse.move(edge.x, edge.y, { steps: 16 });
      await page.mouse.move(edge.x + 1, edge.y);
      try {
        await page.waitForFunction(title => {
          const dialog = document.querySelector('[aria-label="Create dashboard"]')!;
          const target = [...dialog.querySelectorAll('article[data-dashboard-slot]')].find(card => card.getAttribute('aria-label') === title);
          if (!target) return false;
          const { x, y, width, height } = target.querySelector('strong')!.getBoundingClientRect();
          return document.elementFromPoint(x + width / 2, y + height / 2)?.closest('article') === target;
        }, artwork, { timeout: 5000 });
      } catch (error) {
        const after = await review.evaluate(dialog => ({ scrollTop: dialog.scrollTop, bottom: dialog.getBoundingClientRect().bottom }));
        throw new Error(`Native edge drag did not reveal the landing card. Dialog before ${JSON.stringify(before)}, after ${JSON.stringify(after)}, hover ${JSON.stringify(edge)}, target ${JSON.stringify(await centerOf(lastTitle))}.`, { cause: error });
      }
      assert.ok(await review.evaluate(dialog => dialog.scrollTop) > before.scrollTop);
      const to = await centerOf(lastTitle);
      await page.mouse.move(to.x, to.y, { steps: 4 });
      await page.mouse.move(to.x + 1, to.y);
    } finally { await page.mouse.up(); }
    await expectOrder(layout, [excluded, note, artwork, tasks]);
  } catch (error) {
    await page.screenshot({ path: path.join(evidence, 'draft-layout-edge-drag-failure.png') });
    throw error;
  } finally { await account.context.close(); }
});
