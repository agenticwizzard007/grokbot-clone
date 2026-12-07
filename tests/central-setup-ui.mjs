import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import AxeBuilder from '@axe-core/playwright';
import { chromium } from 'playwright';
const root = process.cwd(), temp = fs.mkdtempSync(path.join(os.tmpdir(), 'central-setup-browser-'));
const evidence = path.join(root, '.context/central-setup-browser'); fs.mkdirSync(evidence, { recursive: true });
const children = [], logs = []; let browser;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function port() { const s = net.createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise(r => s.close(r)); return p; }
const apiPort = await port(), uiPort = await port(), base = `http://127.0.0.1:${uiPort}`, apiBase = `http://127.0.0.1:${apiPort}`;
const fixtureFile = path.join(temp, 'fixture.json');
const env = { ...process.env, SETUP_FIXTURE_FILE: fixtureFile, DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'), SWARM_ROLE: 'standalone', NODE_ENV: 'test', SWARM_NO_SCHEDULER: '1', SESSION_SECRET: 'central-browser-test', COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '', INKBOX_TUNNEL: '0', DEV_LOGIN: '1', PORT: String(apiPort), APP_URL: base, SERVER_URL: base, DIRECT_API_KEY: '', OPENROUTER_API_KEY: '', WHATSAPP_DISABLED: '1' };
function start(args, cwd = root, extra = {}) { const p = spawn(process.execPath, args, { cwd, env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] }); children.push(p); for (const stream of [p.stdout, p.stderr]) stream.on('data', d => logs.push(String(d))); return p; }
async function until(fn, name) { for (let i = 0; i < 200; i++) { if (await fn()) return; await sleep(100); } throw new Error('Timed out: ' + name); }
async function seed() {
  // Finish messaging schema initialization before the short-lived fixture closes SQLite.
  const child = start(['--import', 'tsx', '--import', './server/src/messaging/phone-auth.ts', 'tests/fixtures/central-setup.seed.mts']);
  assert.equal(await new Promise(resolve => child.on('exit', resolve)), 0, logs.join(''));
}

