import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import fs from 'node:fs';
import Database from 'better-sqlite3';
import { chromium } from 'playwright';
import { dashboardLaunchServer } from './fixtures/dashboard-launch.mjs';

let server: any, browser: any;
before(async () => { server = await dashboardLaunchServer(); browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] }); });
after(async () => { await browser?.close(); await server?.close(); });

function seed(userId: string) {
  const db = new Database(server.dbPath), now = Date.now();
  const prefix = userId.slice(0, 8), lead = `${prefix}-content`, partner = `${prefix}-design`, outsider = `${prefix}-finance`;
  const add = (id: string, name: string, purpose: string, responsibilities: string[], output: string, notes: string[] = []) => {
    db.prepare('INSERT INTO bots(id,user_id,name,label,description,mode,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)').run(id, userId, name, name, purpose, 'teammate', now, now);
    const brief = { purpose, responsibilities, out_of_scope: [], success_criteria: ['Deliver reviewed content with matching visuals'], context_summary: purpose, shared_resources: [], handoff_notes: notes,
      communication_style: 'Clear and concise', working_principles: [], action_boundaries: 'Ask before publishing.', open_questions: [], workflows: [{ name: 'Weekly delivery', trigger: 'Every week', steps: ['Prepare work', 'Review work'], output }] };
    db.prepare("INSERT INTO bot_setups(bot_id,brief,source,computer_status,onboarding_status,revision,confirmed_at,updated_at) VALUES(?,?,?,'ready','active',1,?,?)").run(id, JSON.stringify(brief), '{}', now, now);
    db.prepare('INSERT INTO tasks(id,bot_id,title,state,created_at,updated_at) VALUES(?,?,?,?,?,?)').run(`${id}-task`, id, `${name} work item`, 'working', now, now);
  };
  add(lead, 'LinkedIn Manager', 'Turn research into LinkedIn content and coordinate design review.', ['Write LinkedIn drafts', 'Coordinate banner reviews with Design Studio'], 'Reviewed LinkedIn content', ['Send approved draft briefs to Design Studio.']);
  add(partner, 'Design Studio', 'Produce banner artwork for approved content.', ['Design banners', 'Return finished assets to LinkedIn Manager'], 'Banner assets', ['Return finished assets to LinkedIn Manager.']);
  add(outsider, 'Finance Agent', 'Reconcile invoices and expense reports.', ['Audit invoices'], 'Finance report');
  for (const [id, title] of [[lead, 'Content ready for review'], [partner, 'Banner brief ready'], [outsider, 'Private finance output']]) {
    db.prepare("INSERT INTO run_outputs(id,user_id,bot_id,source,status,title,summary,manifest,provenance,content_hash,created_at,finalized_at) VALUES(?,?,?,'message','final',?,'','[]','{}','hash',?,?)").run(`${id}-output`, userId, id, title, now, now);
  }
  db.prepare("INSERT INTO handoffs(id,user_id,from_bot_id,to_bot_id,source_output_id,initiated_by,instruction,status,idempotency_key,fingerprint,created_at,updated_at) VALUES(?,?,?,?,?,'user','Create visuals','completed',?,'hash',?,?)").run(`${lead}-handoff`, userId, lead, partner, `${lead}-output`, `${lead}-handoff`, now, now);
  db.close(); return { lead, partner, outsider };
}

test('builder API reads owned agent roles, rejects foreign teams, and only recommends supported widgets without creating work', async () => {
  const a = await server.context(browser), b = await server.context(browser);
  try {
    const team = seed(a.user.id), foreign = seed(b.user.id);
    const context = await a.request('GET', '/ui/dashboard-builder');
    assert.equal(context.status, 200);
    assert.ok(context.body.agents.some((agent: any) => agent.id === team.lead && agent.responsibilities.includes('Write LinkedIn drafts')));
    assert.ok(!context.body.agents.some((agent: any) => agent.id === foreign.lead));
    const before = (await a.request('GET', '/ui/config')).body;
    const result = await a.request('POST', '/ui/dashboard-builder/recommend', { leadBotId: team.lead, botIds: [team.lead, team.partner], goal: 'Coordinate reviews and deliver finished content' });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.ok(result.body.suggestions.some((item: any) => item.widget.source?.id === 'handoffs.list'));
    for (const item of result.body.suggestions) if (item.widget.source) assert.deepEqual(new Set(item.widget.source.params.botIds), new Set([team.lead, team.partner]));
    assert.deepEqual((await a.request('GET', '/ui/config')).body.doc, before.doc);
    assert.equal((await a.request('POST', '/ui/dashboard-builder/recommend', { leadBotId: team.lead, botIds: [team.lead, foreign.partner] })).status, 422);
    assert.equal((await a.request('POST', '/ui/dashboard-builder/recommend', { leadBotId: team.lead, botIds: [team.lead, team.lead] })).status, 422);
  } finally { await a.context.close(); await b.context.close(); }
});

