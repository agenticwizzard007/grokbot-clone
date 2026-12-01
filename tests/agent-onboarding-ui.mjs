import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import {
  actionLimits, clarification, goal, meetingNotes, readyReply, startOnboardingProvider, successCriteria, taskResult, workflow,
} from './fixtures/agent-onboarding-provider.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const evidence = path.join(root, '.context/direct-agent-browser');
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-onboarding-browser-'));
const children = [];
const logs = [];
let provider, browser, currentPage, stage;

async function port() {
  const socket = net.createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const value = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return value;
}

function start(label, args, cwd, env) {
  const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => logs.push(`[${label}] ${data}`));
  return child;
}

async function ready(url, child) {
  for (let attempt = 0; attempt < 300; attempt++) {
    assert.equal(child.exitCode, null, `Server exited before ${url} was ready`);
    if (await fetch(url).then(response => response.ok).catch(() => false)) return;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function json(response) {
  const body = await response.text();
  assert.ok(response.ok(), `${response.url()} returned ${response.status()}: ${body}`);
  return JSON.parse(body);
}

function postResponse(page, apiPath) {
  return page.waitForResponse(response =>
    new URL(response.url()).pathname === apiPath && response.request().method() === 'POST');
}

async function screenshot(page, label) {
  await page.screenshot({ path: path.join(evidence, `${label}.png`), animations: 'disabled' });
}

async function assertFits(locator, width) {
  await locator.waitFor();
  const box = await locator.boundingBox();
  assert.ok(box && box.x >= -1 && box.x + box.width <= width + 1, `Fits the ${width}px viewport`);
  assert.ok(await locator.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'No horizontal overflow');
}

async function assertFocused(locator, message) {
  assert.ok(await locator.evaluate(el => el === document.activeElement), message);
}

async function journey(base, { label, viewport, phone = false, colorScheme = 'light' }) {
  const context = await browser.newContext({ viewport, hasTouch: phone, colorScheme, reducedMotion: 'reduce' });
  const page = await context.newPage();
  currentPage = page;
  page.setDefaultTimeout(15000);
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  const activateControl = phone ? locator => locator.tap() : locator => locator.press('Enter');
  const name = phone ? 'Wren Phone' : 'Wren Desktop';
  const get = async apiPath => json(await context.request.get(`${base}${apiPath}`));
  const requestsBefore = provider.requests.length;

  stage = `${label}: create through the Bots screen`;
  await json(await context.request.post(`${base}/api/auth/dev`, { data: { email: `onboarding-${label}@example.test`, name: 'Onboarding test' } }));
  const { bots } = await get('/api/bots');
  assert.deepEqual(bots.map(bot => bot.name), ['Quinn'], 'The account starts with only its primary Bot');
  await page.goto(`${base}/#bots`);
  await activateControl(page.getByRole('main').getByRole('button', { name: 'Create a Bot', exact: true }));
  const createDialog = page.getByRole('dialog', { name: 'Create a Bot', exact: true });
  await createDialog.getByRole('textbox', { name: 'Goal', exact: true }).fill(goal);
  await createDialog.getByRole('textbox', { name: 'Bot name', exact: true }).fill(name);
  const creating = postResponse(page, '/api/bots');
  await activateControl(createDialog.getByRole('button', { name: 'Create Bot', exact: true }));
  const createResponse = await creating;
  assert.equal(createResponse.request().postDataJSON().description, goal);
  const { bot } = await json(createResponse);
  assert.equal(bot.name, name);
  assert.equal(bot.description, goal);
  assert.equal(bot.isPrimary, false);
  const botPath = `/api/bots/${bot.id}`;
  const composer = page.getByRole('textbox', { name: `Message ${name}`, exact: true });
  const card = page.getByRole('article', { name: `${name} setup`, exact: true });
  const continueSetup = card.getByRole('button', { name: `Continue setup: ${name}`, exact: true });
  const readSetup = () => get(`${botPath}/setup`);
  const readRows = async () => (await get(`${botPath}/rows`)).rows;
  const humanMessages = async () => (await readRows()).filter(row => row.kind === 'message' && row.body.role === 'user');

  stage = `${label}: setup card in the new Bot chat and after reload`;
  await composer.waitFor();
  await continueSetup.waitFor();
  await card.getByText(goal, { exact: true }).waitFor();
  const conversationUrl = page.url();
  assert.match(new URL(conversationUrl).hash, /^#bot\/[^/]+$/, 'Creation opens the new Bot’s conversation screen');
  const initial = await readSetup();
  assert.equal(initial.onboarding.status, 'interviewing');
  assert.equal(initial.computer.status, 'pending', 'The account starts without a paired computer');
  assert.equal(initial.manifest.brief.purpose, goal);
  assert.deepEqual(await humanMessages(), [], 'The creation goal is saved without a synthetic human message');
  await page.reload();
  await continueSetup.waitFor();
  assert.equal(page.url(), conversationUrl, 'Reload stays in the new Bot’s own chat');
  await card.getByText(goal, { exact: true }).waitFor();
  await assertFits(card, viewport.width);
  await screenshot(page, `${label}-initial-card`);

  stage = `${label}: review keyboard controls and submit clarifications`;
  await activateControl(continueSetup);
  const dialog = page.getByRole('dialog', { name: `Set up ${name}`, exact: true });
  const goalTab = dialog.getByRole('tab', { name: 'Goal', exact: true });
  const workflowTab = dialog.getByRole('tab', { name: 'How it works', exact: true });
  const reviewTab = dialog.getByRole('tab', { name: 'Review & activate', exact: true });
  await goalTab.waitFor();
  assert.equal(await goalTab.getAttribute('aria-selected'), 'true');
  assert.equal(await dialog.getByRole('button', { name: `Activate ${name}`, exact: false }).count(), 0);
  if (!phone) {
    await goalTab.focus();
    await page.keyboard.press('ArrowRight');
    await assertFocused(workflowTab, 'Right Arrow focuses the workflow tab');
    await page.keyboard.press('End');
    assert.equal(await reviewTab.getAttribute('aria-selected'), 'true');
    await assertFocused(reviewTab, 'End selects the final tab');
    await page.keyboard.press('Home');
    await assertFocused(goalTab, 'Home returns to Goal');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await assertFocused(continueSetup, 'Escape restores focus to Continue setup');
    await activateControl(continueSetup);
  }
  const editor = dialog.getByRole('textbox', { name: `What would you like ${name} to know?`, exact: true });
  await editor.fill(clarification);
  const answering = postResponse(page, `${botPath}/messages`);
  await activateControl(dialog.getByRole('button', { name: `Send to ${name}`, exact: true }));
  const answerResponse = await answering;
  const { row: answer } = await json(answerResponse);
  const answerBody = answerResponse.request().postDataJSON();
  assert.equal(answerBody.expectedGeneration, bot.generation);
  assert.ok(answerBody.submissionId, 'Answer submission includes an idempotency key');
  assert.ok(answer.body.text.includes(clarification));
  assert.equal(answer.body.text, answerBody.text);

  stage = `${label}: live setup save opens for review`;
  const reviewSetup = card.getByRole('button', { name: `Review agent: ${name}`, exact: true });
  await reviewSetup.waitFor();
  await page.getByText(readyReply, { exact: true }).waitFor();
  const review = await readSetup();
  assert.equal(review.onboarding.status, 'review');
  assert.equal(review.onboarding.revision, initial.onboarding.revision + 1);
  assert.deepEqual(review.onboarding.missing, []);
  assert.equal(review.manifest.brief.purpose, goal);
  assert.equal(review.manifest.brief.action_boundaries, actionLimits);
  assert.deepEqual(review.manifest.brief.workflows, [workflow]);
  assert.deepEqual(review.manifest.brief.success_criteria, successCriteria);
  assert.deepEqual(review.manifest.source.sourceRefs, [{
    botId: bot.id, botName: name, generation: bot.generation, seq: answer.seq,
    contentHash: createHash('sha256').update(answer.body.text).digest('hex'), text: answer.body.text,
  }]);
  assert.deepEqual((await humanMessages()).map(row => row.seq), [answer.seq]);
  assert.ok((await readRows()).some(row => row.kind === 'tool-call' && row.body.name === 'save_agent_setup' && row.body.status === 'done'),
    'The real run executes save_agent_setup');

  stage = `${label}: review approved details and activate`;
  await activateControl(reviewSetup);
  await assertFits(dialog, viewport.width);
  await activateControl(workflowTab);
  await dialog.getByRole('heading', { name: workflow.name, exact: true }).waitFor();
  await dialog.getByRole('tabpanel', { name: 'How it works' }).getByText(actionLimits, { exact: true }).waitFor();
  await activateControl(reviewTab);
  await dialog.getByText(/After activation, you can start with a task in chat\./).waitFor();
  await screenshot(page, `${label}-review-top`);
  await activateControl(dialog.getByText('Original user answers', { exact: true }));
  const attribution = page.getByText(`${name} · Conversation ${bot.generation}, message ${answer.seq}`, { exact: true });
  const original = dialog.locator('blockquote').filter({ has: attribution });
  await original.getByText(answer.body.text, { exact: true }).scrollIntoViewIfNeeded();
  assert.equal(await dialog.locator('blockquote').getByText(answer.body.text, { exact: true }).count(), 1,
    'The verified answer appears once in the review');
  const revision = review.onboarding.revision;
  const activate = dialog.getByRole('button', { name: `Activate ${name} · revision ${revision}`, exact: true });
  await activate.scrollIntoViewIfNeeded();
  await assertFits(activate, viewport.width);
  await screenshot(page, `${label}-review`);
  const activating = postResponse(page, `${botPath}/setup/activate`);
  await activateControl(activate);
  const activation = await activating;
  assert.deepEqual(activation.request().postDataJSON(), { revision }, 'Direct activation approves the displayed revision');
  const active = await json(activation);
  assert.equal(active.onboarding.status, 'active');
  assert.equal(active.onboarding.revision, revision + 1);
  assert.ok(active.onboarding.confirmedAt > 0);
  assert.deepEqual(active.manifest.brief, review.manifest.brief);
  assert.deepEqual(active.manifest.source, review.manifest.source);

  stage = `${label}: first task handoff and explicit send`;
  await dialog.waitFor({ state: 'hidden' });
  await page.getByText(`${name} is ready`, { exact: true }).waitFor();
  await page.getByText(workflow.output, { exact: false }).waitFor();
  const tryTask = page.getByRole('button', { name: 'Try your first task', exact: true });
  assert.equal(await composer.inputValue(), '');
  await screenshot(page, `${label}-activated`);
  await activateControl(tryTask);
  const starter = await composer.inputValue();
  assert.match(starter, /Meeting recap workflow/i, 'The first task draft names the approved workflow');
  assert.equal(page.url(), conversationUrl);
  assert.deepEqual((await humanMessages()).map(row => row.seq), [answer.seq], 'Prefilling the composer does not send a message');
  const firstTask = `${starter}${meetingNotes}`;
  await composer.press('Control+End');
  await page.keyboard.insertText(meetingNotes);
  assert.equal(await composer.inputValue(), firstTask, 'New input follows the suggested first task');
  await screenshot(page, `${label}-first-task`);
  const sendingTask = postResponse(page, `${botPath}/messages`);
  if (phone) await page.getByRole('button', { name: 'Send', exact: true }).tap();
  else await composer.press('Enter');
  const { row: task } = await json(await sendingTask);
  assert.equal(task.body.text, firstTask);
  await page.getByText(taskResult, { exact: true }).waitFor();
  assert.deepEqual((await humanMessages()).map(row => row.seq), [answer.seq, task.seq]);
  const turnRequests = provider.requests.slice(requestsBefore);
  assert.equal(turnRequests.length, 2, 'The provider receives one setup tool call and one first task');
  const [interview, work] = turnRequests;
  assert.deepEqual(interview.spec.source_message_seqs, [answer.seq]);
  assert.equal(interview.spec.revision, initial.onboarding.revision);
  assert.equal(work.user, firstTask);
  assert.ok(work.prompt.startsWith(`You are ${name},`));

  stage = `${label}: retry a failed refresh after reopening setup`;
  let failRefresh = true;
  await page.route(`**${botPath}/setup`, route => failRefresh
    ? route.fulfill({ status: 503, json: { error: 'Setup refresh is temporarily unavailable.' } })
    : route.continue());
  const reopened = await json(await context.request.post(`${base}${botPath}/setup/interview`));
  assert.equal(reopened.onboarding.status, 'interviewing');
  assert.ok(reopened.onboarding.revision > active.onboarding.revision);
  const unavailable = page.getByRole('region', { name: `${name} setup unavailable`, exact: true });
  await unavailable.getByRole('alert').waitFor();
  assert.equal(await page.getByRole('region', { name: `${name} ready`, exact: true }).count(), 0,
    'A cached active setup cannot hide a newer draft or its failed refresh');
  failRefresh = false;
  await activateControl(unavailable.getByRole('button', { name: 'Retry setup', exact: true }));
  await continueSetup.waitFor();
  await activateControl(continueSetup);
  await activateControl(dialog.getByText('Start with a basic setup instead', { exact: true }));
  const basicSetup = dialog.locator('.setup-review__basic');
  await basicSetup.getByText('Your saved action limits:', { exact: true }).waitFor();
  assert.ok((await basicSetup.innerText()).includes(actionLimits), 'Skipping preserves the displayed saved action limits');
  assert.equal(await basicSetup.getByText('Default action limits:', { exact: true }).count(), 0);
  await activateControl(dialog.getByRole('button', { name: 'Close review', exact: true }));
  assert.deepEqual(pageErrors, []);
  await context.close();
  currentPage = undefined;
  console.log(`PASS ${label}: create, reload, interview, source-backed review, activation, first task, and reopened-setup retry`);
}

try {
  await fs.mkdir(evidence, { recursive: true });
  await fs.rm(path.join(evidence, 'failure.png'), { force: true });
  provider = await startOnboardingProvider();
  const [apiPort, webPort] = await Promise.all([port(), port()]);
  const api = `http://127.0.0.1:${apiPort}`;
  const base = `http://127.0.0.1:${webPort}`;
  // The test owns the database, workspace files, and model endpoint.
  const env = {
    PATH: process.env.PATH, NODE_ENV: 'test', SWARM_ROLE: 'standalone',
    DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'),
    CLI_PROFILES_DIR: path.join(temp, 'profiles'), SESSION_SECRET: 'agent-onboarding-browser-test',
    COMPUTER_PROVIDER: 'local', SWARM_NO_SCHEDULER: '1', MEMORY_CONSOLIDATE_IDLE_MINUTES: '0',
    INKBOX_TUNNEL: '0', WHATSAPP_DISABLED: '1', DEV_LOGIN: '1',
    PORT: String(apiPort), APP_URL: base, SERVER_URL: base,
    LLM_PROVIDER: 'direct', DIRECT_API_KEY: 'mock-key', DIRECT_BASE_URL: provider.base,
  };
  const server = start('api', ['--import', 'tsx', 'server/src/index.ts'], root, env);
  const web = start('web', [path.join(root, 'web/node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'],
    path.join(root, 'web'), { ...env, SWARM_API: api });
  await Promise.all([ready(`${api}/api/health`, server), ready(base, web)]);
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  await journey(base, { label: 'desktop', viewport: { width: 1440, height: 1000 } });
  await journey(base, { label: 'phone', viewport: { width: 390, height: 844 }, phone: true, colorScheme: 'dark' });
  assert.deepEqual(provider.errors, []);
} catch (error) {
  if (currentPage) await screenshot(currentPage, 'failure').catch(() => {});
  if (stage) console.error(stage);
  if (provider?.errors.length) console.error(...provider.errors);
  console.error(logs.join(''));
  throw error;
} finally {
  await browser?.close();
  await Promise.all(children.filter(child => child.exitCode === null && child.signalCode === null).map(child => {
    const exited = once(child, 'exit');
    child.kill();
    return exited;
  }));
  await provider?.close();
  await fs.rm(temp, { recursive: true, force: true });
}