async function prepareCorrectedSetup({ botId, generation, seq }) {
  // Prepare a deterministic revision through the real coordinator service using the actual chat receipt.
  const child = start(['--import', 'tsx', '--import', './server/src/messaging/phone-auth.ts', '--input-type=module', '--eval', `
    import fs from 'node:fs';
    const { db } = await import('./server/src/db.ts');
    const { getSetup, prepareCoworkerSetup } = await import('./server/src/bot-setup.ts');
    const { userId, chief, worker } = JSON.parse(fs.readFileSync(process.env.SETUP_FIXTURE_FILE, 'utf8'));
    const prior = getSetup(worker.id);
    prepareCoworkerSetup(userId, chief.id, {
      ...prior.brief,
      bot_id: worker.id,
      revision: prior.onboarding.revision,
      stage: 'review',
      instructions: 'Use four factual bullets. Ask about ambiguity and reply in the requesting chat.',
      responsibilities: ['Summarize supplied notes in four bullets'],
      success_criteria: ['Four faithful bullets'],
      workflows: [{ ...prior.brief.workflows[0], steps: ['Read the notes', 'Extract four key points'], output: 'Four sourced bullets' }],
      source_refs: [JSON.parse(process.env.SETUP_CORRECTION_REF)],
    });
    db.close();
  `], root, { SETUP_CORRECTION_REF: JSON.stringify({ botId, generation, seq }) });
  assert.equal(await new Promise(resolve => child.on('exit', resolve)), 0, logs.join(''));
}
async function api(url, method = 'GET', body, token = 'central-browser-token') { return fetch(apiBase + '/api' + url, { method, headers: { cookie: 'swarm_session=' + token, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); }

async function assertSelectedTab(dialog, tab, { focused = false } = {}) {
  const tabs = dialog.getByRole('tab');
  const selected = dialog.getByRole('tab', { name: tab, exact: true, selected: true });
  await selected.waitFor();
  assert.deepEqual(await tabs.evaluateAll(elements => elements.map(el => [el.getAttribute('aria-selected'), el.tabIndex])),
    ['Goal', 'How it works', 'Review & activate'].map(name => name === tab ? ['true', 0] : ['false', -1]));
  assert.equal(await dialog.getByRole('tab', { selected: true }).count(), 1);
  const panel = dialog.getByRole('tabpanel');
  await panel.waitFor();
  assert.equal(await panel.getAttribute('id'), await selected.getAttribute('aria-controls'));
  assert.equal(await panel.getAttribute('aria-labelledby'), await selected.getAttribute('id'));
  if (focused) assert.equal(await selected.evaluate(el => el === document.activeElement), true, `${tab} has keyboard focus`);
}

async function assertPhoneLayout(dialog, activate, width, height) {
  const box = await dialog.boundingBox();
  assert.ok(box && box.x >= -1 && box.y >= -1 && box.x + box.width <= width + 1 && box.y + box.height <= height + 1,
    `${width}px: dialog fits viewport (${JSON.stringify(box)})`);
  const overflow = await dialog.evaluate(el => {
    const areas = [el, ...el.querySelectorAll('[role="tablist"], .setup-review__body, footer')];
    return areas.filter(area => area.scrollWidth > area.clientWidth + 1).map(area => `${area.className}: ${area.scrollWidth} > ${area.clientWidth}`);
  });
  assert.deepEqual(overflow, [], `${width}px: no horizontal overflow in the review`);
  const scroll = dialog.locator('.setup-review__body');
  await dialog.getByText('Original user answers', { exact: true }).scrollIntoViewIfNeeded();
  if (height < 600) assert.ok(await scroll.evaluate(el => el.scrollHeight > el.clientHeight && el.scrollTop > 0), `${width}px: long review scrolls`);
  await activate.click({ trial: true });
  const action = await activate.boundingBox();
  assert.ok(action && action.x >= box.x - 1 && action.y >= box.y - 1 && action.x + action.width <= box.x + box.width + 1 && action.y + action.height <= box.y + box.height + 1,
    `${width}px: activation stays within the visible dialog when the review scrolls`);
  await scroll.evaluate(el => { el.scrollTop = 0; });
}

async function auditReview(page, label) {
  const result = await new AxeBuilder({ page }).include('[role="dialog"][aria-label="Set up Nia"]')
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  return result.violations.map(({ id, nodes }) => ({ label, id, nodes: nodes.map(node => node.target) }));
}

try {
  await seed(); const f = JSON.parse(fs.readFileSync(fixtureFile, 'utf8'));
  start(['--import', 'tsx', 'server/src/index.ts']);
  await until(() => fetch(apiBase + '/api/health').then(r => r.ok).catch(() => false), 'server');
  start([path.join(root, 'web/node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(uiPort)], path.join(root, 'web'), { SWARM_API: apiBase });
  await until(() => fetch(base).then(r => r.ok).catch(() => false), 'web');
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme: 'light', reducedMotion: 'reduce' });
  await context.addCookies([{ name: 'swarm_session', value: 'central-browser-token', url: base }]);
  const page = await context.newPage(), errors = []; page.on('pageerror', e => errors.push(String(e))); page.setDefaultTimeout(15000);
  const leakedIds = /\b(ca|req|apr)_[A-Za-z0-9_-]{6,}/;
  const correctionRequests = [], activationRequests = [], coworkerSetupReads = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/coworker-setups')) coworkerSetupReads.push(url.pathname);
    if (request.method() !== 'POST') return;
    if (url.pathname === `/api/bots/${f.worker.id}/messages`) correctionRequests.push(request.postDataJSON());
    if (url.pathname.endsWith('/setup/activate')) activationRequests.push({ path: url.pathname, body: request.postDataJSON() });
  });
  const workerSetup = async () => {
    const response = await api(`/bots/${f.worker.id}/setup`);
    assert.equal(response.status, 200);
    return response.json();
  };

  let incomplete = true;
  await page.route(`**/api/bots/${f.worker.id}/setup`, async route => {
    const response = await route.fetch(), data = await response.json();
    for (const setup of [data]) {
      const { brief } = setup.manifest;
      // R2F-002: older stored briefs may still hold raw IDs before server redaction.
      brief.shared_resources.push('Slack account ca_KIxihCKrE-D2xyz', 'Gmail account ca_pESfPrEqcgnN');
      brief.context_summary += ' Follow up on request req_11evEvIvCvnX via approval apr_Zk3mQ9xLp2.';
      if (incomplete) {
        // Even a revision marked ready by an older server can contain placeholder answers.
        Object.assign(brief, {
          purpose: 'Help the user with their assigned work.',
          responsibilities: ['Define the work this agent should own.'],
          success_criteria: ['Deliver the outcome agreed with the user.'],
          context_summary: 'No detailed brief has been supplied yet.',
          workflows: [],
          action_boundaries: '',
        });
        setup.onboarding.missing = ['Who should receive the summary?'];
      }
    }
    await route.fulfill({ response, json: data });
  });
  const card = page.getByRole('article', { name: 'Nia setup' });
  const openReview = card.getByRole('button', { name: /^(Review agent|Continue setup): Nia$/ });
  const dialog = page.getByRole('dialog', { name: 'Set up Nia' });
  const goalTab = dialog.getByRole('tab', { name: 'Goal', exact: true });
  const workflowTab = dialog.getByRole('tab', { name: 'How it works', exact: true });
  const reviewTab = dialog.getByRole('tab', { name: 'Review & activate', exact: true });
  const originalAnswers = dialog.getByText('Original user answers', { exact: true });
  const activate = revision => dialog.getByRole('button', { name: `Activate Nia · revision ${revision}`, exact: true });

  await page.goto(base);
  await page.locator('.composer__input:not([disabled])').waitFor();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.deepEqual(coworkerSetupReads, [], 'chat-7: Quinn never requests foreign setup cards, including delayed responses');
  assert.equal(await card.count(), 0, 'chat-7: Quinn does not pin another bot setup');
  await page.goto(`${base}/#bot/${f.worker.id}`);
  await card.getByText('0 of 3 essentials defined').waitFor();
  await openReview.click();
  await dialog.getByRole('heading', { name: 'What should your agent achieve?' }).waitFor();
  await dialog.getByText('The work this agent will own still needs to be defined.').waitFor();
  await dialog.getByText('Add a concrete deliverable so you can tell when the job is done.').waitFor();
  await workflowTab.click();
  await dialog.getByRole('tabpanel').getByText('The agent hasn’t mapped this workflow yet.', { exact: true }).waitFor();
  await dialog.getByText('Decide which actions the agent can take and which need your approval.').waitFor();
  await reviewTab.click();
  await dialog.getByRole('heading', { name: 'Let’s fill in the details' }).waitFor();
  await dialog.getByText('Who should receive the summary?', { exact: true }).waitFor();
  assert.doesNotMatch(await dialog.textContent(), /Help the user with their assigned work|Define the work this agent should own|Deliver the outcome agreed with the user|No detailed brief has been supplied yet/);
  assert.equal(await dialog.getByRole('button', { name: /^Activate Nia/ }).count(), 0);
  // The own-bot setup opens its answer editor directly.
  await dialog.getByRole('textbox', { name: 'What would you like Nia to know?' }).waitFor();
  assert.deepEqual(correctionRequests, [], 'opening the answer editor does not send a message');
  assert.deepEqual(activationRequests, [], 'incomplete setup cannot start activation');

  incomplete = false;
  await page.reload();
  await card.getByText('Ready for review').waitFor();
  await openReview.click();
  await dialog.waitFor();
  assert.equal(await dialog.evaluate(el => el.parentElement?.parentElement === document.body), true, 'review opens in a body portal');
  await assertSelectedTab(dialog, 'Goal');
  await goalTab.focus();
  await page.keyboard.press('Tab');
  assert.equal(await dialog.getByRole('tabpanel').evaluate(el => el === document.activeElement), true, 'Tab skips the inactive tabs');
  await goalTab.focus();
  for (const [key, tab] of [['ArrowRight', 'How it works'], ['End', 'Review & activate'], ['ArrowRight', 'Goal'], ['ArrowLeft', 'Review & activate'], ['Home', 'Goal']]) {
    await page.keyboard.press(key);
    await assertSelectedTab(dialog, tab, { focused: true });
  }
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await openReview.evaluate(el => el === document.activeElement), true, 'Escape restores focus to Review agent');

  await openReview.click();
  const accessibilityViolations = await auditReview(page, 'Goal, desktop light');
  await dialog.getByRole('button', { name: 'How it works', exact: true }).click();
  await dialog.getByRole('tabpanel').getByRole('button', { name: 'Agent action Read the notes', exact: true }).waitFor();
  await dialog.getByText(/Slack account; Gmail account/).waitFor();
  accessibilityViolations.push(...await auditReview(page, 'How it works, desktop light'));
  await dialog.getByRole('button', { name: 'Review agent', exact: true }).click();
  await activate(1).waitFor();
  // R2F-021 (WS3): the final review uses the shared computer label shown in Activity and Setup.
  const readiness = await dialog.locator('.coworker-setup__readiness').innerText();
  assert.match(readiness, /^Computer: (Preparation pending|Not connected|Connected|Awake|Asleep|Starting the computer|Going to sleep…|Unreachable)\. /, readiness);
  await originalAnswers.click();
  await dialog.getByText('Prepare Nia to summarize my supplied notes into three bullets. Return results here. No external actions.', { exact: true }).waitFor();
  assert.doesNotMatch(await page.locator('body').innerText(), leakedIds, 'chat and visible review redact raw account, request and approval IDs');
  assert.doesNotMatch(await dialog.textContent(), leakedIds, 'other review panels and disclosures redact raw IDs too');
  assert.match(await dialog.locator('blockquote small').first().innerText(), /^Quinn · Conversation 1, message \d+$/, 'source attribution uses the coordinator name');
  await page.screenshot({ path: path.join(evidence, 'review-desktop.png'), fullPage: true });
  accessibilityViolations.push(...await auditReview(page, 'Review and activate, desktop light'));

  const lightBackground = await dialog.evaluate(el => getComputedStyle(el).backgroundColor);
  await page.setViewportSize({ width: 390, height: 844 });
  await assertPhoneLayout(dialog, activate(1), 390, 844);
  await page.screenshot({ path: path.join(evidence, 'review-mobile.png') });
  await page.setViewportSize({ width: 320, height: 568 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.locator('html[data-theme="dark"]').waitFor({ state: 'attached' });
  assert.notEqual(await dialog.evaluate(el => getComputedStyle(el).backgroundColor), lightBackground, 'dark theme changes the dialog surface');
  await assertPhoneLayout(dialog, activate(1), 320, 568);
  await page.screenshot({ path: path.join(evidence, 'review-mobile-dark.png') });
  accessibilityViolations.push(...await auditReview(page, 'Review and activate, 320px dark'));
  fs.writeFileSync(path.join(evidence, 'axe-review.json'), JSON.stringify(accessibilityViolations, null, 2));
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.emulateMedia({ colorScheme: 'light' });

  const correction = 'Return the four bullets in this chat and ask me if the notes are ambiguous.';
  const sendError = 'The request timed out. Try sending again.';
  let firstDelivery;
  await page.route(`**/api/bots/${f.worker.id}/messages`, async route => {
    const response = await route.fetch();
    if (firstDelivery) return route.fulfill({ response });
    // Lose the first response after the real server accepts the message.
    firstDelivery = { status: response.status(), receipt: await response.json() };
    await route.fulfill({ status: 503, json: { error: sendError } });
  });
  const requestChanges = dialog.getByRole('button', { name: 'Request changes', exact: true });
  await requestChanges.click();
  const answer = dialog.getByRole('textbox', { name: 'What would you like Nia to change?' });
  const send = dialog.getByRole('button', { name: 'Send to Nia', exact: true });
  assert.equal(await send.isDisabled(), true);
  assert.equal(await activate(1).isDisabled(), true, 'editing blocks activation');
  await answer.fill(correction);
  assert.deepEqual(correctionRequests, [], 'typing does not send a correction');
  await send.click();
  await dialog.getByRole('alert').filter({ hasText: sendError }).waitFor();
  assert.equal(await answer.inputValue(), correction);
  assert.equal(firstDelivery.status, 200);
  assert.equal(correctionRequests.length, 1);
  const firstRequest = correctionRequests[0];
  assert.ok(firstRequest.text.includes('Nia') && firstRequest.text.endsWith(`\n\n${correction}`), 'the correction names the coworker and contains the complete user text');
  assert.ok(firstRequest.submissionId, 'correction includes a submission ID');
  assert.equal(firstRequest.expectedGeneration, firstDelivery.receipt.row.generation, 'the correction is scoped to the conversation that received it');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  const niaChat = page.locator('.sidebar .bot-list').getByRole('button', { name: /^Nia\b/ });
  const sidebar = page.locator('.sidebar');
  const quinnChat = sidebar.getByRole('button').and(sidebar.getByTitle('Quinn', { exact: true }));
  await quinnChat.click();
  await page.locator('.chat__pill-name').filter({ hasText: /^Quinn$/ }).waitFor();
  await card.waitFor({ state: 'detached' });
  await niaChat.click();
  await page.locator('.chat__pill-name').filter({ hasText: /^Nia$/ }).waitFor();
  await openReview.click();
  await dialog.getByRole('button', { name: 'Retry sending changes', exact: true }).click();
  assert.equal(await answer.inputValue(), correction, 'the unconfirmed correction survives leaving and returning to Nia');
  assert.deepEqual(correctionRequests, [firstRequest], 'returning to the draft does not resend it');
  const retryResponse = page.waitForResponse(response => response.url() === `${base}/api/bots/${f.worker.id}/messages` && response.request().method() === 'POST');
  await send.click();
  const retried = await retryResponse;
  assert.equal(retried.status(), 200);
  assert.deepEqual(correctionRequests, [firstRequest, firstRequest], 'retry across chat navigation reuses the exact text and submission ID');
  const receipt = await retried.json();
  assert.deepEqual(receipt, firstDelivery.receipt, 'the actual server replays the same receipt');
  await dialog.waitFor({ state: 'hidden' });
  await card.getByText('Sent to Nia. Review the updated setup before activating.').waitFor();
  const coordinatorRows = await (await api(`/bots/${f.worker.id}/rows`)).json();
  assert.equal(coordinatorRows.rows.filter(row => row.body.role === 'user' && row.body.text === firstRequest.text).length, 1, 'the selected bot stores one correction row');
  assert.deepEqual(activationRequests, [], 'reviewing and sending corrections never auto-activate');
  const beforeLabelChange = await workerSetup();
  assert.deepEqual([beforeLabelChange.onboarding.status, beforeLabelChange.onboarding.revision], ['review', 1]);
  await openReview.click();
  await reviewTab.click();
  assert.equal(await activate(1).isDisabled(), true, 'the reviewer cannot activate the revision awaiting corrections');

  const staleNotice = dialog.getByText('The configuration changed. Review the latest revision before activating.');
  const reviewLatest = dialog.getByRole('button', { name: 'Review latest revision' });
  const labelPatch = await api(`/bots/${f.worker.id}`, 'PATCH', { label: 'Notes specialist' });
  assert.ok(labelPatch.ok);
  const labelOnly = await workerSetup();
  assert.equal(labelOnly.manifest.bot.label, 'Notes specialist');
  assert.equal(labelOnly.onboarding.revision, beforeLabelChange.onboarding.revision + 1);
  assert.deepEqual(labelOnly.manifest.brief, beforeLabelChange.manifest.brief);
  assert.deepEqual(labelOnly.manifest.source.sourceRefs, beforeLabelChange.manifest.source.sourceRefs);
  await staleNotice.waitFor();
  assert.equal(await activate(1).isDisabled(), true);
  assert.equal((await api(`/bots/${f.worker.id}/setup/activate`, 'POST', { revision: 1, coordinatorId: f.chief.id })).status, 409);
  await reviewLatest.click();
  await dialog.getByRole('heading', { name: /Nia.*Notes specialist/ }).waitFor();
  await reviewTab.click();
  await dialog.getByText(`Reviewing revision ${labelOnly.onboarding.revision}`, { exact: true }).waitFor();
  await staleNotice.waitFor({ state: 'hidden' });
  await dialog.getByRole('status').filter({ hasText: 'Changes requested.' }).waitFor();
  assert.equal(await activate(labelOnly.onboarding.revision).isDisabled(), true, 'the label-only revision leaves activation blocked after reviewing it');

  await prepareCorrectedSetup(receipt.row);
  // The separate process cannot push live events into the API server's SSE hub.
  // A roster metadata update refreshes the review without advancing the setup revision.
  const rosterPatch = await api(`/bots/${f.worker.id}`, 'PATCH', { pinned: true });
  assert.ok(rosterPatch.ok);
  await staleNotice.waitFor();
  assert.equal(await activate(labelOnly.onboarding.revision).isDisabled(), true);
  await reviewLatest.click();
  const latest = await workerSetup();
  assert.equal(latest.onboarding.revision, labelOnly.onboarding.revision + 1);
  const acknowledged = latest.manifest.source.sourceRefs.find(ref => ref.botId === receipt.row.botId && ref.generation === receipt.row.generation && ref.seq === receipt.row.seq);
  assert.equal(acknowledged?.text, firstRequest.text, 'the new revision cites the exact persisted correction');
  await dialog.getByText('Summarize supplied notes in four bullets', { exact: true }).waitFor();
  await reviewTab.click();
  await dialog.getByRole('tabpanel').getByText('Four faithful bullets', { exact: true }).waitFor();
  await originalAnswers.click();
  await dialog.locator('blockquote').getByText(correction, { exact: false }).waitFor();
  assert.equal((await api(`/bots/${f.chief.id}/coworker-setups`, 'GET', undefined, 'central-browser-other-token')).status, 404);
  assert.deepEqual(activationRequests, [], 'a new revision still requires explicit activation');
  const activationError = 'Activation is temporarily unavailable. Try again.';
  await page.route(`**/api/bots/${f.worker.id}/setup/activate`, route => route.fulfill({ status: 503, json: { error: activationError } }), { times: 1 });
  const activateLatest = activate(latest.onboarding.revision);
  await activateLatest.click();
  await dialog.getByRole('alert').filter({ hasText: activationError }).waitFor();
  assert.equal((await workerSetup()).onboarding.status, 'review', 'a failed activation leaves the saved revision in review');
  await page.setViewportSize({ width: 390, height: 844 });
  await activateLatest.click();
  await until(async () => (await workerSetup()).onboarding.status === 'active', 'exact revision activation');
  await dialog.waitFor({ state: 'hidden' });
  await page.getByRole('status').filter({ hasText: 'Nia is ready' }).first().waitFor();
  const expectedActivation = { path: `/api/bots/${f.worker.id}/setup/activate`, body: { revision: latest.onboarding.revision } };
  assert.deepEqual(activationRequests, [expectedActivation, expectedActivation]);
  assert.equal((await (await api('/bots')).json()).bots.find(b => b.id === f.chief.id).isPrimary, true);
  assert.equal(await page.locator('.chat__pill-name').innerText(), 'Nia');
  const rows = await (await api(`/bots/${f.worker.id}/rows`)).json();
  assert.equal(rows.rows.filter(row => row.body.role === 'user').length, 1, 'only the actual correction is in the specialist chat');
  const exportResponse = await api(`/bots/${f.worker.id}/setup/bot-setup.json`);
  assert.equal(exportResponse.status, 200);
  const exported = await exportResponse.text();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole('button', { name: 'Create a Bot', exact: true }).click();
  const create = page.getByRole('dialog', { name: 'Create a Bot', exact: true });
  await create.getByText('Advanced settings', { exact: true }).click();
  await create.getByRole('button', { name: 'Import saved setup', exact: true }).click();
  const upload = page.getByRole('dialog', { name: 'Import a saved setup', exact: true });
  await upload.getByLabel('Setup file').setInputFiles({ name: 'bot-setup.json', mimeType: 'application/json', buffer: Buffer.from(exported) });
  await upload.getByText('Selected: bot-setup.json').waitFor();
  await upload.getByRole('textbox', { name: 'Bot name' }).fill('Imported Nia');
  const importRequest = page.waitForResponse(response => response.url().endsWith('/api/bots/import') && response.request().method() === 'POST');
  await upload.getByRole('button', { name: 'Import setup', exact: true }).click();
  const response = await importRequest;
  assert.equal(response.status(), 200);
  assert.deepEqual(response.request().postDataJSON(), { manifest: JSON.parse(exported), name: 'Imported Nia', expectedUserId: f.userId });
  const { bot: imported } = await response.json();
  assert.notEqual(imported.id, f.worker.id);
  const importedSetup = await (await api(`/bots/${imported.id}/setup`)).json();
  assert.deepEqual(importedSetup.manifest.brief, JSON.parse(exported).brief);
  assert.equal(importedSetup.onboarding.status, 'interviewing');
  assert.equal(importedSetup.manifest.source.sourceRefs?.length ?? 0, 0, 'imported sources are not authenticated local references');
  assert.equal((await api(`/bots/${imported.id}/setup`, 'GET', undefined, 'central-browser-other-token')).status, 404);
  const details = page.getByRole('complementary', { name: 'Conversation details' });
  await page.locator('.shell-header__title').filter({ hasText: 'Imported Nia' }).waitFor();
  await details.getByText('Setup interview', { exact: true }).waitFor();
  assert.equal(await details.getByRole('button', { name: /Activate Bot/ }).count(), 0);
  // R2F-021 (WS3): the Setup tab always shows a one-line computer status.
  assert.match(await details.locator('.agent-config__computer').first().innerText(), /^Computer: \S/);
  await details.getByRole('button', { name: 'Continue setup in chat', exact: true }).click();
  await details.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.chat__pill-name').innerText(), 'Imported Nia');
  assert.deepEqual(errors, []);
  assert.deepEqual(accessibilityViolations, [], 'review passes scoped WCAG A/AA axe checks');
  console.log('PASS central setup browser: missing details, keyboard and focus, mobile and dark layout, axe, safe source display, correction replay across chats, correction hold through a label-only revision, acknowledgment, recoverable exact-revision activation, ownership, and real saved-manifest import');
  fs.writeFileSync(path.join(evidence, 'result.json'), JSON.stringify({ passed: true, revision: latest.onboarding.revision }));
} catch (error) {
  fs.writeFileSync(path.join(evidence, 'server.log'), logs.join(''));
  if (browser) { const pages = browser.contexts().flatMap(c => c.pages()); if (pages[0]) await pages[0].screenshot({ path: path.join(evidence, 'failure.png'), fullPage: true }).catch(() => {}); }
  throw error;
} finally { await browser?.close(); for (const child of children.reverse()) child.kill('SIGTERM'); fs.rmSync(temp, { recursive: true, force: true }); }