test('agent and team creation reviews real roles, saves only chosen widgets, reloads scoped data, and fits desktop and phone', async () => {
  const account = await server.context(browser, 1280, 'light', 1000), team = seed(account.user.id);
  const page = await account.context.newPage(), errors: string[] = [], sent: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  page.on('request', (request: any) => { if (request.method() === 'POST' && /\/(messages|setup\/skip)$/.test(new URL(request.url()).pathname)) sent.push(request.url()); });
  try {
    await page.goto(`${server.base}/#dashboards`);
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Create dashboard', exact: true });
    await page.getByRole('radio', { name: 'LinkedIn Manager', exact: true }).check();
    await page.getByRole('complementary', { name: 'Agent understanding' }).getByText('Write LinkedIn drafts', { exact: true }).waitFor();
    await page.getByRole('checkbox', { name: 'Include Design Studio', exact: true }).check();
    await page.getByLabel('Dashboard goal', { exact: true }).fill('Coordinate draft reviews and deliver approved content with banners.');
    fs.mkdirSync('.context/dashboard-builder', { recursive: true });
    await page.screenshot({ path: '.context/dashboard-builder/team-desktop.png' });
    await page.getByRole('button', { name: 'Suggest dashboard', exact: true }).click();
    await page.getByText('Choose what to showcase', { exact: true }).waitFor();
    assert.deepEqual((await account.request('GET', '/ui/config')).body.doc.dashboards, []);
    await page.getByLabel('Name', { exact: true }).fill('Content team');
    const checkboxes = dialog.locator('.builder-suggestions input:checked');
    const count = await checkboxes.count(); assert.ok(count >= 2);
    await checkboxes.last().uncheck();
    await page.getByRole('button', { name: 'Add a widget', exact: true }).click();
    await page.getByRole('button', { name: 'List Your latest items', exact: true }).click();
    await page.getByRole('button', { name: 'Add a widget', exact: true }).click();
    await page.getByRole('button', { name: 'Meter Progress toward a limit', exact: true }).click();
    assert.equal(await page.getByRole('button', { name: 'Discuss with agent', exact: true }).isDisabled(), true);
    await page.getByText(/Account-wide sources are edited manually/).waitFor();
    await page.getByRole('checkbox', { name: 'Show Usage limits', exact: true }).uncheck();
    assert.equal(await page.getByRole('button', { name: 'Discuss with agent', exact: true }).isDisabled(), false);
    await dialog.evaluate((node: HTMLElement) => { node.scrollTop = 0; });
    await page.screenshot({ path: '.context/dashboard-builder/review-desktop.png' });
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await dialog.evaluate((node: HTMLElement) => node.scrollWidth > node.clientWidth + 1), false, 'Phone dialog has no horizontal overflow');
    await dialog.evaluate((node: HTMLElement) => { node.scrollTop = 0; });
    await page.screenshot({ path: '.context/dashboard-builder/review-phone.png' });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.screenshot({ path: '.context/dashboard-builder/review-phone-dark.png' });
    await page.getByRole('button', { name: 'Create dashboard', exact: true }).click();
    await page.getByRole('button', { name: 'Switch dashboard: Content team', exact: true }).waitFor();
    const saved = (await account.request('GET', '/ui/config')).body.doc.dashboards[0];
    assert.equal(saved.widgets.length, count);
    assert.equal(saved.context.leadBotId, team.lead);
    assert.deepEqual(new Set(saved.context.botIds), new Set([team.lead, team.partner]));
    assert.match(saved.context.goal, /draft reviews/);
    assert.ok(saved.widgets.every((widget: any) => !widget.source || !widget.source.params.botIds.includes(team.outsider)));
    assert.deepEqual(new Set(saved.widgets.find((widget: any) => widget.title === 'All tasks').source.params.botIds), new Set([team.lead, team.partner]), 'Widgets added during review inherit the selected team');
    await page.reload();
    await page.getByLabel('Dashboard team', { exact: true }).getByText('Design Studio', { exact: true }).waitFor();
    const taskList = page.getByRole('region', { name: 'All tasks', exact: true });
    await taskList.scrollIntoViewIfNeeded();
    await taskList.getByText('LinkedIn Manager work item', { exact: true }).waitFor();
    assert.equal(await taskList.getByText('Finance Agent work item', { exact: true }).count(), 0);
    // Editing a suggested widget must preserve its team when switching supported data sources.
    const scopedList = saved.widgets.find((widget: any) => widget.type === 'list');
    assert.ok(scopedList);
    await page.getByRole('button', { name: 'Edit layout', exact: true }).click();
    await page.getByRole('button', { name: `Settings: ${scopedList.title}`, exact: true }).click();
    await page.getByRole('combobox', { name: 'Data', exact: true }).selectOption('connectors.status');
    await page.getByRole('combobox', { name: 'Data', exact: true }).selectOption('tasks.list');
    const agents = page.getByRole('group', { name: 'Agents in this widget', exact: true });
    assert.ok(await agents.getByRole('checkbox', { name: 'Design Studio', exact: true }).isChecked());
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    const edited = (await account.request('GET', '/ui/config')).body.doc.dashboards[0].widgets.find((widget: any) => widget.id === scopedList.id);
    assert.deepEqual(new Set(edited.source.params.botIds), new Set([team.lead, team.partner]));
    assert.equal(edited.source.params.botId, undefined);
    // A draft opened before another editor changes the filter cannot restore the old team.
    await page.getByRole('button', { name: `Settings: ${edited.title}`, exact: true }).click();
    const current = (await account.request('GET', '/ui/config')).body;
    const widgetIndex = current.doc.dashboards[0].widgets.findIndex((widget: any) => widget.id === edited.id);
    const external = await account.request('PATCH', '/ui/config', [{ op: 'replace', path: `/dashboards/0/widgets/${widgetIndex}/source/params/botIds`, value: [team.lead] }], current.revision);
    assert.equal(external.status, 200);
    await page.waitForFunction(async (id: string) => (await import('/src/customization/store.ts')).useCustomization.getState().saved.dashboards[0].widgets.find((widget: any) => widget.id === id)?.source?.params.botIds.length === 1, edited.id);
    await page.getByRole('textbox', { name: 'Title', exact: true }).fill('Stale title change');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByRole('alert').filter({ hasText: 'This widget changed while settings were open.' }).waitFor();
    assert.deepEqual((await account.request('GET', '/ui/config')).body.doc.dashboards[0].widgets[widgetIndex].source.params.botIds, [team.lead]);
    await page.getByRole('dialog').getByRole('button', { name: 'Back', exact: true }).click();
    // Deleting a collaborator cleans scopes atomically, so unrelated edits remain available.
    assert.equal((await account.request('DELETE', `/bots/${team.partner}`)).status, 200);
    const afterDelete = (await account.request('GET', '/ui/config')).body;
    assert.deepEqual(afterDelete.doc.dashboards[0].context.botIds, [team.lead]);
    assert.ok(afterDelete.doc.dashboards[0].widgets.every((widget: any) => !widget.source?.params.botIds?.includes(team.partner)));
    assert.equal((await account.request('PATCH', '/ui/config', [{ op: 'replace', path: '/theme/mode', value: 'dark' }], afterDelete.revision)).status, 200);

    assert.deepEqual(sent, [], 'Creation must not send chat messages or interrupt setup');
    assert.deepEqual(errors, []);
  } finally { await account.context.close(); }
});

test('recommendation failures preserve the selected team and goal, and retry creates one dashboard', async () => {
  const account = await server.context(browser, 390), team = seed(account.user.id), page = await account.context.newPage();
  try {
    await page.goto(`${server.base}/#dashboards`); await page.getByRole('button', { name: 'Create', exact: true }).click();
    await page.getByRole('radio', { name: 'LinkedIn Manager', exact: true }).check();
    await page.getByRole('checkbox', { name: 'Include Design Studio', exact: true }).check();
    await page.getByLabel('Dashboard goal').fill('Keep reviews moving');
    await page.route('**/api/ui/dashboard-builder/recommend', (route: any) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ message: 'Please retry suggestions.' }) }), { times: 1 });
    await page.getByRole('button', { name: 'Suggest dashboard', exact: true }).click();
    await page.getByRole('alert').getByText('Please retry suggestions.').waitFor();
    assert.ok(await page.getByRole('checkbox', { name: 'Include Design Studio' }).isChecked());
    assert.equal(await page.getByLabel('Dashboard goal').inputValue(), 'Keep reviews moving');
    await page.getByRole('button', { name: 'Suggest dashboard', exact: true }).click();
    await page.getByText('Choose what to showcase', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Edit team and goal', exact: true }).click();
    assert.ok(await page.getByRole('radio', { name: 'LinkedIn Manager' }).isChecked());
    await page.getByRole('checkbox', { name: 'Include Design Studio' }).uncheck();
    await page.getByRole('button', { name: 'Suggest dashboard', exact: true }).click();
    await page.getByRole('button', { name: 'Create dashboard', exact: true }).click();
    await page.getByRole('button', { name: /^Switch dashboard:/ }).waitFor();
    const dashboards = (await account.request('GET', '/ui/config')).body.doc.dashboards;
    assert.equal(dashboards.length, 1); assert.deepEqual(dashboards[0].context.botIds, [team.lead]);
  } finally { await account.context.close(); }
});

test('blank creation remains available when agent context cannot load', async () => {
  const account = await server.context(browser), page = await account.context.newPage();
  try {
    await page.route('**/api/ui/dashboard-builder', (route: any) => route.fulfill({ status: 503, contentType: 'application/json', body: '{"message":"Could not load agents."}' }));
    await page.goto(`${server.base}/#dashboards`); await page.getByRole('button', { name: 'Create', exact: true }).click();
    await page.getByRole('button', { name: 'Retry loading agents' }).waitFor();
    await page.getByRole('button', { name: 'Start blank' }).click();
    await page.getByLabel('Name', { exact: true }).fill('My own layout');
    await page.getByRole('button', { name: 'Create dashboard', exact: true }).click();
    await page.getByRole('button', { name: 'Add widget', exact: true }).waitFor();
    assert.equal((await account.request('GET', '/ui/config')).body.doc.dashboards[0].name, 'My own layout');
  } finally { await account.context.close(); }
});

test('creation opens its own dashboard when a newer revision arrives before the save response', async () => {
  const account = await server.context(browser), page = await account.context.newPage();
  let injected = false;
  try {
    await page.goto(`${server.base}/#dashboards`);
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await page.getByRole('button', { name: 'Start blank', exact: true }).click();
    await page.getByLabel('Name', { exact: true }).fill('My requested dashboard');
    await page.route('**/api/ui/config', async (route: any) => {
      if (route.request().method() !== 'PATCH' || injected) return route.continue();
      injected = true;
      const response = await route.fetch(), result = await response.json();
      const newer = await account.request('PATCH', '/ui/config', [{ op: 'add', path: '/dashboards/0', value: { id: '$new99', name: 'Other tab dashboard', icon: 'layout-dashboard', widgets: [] } }], result.revision);
      assert.equal(newer.status, 200);
      await page.waitForFunction(async (revision: number) => (await import('/src/customization/store.ts')).useCustomization.getState().revision >= revision, newer.body.revision);
      await route.fulfill({ response, body: JSON.stringify(result) });
    });
    await page.getByRole('button', { name: 'Create dashboard', exact: true }).click();
    await page.getByRole('button', { name: 'Switch dashboard: My requested dashboard', exact: true }).waitFor();
    assert.equal(injected, true);
    const saved = (await account.request('GET', '/ui/config')).body.doc.dashboards;
    assert.deepEqual(saved.map((dashboard: any) => dashboard.name), ['Other tab dashboard', 'My requested dashboard']);
  } finally { await account.context.close(); }
});
