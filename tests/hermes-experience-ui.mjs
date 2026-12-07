// Real native APIs/server + mocked model provider, exercised through existing UI.
// HERMES_SERVER_ROOT can point at the integration checkout before cherry-picking.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';
import Database from 'better-sqlite3';

const experienceRoot = process.cwd(), serverRoot = process.env.HERMES_SERVER_ROOT ?? experienceRoot;
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-experience-'));
const evidenceDir = process.env.HERMES_EVIDENCE_DIR ?? path.join(serverRoot, '.context/hermes-build/experience-shots');
fs.mkdirSync(evidenceDir, { recursive: true });
for (const file of ['failure.png', 'failure.html', 'failure-state.json', 'result.json', 'server.log']) fs.rmSync(path.join(evidenceDir, file), { force: true });
const children = [], logs = []; let browser;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function port() { const server = net.createServer(); await new Promise(r => server.listen(0, '127.0.0.1', r)); const value = server.address().port; await new Promise(r => server.close(r)); return value; }
const apiPort = await port(), uiPort = await port(), mockPort = await port();
const base = `http://127.0.0.1:${uiPort}`, apiBase = `http://127.0.0.1:${apiPort}`;
const fixtureFile = path.join(temp, 'fixture.json');
const env = { ...process.env, HERMES_SERVER_ROOT: serverRoot, HERMES_FIXTURE_FILE: fixtureFile, SWARM_ROLE: 'standalone', NODE_ENV: 'test', DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'), SESSION_SECRET: 'hermes-experience-test-only', COMPUTER_PROVIDER: 'local', DEV_LOGIN: '1', PORT: String(apiPort), APP_URL: base, SERVER_URL: base, DIRECT_API_KEY: 'mock-key', DIRECT_BASE_URL: `http://127.0.0.1:${mockPort}/v1`, OPENROUTER_API_KEY: '', COMPOSIO_API_KEY: '', LLM_PROVIDER: 'direct', SWARM_NO_SCHEDULER: '0', WHATSAPP_DISABLED: '1', ADMIN_EMAILS: '', ADMIN_PHONES: '', INKBOX_TUNNEL: '0' };
function start(args, cwd = experienceRoot, extra = {}) { const child = spawn(process.execPath, args, { cwd, env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] }); children.push(child); for (const stream of [child.stdout, child.stderr]) stream.on('data', d => logs.push(String(d))); return child; }
async function until(fn, label = 'condition') { for (let i = 0; i < 240; i++) { if (await fn()) return; await sleep(100); } throw new Error(`Timed out waiting for ${label}`); }
const cookie = 'swarm_session=experience-owner-token';
async function api(url, method = 'GET', body, auth = cookie, expected) {
  const response = await fetch(apiBase + '/api' + url, { method, headers: { cookie: auth, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  assert.ok(expected ? response.status === expected : response.ok, `${method} ${url}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : null;
}
try {
  const seed = start(['--import', 'tsx', 'tests/fixtures/hermes-experience.seed.mts']);
  assert.equal(await new Promise(resolve => seed.on('exit', resolve)), 0, 'canonical fixtures seeded');
  console.log('PASS canonical fixtures');
  const fixture = JSON.parse(fs.readFileSync(fixtureFile, 'utf8'));
  start([process.env.HERMES_MODEL_FIXTURE ?? 'tests/fixtures/hermes-experience-provider.mjs', String(mockPort)]);
  start(['--import', 'tsx', path.join(serverRoot, 'server/src/index.ts')], serverRoot);
  await until(() => fetch(apiBase + '/api/health').then(r => r.ok).catch(() => false), 'real server');
  start([path.join(experienceRoot, 'web/node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(uiPort)], path.join(experienceRoot, 'web'), { SWARM_API: apiBase });
  await until(() => fetch(base).then(r => r.ok).catch(() => false), 'web UI');
  const initial = await api('/learning/settings');
  assert.equal(initial.settings.skillApproval, false);
  assert.equal(initial.settings.maxInputTokens, 32000, 'unattended reviews have a bounded default');
  assert.equal((await api(`/bots/${fixture.quinn.id}/skill-proposals`)).proposals.find(p => p.id === fixture.legacyProposal.id).status, 'pending');
  assert.equal((await api(`/bots/${fixture.quinn.id}/memories`)).memories[0].text, fixture.memory.text);
  for (const url of [`/learning/bots/${fixture.quinn.id}/memory-changes`, `/learning/skills/${fixture.skill.id}`, `/deliverables/artifacts/${fixture.artifact.id}/download`]) await api(url, 'GET', undefined, 'swarm_session=experience-other-token', 404);
  const foreignState = (await api('/team/state', 'GET', undefined, 'swarm_session=experience-other-token')).state;
  assert.ok(!foreignState.agents.some(a => a.botId === fixture.quinn.id));
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.addCookies([{ name: 'swarm_session', value: 'experience-owner-token', url: base }]);
  const page = await context.newPage(), errors = [];
  page.on('pageerror', e => errors.push(String(e))); page.setDefaultTimeout(15000);
  await page.goto(base + '/#settings/learning');
  const appSettings = page.getByRole('region', { name: 'Settings', exact: true });
  await appSettings.getByRole('heading', { name: 'Learning', exact: true }).waitFor();
  const approval = appSettings.getByRole('checkbox', { name: /Approve skill changes/ });
  assert.equal(await approval.isChecked(), false);
  // This multi-call qualification uses the full coordinator prompt. The owner
  // explicitly grants a larger finite budget; native budget admission stays on.
  await appSettings.getByText('Review limits', { exact: true }).click();
  await appSettings.getByLabel('Aggregate input token limit', { exact: false }).fill('128000');
  await approval.check(); await appSettings.getByRole('button', { name: 'Save', exact: true }).click();
  await appSettings.getByText('Learning settings saved.', { exact: true }).waitFor();
  assert.equal((await api('/learning/settings')).settings.skillApproval, true);
  assert.equal((await api('/learning/settings')).settings.maxInputTokens, 128000);
  await approval.uncheck(); await appSettings.getByRole('button', { name: 'Save', exact: true }).click();
  await until(async () => !(await api('/learning/settings')).settings.skillApproval, 'approval off');
  assert.equal((await api(`/bots/${fixture.quinn.id}/skill-proposals`)).proposals.find(p => p.id === fixture.legacyProposal.id).status, 'pending');
  console.log('PASS account defaults/settings/existing pending proposal');
  await page.screenshot({ path: path.join(evidenceDir, 'learning-settings-desktop.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 });
  const phoneSettings = page.getByRole('region', { name: 'Settings', exact: true });
  assert.ok(await phoneSettings.locator('.app-settings__page').evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'learning settings fit mobile');
  await page.screenshot({ path: path.join(evidenceDir, 'learning-settings-mobile.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await appSettings.getByRole('button', { name: 'Back to chat', exact: true }).click();
  await page.getByRole('button', { name: 'Show details', exact: true }).click();
  await page.getByRole('button', { name: 'Bot settings', exact: true }).click();
  const botSettings = page.getByRole('main', { name: 'Quinn settings', exact: true });
  await botSettings.getByRole('button', { name: 'Learning', exact: true }).click();
  await botSettings.getByText('Review limits', { exact: true }).click();
  await botSettings.getByLabel('Memory review interval (turns)', { exact: true }).fill('11');
  await botSettings.getByRole('button', { name: 'Save changes', exact: true }).click();
  await until(async () => (await api(`/learning/settings?botId=${fixture.quinn.id}`)).overrides?.memoryTurnInterval === 11, 'Bot override');
  await botSettings.locator('summary').filter({ hasText: /^More$/ }).click();
  await botSettings.getByRole('button', { name: 'Use account defaults', exact: true }).click();
  await until(async () => Object.keys((await api(`/learning/settings?botId=${fixture.quinn.id}`)).overrides ?? {}).length === 0, 'override reset');
  await botSettings.getByRole('button', { name: 'Review history', exact: true }).click();
  await botSettings.getByRole('button', { name: 'Refine now', exact: true }).click();
  await until(async () => (await api(`/learning/reviews?botId=${fixture.quinn.id}`)).reviews.some(r => r.reason === 'refine' && r.status === 'completed'), 'explicit review completion');
  await botSettings.getByRole('button', { name: 'Refresh reviews', exact: true }).click();
  console.log('PASS Bot overrides/reset and explicit review');
  await botSettings.getByRole('button', { name: /^Skills/ }).click();
  await botSettings.getByText('Skill details', { exact: true }).click();
  await botSettings.getByRole('button', { name: 'Package resources and protections', exact: true }).click();
  await botSettings.getByRole('button', { name: 'Add resource', exact: true }).click();
  await botSettings.getByLabel('Resource path', { exact: true }).fill('templates/report.md');
  await botSettings.getByLabel('Resource content', { exact: true }).fill('# Daily report\nOwner: {{owner}}\nSource: {{source}}');
  await botSettings.getByRole('button', { name: 'Save resources', exact: true }).click();
  await until(async () => !!(await api(`/learning/skills/${fixture.skill.id}`)).skill.resources['templates/report.md'], 'resource revision');
  const resourceRevision = (await api(`/learning/skills/${fixture.skill.id}`)).skill.revision;
  await botSettings.getByRole('button', { name: 'Pin package', exact: true }).click();
  await botSettings.getByRole('button', { name: 'Unpin package', exact: true }).waitFor();
  await botSettings.getByRole('button', { name: 'Lock Bot edits', exact: true }).click();
  await botSettings.getByRole('button', { name: 'Unlock Bot edits', exact: true }).waitFor();
  await botSettings.getByRole('button', { name: 'Sharing: Private to this Bot', exact: true }).click();
  await botSettings.getByLabel('Knowledge visibility', { exact: true }).selectOption('project');
  await botSettings.getByLabel('Project identifier', { exact: true }).fill('reporting');
  await botSettings.getByLabel('Bots with project access', { exact: true }).selectOption([fixture.nia.id]);
  await botSettings.getByRole('button', { name: 'Save sharing', exact: true }).click();
  await botSettings.getByRole('button', { name: 'Sharing: Project reporting', exact: true }).waitFor();
  assert.match((await api(`/learning/bots/${fixture.nia.id}/context`)).context, /Sourced report/);
  assert.doesNotMatch((await api(`/learning/bots/${fixture.ellis.id}/context`)).context, /Sourced report/);
  await botSettings.getByRole('button', { name: 'Sharing: Project reporting', exact: true }).click();
  await botSettings.getByLabel('Knowledge visibility', { exact: true }).selectOption('account');
  await botSettings.getByRole('button', { name: 'Save sharing', exact: true }).click();
  await botSettings.getByRole('button', { name: 'Sharing: Account', exact: true }).waitFor();
  assert.match((await api(`/learning/bots/${fixture.nia.id}/context`)).context, /Sourced report/);
  await botSettings.getByRole('button', { name: 'Sharing: Account', exact: true }).click();
  await botSettings.getByLabel('Knowledge visibility', { exact: true }).selectOption('private');
  await botSettings.getByRole('button', { name: 'Save sharing', exact: true }).click();
  await botSettings.getByRole('button', { name: 'Sharing: Private to this Bot', exact: true }).waitFor();
  assert.doesNotMatch((await api(`/learning/bots/${fixture.nia.id}/context`)).context, /Sourced report/);
  console.log('PASS package resources/protections/sharing/revocation');
  await page.screenshot({ path: path.join(evidenceDir, 'skill-package-desktop.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await botSettings.locator('.bot-settings-page__content').evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'skill package fits mobile');
  await page.screenshot({ path: path.join(evidenceDir, 'skill-package-mobile.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await botSettings.getByRole('button', { name: 'Archive package…', exact: true }).click();
  await botSettings.getByRole('button', { name: 'Confirm archive', exact: true }).click();
  await until(async () => (await api(`/learning/skills/${fixture.skill.id}`)).skill.deleted, 'package archive');
  await botSettings.locator('summary').filter({ hasText: /^Review skills$/ }).click();
  await botSettings.getByText('Show deleted skills', { exact: true }).click();
  await botSettings.getByRole('button', { name: /^History · revision/ }).click();
  await botSettings.locator('details > summary').filter({ hasText: new RegExp(`^Revision ${resourceRevision} ·`) }).click();
  await botSettings.getByRole('button', { name: `Restore revision ${resourceRevision}`, exact: true }).click();
  await until(async () => !(await api(`/learning/skills/${fixture.skill.id}`)).skill.deleted, 'package rollback');
  assert.ok((await api(`/learning/skills/${fixture.skill.id}`)).skill.resources['templates/report.md'], 'rollback restores the full resource package');
  await botSettings.getByRole('button', { name: /^Memories/ }).click();
  await botSettings.locator('summary').filter({ hasText: /^More$/ }).click();
  await botSettings.getByText('Pending changes', { exact: true }).click();
  await botSettings.getByText(/replace preference · pending/).click();
  await botSettings.getByRole('button', { name: `Open conversation source ${fixture.daily.generation}:${fixture.daily.seq}`, exact: true }).click();
  await botSettings.getByText(fixture.dailySourceText, { exact: true }).waitFor();
  await botSettings.getByRole('button', { name: 'Close sources', exact: true }).click();
  await page.screenshot({ path: path.join(evidenceDir, 'memory-review-desktop.png'), animations: 'disabled' });
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    // The media query changes before React switches to the full-width phone pane.
    await page.locator('.app.is-mobile').waitFor();
    await botSettings.waitFor({ state: 'visible' });
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const memoryLayout = await botSettings.locator('.bot-settings-page__content').evaluate(el => {
      const bounds = el.getBoundingClientRect();
      const fits = el.scrollWidth <= el.clientWidth + 1;
      const overflow = fits ? [] : [...el.querySelectorAll('*')].flatMap(node => {
        const rect = node.getBoundingClientRect();
        if (rect.right <= bounds.right + 1 || rect.width === 0 || node.checkVisibility?.() === false) return [];
        return [{
          tag: node.tagName, className: node.getAttribute('class'), parent: node.parentElement?.className,
          text: node.textContent?.trim().slice(0, 180), left: rect.left, right: rect.right, width: rect.width,
          font: getComputedStyle(node).font,
        }];
      }).slice(0, 10);
      return { fits, clientWidth: el.clientWidth, scrollWidth: el.scrollWidth, left: bounds.left, right: bounds.right,
        shell: document.querySelector('.app')?.className, sidebarWidth: document.querySelector('.sidebar')?.getBoundingClientRect().width,
        fonts: document.fonts.status, overflow };
    });
    fs.writeFileSync(path.join(evidenceDir, `memory-layout-${width}.json`), JSON.stringify(memoryLayout, null, 2));
    assert.ok(memoryLayout.fits, `memory review fits mobile (${width}px): ${JSON.stringify(memoryLayout)}`);
    await page.screenshot({ path: path.join(evidenceDir, width === 390 ? 'memory-review-mobile.png' : `memory-review-mobile-${width}.png`), animations: 'disabled' });
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await botSettings.getByRole('button', { name: 'Approve memory change', exact: true }).click();
  await until(async () => (await api(`/bots/${fixture.quinn.id}/memories`)).memories.some(m => m.text.startsWith('Prefers daily')), 'staged memory approval');
  console.log('PASS package archive/rollback and sourced memory approval');
  await botSettings.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(await page.getByText('INTERNAL_NARRATIVE_MUST_NOT_LEAK', { exact: true }).count(), 0);
  assert.equal(await page.getByText('INTERNAL_ASSISTANT_MUST_NOT_LEAK', { exact: true }).count(), 0);
  // The first approved library send succeeds at the real server, but its response
  // is dropped. Reload and repeat the identical saved operation.
  let lost = false; const sends = [];
  await page.route('**/api/deliverables/artifacts/*/deliveries', async route => {
    sends.push({ key: route.request().headers()['idempotency-key'], body: route.request().postData() });
    if (!lost) { lost = true; const response = await route.fetch(); assert.equal(response.status(), 200); await route.abort('connectionreset'); } else await route.continue();
  });
  const openSavedDelivery = async () => {
    await page.getByRole('button', { name: `Preview ${fixture.artifact.filename}`, exact: true }).click();
    await page.locator('.artifact-viewer').getByText('Send to a connected channel', { exact: true }).click();
  };
  const openReports = async () => {
    const details = page.getByRole('complementary', { name: 'Conversation details', exact: true });
    if (!await details.isVisible()) await page.getByRole('button', { name: 'Show details', exact: true }).click();
    await details.getByRole('navigation', { name: 'Conversation details sections' }).getByRole('button', { name: 'Artifacts', exact: true }).click();
    await details.locator('.pb-entry-card__open').filter({ hasText: 'Artifacts' }).click();
    await openSavedDelivery();
  };
  await openReports();
  const saved = page.locator('.artifact-viewer').getByRole('region', { name: 'Artifacts', exact: true });
  await saved.locator('summary').filter({ hasText: /^Send artifact$/ }).click();
  await saved.getByRole('button', { name: 'Review destination', exact: true }).click();
  await saved.getByText('Confirm delivery to Artifacts', { exact: true }).waitFor();
  await saved.getByRole('button', { name: 'Confirm delivery', exact: true }).click();
  await saved.getByRole('button', { name: 'Resume saved request', exact: true }).waitFor();
  await page.reload();
  await openSavedDelivery();
  await saved.getByRole('button', { name: 'Resume saved request', exact: true }).click();
  await until(async () => (await saved.getByRole('button', { name: 'Resume saved request', exact: true }).count()) === 0, 'saved delivery resolution');
  assert.equal(sends.length, 2); assert.deepEqual(sends[0], sends[1]); assert.ok(sends[0].key);
  const deliveries = (await api(`/deliverables/bots/${fixture.quinn.id}`)).artifacts.find(a => a.id === fixture.artifact.id).deliveries;
  const library = deliveries.filter(d => d.channel === 'library'); assert.equal(library.length, 1); assert.equal(library[0].attempts.length, 1); assert.equal(library[0].status, 'delivered');
  await saved.getByText('Verify uncertain outcome', { exact: true }).click();
  await saved.getByLabel('Verified outcome', { exact: true }).selectOption('not_sent');
  await saved.getByLabel('Verification evidence', { exact: true }).fill('Mock provider audit confirms no send; test transport performed no external write.');
  await saved.getByRole('button', { name: 'Record verification (does not send)', exact: true }).click();
  await until(async () => (await api(`/deliverables/deliveries/${fixture.uncertain.id}`)).delivery.status === 'failed', 'unknown verification');
  assert.equal((await api(`/deliverables/deliveries/${fixture.uncertain.id}`)).delivery.attempts.length, 1, 'verification must not send');
  console.log('PASS stable delivery after response loss/reload and unknown verification without send');
  await page.getByRole('button', { name: 'Close artifact', exact: true }).click();
  await page.locator('.sidebar').getByRole('button', { name: /^Tasks(?: \d|$)/ }).click();
  const workSections = page.getByRole('navigation', { name: 'Work sections' });
  await workSections.getByRole('button', { name: 'Goals', exact: true }).click();
  const workflows = page.getByRole('region', { name: 'Goals and workflows', exact: true });
  await workflows.getByRole('button', { name: 'New', exact: true }).click();
  await workflows.getByLabel('Workflow name', { exact: true }).fill('Research to report');
  await workflows.getByLabel('Task 1 title', { exact: true }).fill('Research sources');
  await workflows.getByLabel('Task 1 instructions', { exact: true }).fill('Research original evidence and return named source links.');
  await workflows.getByLabel(/^Task 1 worker/).selectOption(fixture.nia.id);
  await workflows.getByRole('button', { name: 'Add task', exact: true }).click();
  const second = workflows.getByRole('group', { name: 'Task 2', exact: true });
  await second.getByLabel('Task 2 title', { exact: true }).fill('Write report'); await second.getByLabel('Task 2 instructions', { exact: true }).fill('Write a concise report grounded in the research.');
  await second.getByLabel(/^Task 2 worker/).selectOption(fixture.ellis.id); await second.getByRole('group', { name: 'Task 2 waits for' }).getByRole('checkbox', { name: 'Research sources' }).check();
  await workflows.getByRole('button', { name: 'Create workflow', exact: true }).click();
  await page.getByRole('heading', { name: /^Research to report · / }).waitFor();
  const created = (await api('/workflows')).workflows.find(w => w.title === 'Research to report');
  assert.equal(created.tasks[0].workerBotId, fixture.nia.id); assert.equal(created.tasks[1].workerBotId, fixture.ellis.id); assert.deepEqual(created.tasks[1].dependsOn, [created.tasks[0].id]);
  await workflows.getByRole('button', { name: 'Close', exact: true }).click();
  await workSections.getByRole('button', { name: 'Team', exact: true }).click();
  const team = page.getByRole('region', { name: 'Team snapshot', exact: true });
  await team.getByRole('button', { name: 'Refresh', exact: true }).click();
  await team.locator('summary').filter({ hasText: /^Details$/ }).click();
  await team.getByRole('heading', { name: 'Research to report', exact: true }).waitFor();
  await workSections.getByRole('button', { name: 'Goals', exact: true }).click();
  const workflowCard = workflows.locator('.work-row').filter({ has: page.getByRole('heading', { name: 'Research to report', exact: true }) });
  await workflowCard.getByRole('button', { name: 'Open workflow', exact: true }).click();
  await workflows.getByRole('button', { name: 'Start', exact: true }).click();
  await until(async () => (await api(`/workflows/${created.id}`)).workflow.status === 'completed', 'dependent permanent worker completion');
  const finished = (await api(`/workflows/${created.id}`)).workflow;
  assert.ok(finished.tasks.every(t => t.status === 'completed' && t.resultValidated), 'both tasks require validated evidence');
  const workerArtifacts = [...(await api(`/deliverables/bots/${fixture.nia.id}`)).artifacts, ...(await api(`/deliverables/bots/${fixture.ellis.id}`)).artifacts];
  assert.ok(workerArtifacts.length >= 2, 'permanent workers produced real saved artifacts');
  const workerArtifact = workerArtifacts[0];
  const artifactResponse = await fetch(apiBase + workerArtifact.downloadUrl, { headers: { cookie } });
  assert.equal(artifactResponse.status, 200); assert.match(await artifactResponse.text(), /Owner:.*Source:/s);
  console.log('PASS dependent permanent workers and real validated/downloaded artifacts');
  await workflows.getByRole('button', { name: 'Close', exact: true }).click();
  await workSections.getByRole('button', { name: 'Team', exact: true }).click();
  await team.getByRole('button', { name: 'Refresh', exact: true }).click();
  await team.locator('summary').filter({ hasText: /^Details$/ }).click();
  await page.screenshot({ path: path.join(evidenceDir, 'team-board-desktop.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('.tasks-view__scroll').waitFor({ state: 'visible' });
  assert.ok(await page.locator('.tasks-view__scroll').evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'team/workflow view fits mobile');
  await page.screenshot({ path: path.join(evidenceDir, 'team-board-mobile.png'), animations: 'disabled' });
  // Eligibility and multi-step detached review through the actual runtime/model API.
  let researchSettings = await api(`/learning/settings?botId=${fixture.nia.id}`);
  await api('/learning/settings', 'PATCH', { botId: fixture.nia.id, expectedRevision: researchSettings.revision, settings: { automaticReview: true, memoryTurnInterval: 1, skillIterationInterval: 1, skillApproval: false } });
  await api(`/bots/${fixture.nia.id}/messages`, 'POST', { text: 'I now prefer daily research reports with named owners and source links. mock: say Research correction recorded.' });
  await until(async () => (await api(`/learning/reviews?botId=${fixture.nia.id}`)).reviews.some(r => r.reason === 'automatic' && r.status === 'completed'), 'automatic multi-step review');
  const researchReview = (await api(`/learning/reviews?botId=${fixture.nia.id}`)).reviews.find(r => r.reason === 'automatic');
  assert.ok(researchReview.iterations >= 5, 'review must read, propose a skill, recall, correct memory and finish');
  const learned = (await api(`/learning/skills/${fixture.researchSkill.id}`)).skill;
  assert.equal(learned.revision, fixture.researchSkill.revision, 'approval-off prose without independent evaluation remains inactive');
  const unevaluated = (await api(`/bots/${fixture.nia.id}/skill-proposals`)).proposals.find(p => p.status === 'pending' && p.skillId === learned.id);
  assert.equal(unevaluated.evaluations[0].status, 'insufficient');
  const correctedMemory = (await api(`/bots/${fixture.nia.id}/memories`)).memories.find(m => m.supersedes === fixture.researchMemory.id);
  assert.equal(correctedMemory.text, 'Prefers daily research reports with named owners and source links.', 'complete explicit same-scope preference correction takes effect');
  researchSettings = await api(`/learning/settings?botId=${fixture.nia.id}`);
  await api('/learning/settings', 'PATCH', { botId: fixture.nia.id, expectedRevision: researchSettings.revision, settings: { skillApproval: true } });
  await api(`/bots/${fixture.nia.id}/messages`, 'POST', { text: 'Always verify source links in the daily research report. mock: say Verification correction recorded.' });
  await until(async () => (await api(`/learning/reviews?botId=${fixture.nia.id}`)).reviews.filter(r => r.reason === 'automatic' && r.status === 'completed').length >= 2, 'approval-enabled review');
  const approvalReview = (await api(`/learning/reviews?botId=${fixture.nia.id}`)).reviews.find(r => r.reason === 'automatic' && r.status === 'completed' && r.id !== researchReview.id);
  assert.ok(approvalReview.iterations >= 5, 'approval-enabled review reads, proposes, recalls, stages inferred memory and finishes');
  assert.equal((await api(`/learning/skills/${fixture.researchSkill.id}`)).skill.revision, learned.revision, 'approval-enabled revision must stay inactive');
  const stagedSkill = (await api(`/bots/${fixture.nia.id}/skill-proposals`)).proposals.find(p => p.status === 'pending' && p.skillId === fixture.researchSkill.id && p.runId === approvalReview.jobId);
  assert.ok(stagedSkill, 'equivalent guarded skill update is pending when approval enabled');
  assert.ok((await api(`/learning/bots/${fixture.nia.id}/memory-changes`)).changes.some(c => c.status === 'pending' && c.memoryId === correctedMemory.id), 'inferred wider preference changes remain pending');
  await api(`/skill-proposals/${stagedSkill.id}/review`, 'POST', { decision: 'approve', expectedBaseRevision: stagedSkill.baseRevision });
  const approvedSkill = (await api(`/learning/skills/${fixture.researchSkill.id}`)).skill;
  assert.ok(approvedSkill.revision > learned.revision);
  const freshStartedAt = Date.now();
  await api(`/bots/${fixture.nia.id}/messages`, 'POST', { text: `mock: read_skill ${JSON.stringify({ skill_id: fixture.researchSkill.id })} | say Applied the current research procedure.` });
  await until(async () => (await api(`/bots/${fixture.nia.id}/rows`)).rows.some(r => r.body.text === 'Applied the current research procedure.' && !r.body.streaming), 'fresh task consumes approved revision');
  const evidenceDb = new Database(env.DB_PATH, { readonly: true });
  try {
    const receipt = evidenceDb.prepare("SELECT * FROM knowledge_use_receipts WHERE bot_id=? AND kind='skill' AND source_id=? AND revision=? AND actor='foreground' AND created_at>=?").get(fixture.nia.id, fixture.researchSkill.id, approvedSkill.revision, freshStartedAt);
    assert.ok(receipt, 'fresh foreground work must record the exact approved package revision');
    assert.ok(evidenceDb.prepare('SELECT 1 FROM native_context_receipts WHERE job_id=? AND source_id=? AND revision=?').get(receipt.job_id, fixture.researchSkill.id, String(approvedSkill.revision)), 'exact read must also appear in the native context ledger');
  } finally { evidenceDb.close(); }
  console.log('PASS unevaluated prose stays staged, explicit preference correction applies, inferred replacement stages, owner approval and fresh revision receipts');

  // Save independent frozen expectations through the owner UI. The mock model
  // proposes only the rule change; native evaluation decides promotion.
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.locator('.sidebar .bot-row').filter({ has: page.getByText('Ellis', { exact: true }) }).click();
  await page.getByRole('button', { name: 'Show details', exact: true }).click();
  await page.getByRole('button', { name: 'Bot settings', exact: true }).click();
  const ellisSettings = page.getByRole('main', { name: 'Ellis settings', exact: true });
  await ellisSettings.getByRole('button', { name: /^Skills/ }).click();
  const procedureCard = ellisSettings.locator('.layout-card').filter({ has: page.getByText('Frozen report triage', { exact: true }) });
  await procedureCard.getByText('Skill details', { exact: true }).click();
  await procedureCard.getByRole('button', { name: 'History · revision 1', exact: true }).click();
  await procedureCard.locator('summary').filter({ hasText: /^Automatic improvement policy/ }).click();
  const policyEditor = procedureCard.getByLabel('Standing policy and frozen cases', { exact: true });
  await policyEditor.fill(JSON.stringify(fixture.evaluationPolicy, null, 2));
  await procedureCard.getByRole('button', { name: 'Save standing policy', exact: true }).click();
  await procedureCard.getByText('Standing policy saved. Existing candidates require a fresh review.', { exact: true }).waitFor();
  const savedPolicy = (await api(`/learning/skills/${fixture.evaluationSkill.id}/promotion-policy`)).standingPolicy;
  assert.equal(savedPolicy.revision, 1); assert.deepEqual(savedPolicy.policy.cases, fixture.evaluationPolicy.cases);
  assert.equal((await api(`/learning/skills/${fixture.evaluationSkill.id}`)).skill.revision, 1, 'saving a policy alone cannot activate a candidate');
  await page.screenshot({ path: path.join(evidenceDir, 'owner-promotion-policy-desktop.png'), animations: 'disabled' });
  await ellisSettings.getByRole('button', { name: 'Cancel', exact: true }).click();
  const evalSettings = await api(`/learning/settings?botId=${fixture.ellis.id}`);
  await api('/learning/settings', 'PATCH', { botId: fixture.ellis.id, expectedRevision: evalSettings.revision, settings: { automaticReview: true, memoryTurnInterval: 1, skillIterationInterval: 1, skillApproval: false } });
  await api(`/bots/${fixture.ellis.id}/messages`, 'POST', { text: 'Improve urgent classification under my frozen report-triage policy. mock: say Decision-table review requested.' });
  await until(async () => (await api(`/learning/reviews?botId=${fixture.ellis.id}`)).reviews.some(r => r.reason === 'automatic' && r.status === 'completed'), 'native frozen evaluation and promotion');
  const promoted = (await api(`/bots/${fixture.ellis.id}/skill-proposals`)).proposals.find(p => p.skillId === fixture.evaluationSkill.id && p.promotion);
  assert.ok(promoted, 'native service, not fixture assertions, must promote the evaluated candidate');
  assert.equal(promoted.evaluations[0].status, 'passed'); assert.equal(promoted.evaluations[0].results.length, 5);
  assert.ok(promoted.evaluations[0].results.every(r => r.passed)); assert.equal(promoted.promotion.actor, 'automatic:background_review');
  assert.equal(promoted.promotion.rollback.revision, 1); assert.equal(promoted.promotion.policyRevision, 1);
  await page.getByRole('button', { name: 'Bot settings', exact: true }).click();
  await ellisSettings.getByRole('button', { name: /^Skills/ }).click();
  await procedureCard.getByText('Skill details', { exact: true }).click();
  await procedureCard.getByRole('button', { name: 'History · revision 2', exact: true }).click();
  await procedureCard.locator('summary').filter({ hasText: /^Revision 2 · automatic-promotion/ }).click();
  await procedureCard.getByText('Automatically promoted under policy revision 1. Rollback target: revision 1.', { exact: true }).waitFor();
  await procedureCard.locator('summary').filter({ hasText: 'Evaluation: passed · 5 frozen cases' }).click();
  for (const c of fixture.evaluationPolicy.cases) await procedureCard.getByText(new RegExp(`${c.id} \\(${c.category}\\): passed`)).waitFor();
  assert.ok((await procedureCard.innerText()).includes(promoted.evaluations[0].candidateHash), 'immutable candidate digest is visible');
  assert.ok((await procedureCard.innerText()).includes(promoted.evaluations[0].sourceHash), 'immutable source digest is visible');
  await page.screenshot({ path: path.join(evidenceDir, 'evaluated-promotion-desktop.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await ellisSettings.locator('.bot-settings-page__content').evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'evaluation provenance fits mobile');
  await page.screenshot({ path: path.join(evidenceDir, 'evaluated-promotion-mobile.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 1440, height: 1000 });

  // An owner-provided changed expectation establishes a regression; make the
  // baseline incompatible as well, so native recheck must suspend, not roll back.
  await procedureCard.locator('summary').filter({ hasText: /^Automatic improvement policy/ }).click();
  const regressionPolicy = { ...fixture.evaluationPolicy, cases: fixture.evaluationPolicy.cases.map(c => c.id === 'urgent' ? { ...c, expected: 'standard', baselineExpected: 'priority' } : c) };
  await policyEditor.fill(JSON.stringify(regressionPolicy, null, 2));
  await procedureCard.getByRole('button', { name: 'Save standing policy', exact: true }).click();
  await until(async () => (await api(`/learning/skills/${fixture.evaluationSkill.id}/promotion-policy`)).standingPolicy.revision === 2, 'owner policy revision');
  await procedureCard.getByRole('button', { name: 'Check current procedure', exact: true }).click();
  await procedureCard.getByText('Procedure check: suspended.', { exact: true }).waitFor();
  const suspended = (await api(`/learning/skills/${fixture.evaluationSkill.id}`)).skill;
  assert.equal(suspended.lifecycle, 'suspended'); assert.equal(suspended.revision, 2, 'invalid rollback target cannot be restored');
  assert.doesNotMatch((await api(`/learning/bots/${fixture.ellis.id}/context`)).context, /Frozen report triage/, 'suspended procedure is absent from runtime retrieval');
  await procedureCard.getByRole('button', { name: 'Package resources and protections', exact: true }).click();
  await procedureCard.getByText(/Revision 2 · Suspended/).waitFor();
  await page.screenshot({ path: path.join(evidenceDir, 'suspended-procedure-desktop.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await ellisSettings.locator('.bot-settings-page__content').evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'suspension and policy controls fit mobile');
  await page.screenshot({ path: path.join(evidenceDir, 'suspended-procedure-mobile.png'), animations: 'disabled' });
  console.log('PASS browser owner policy, native five-case promotion, evaluation/provenance inspection and incompatible-baseline suspension');
  const usage = await api('/usage?range=30d');
  assert.ok(usage.byKind?.some(k => k.key === 'background_review' && k.requests > 0), 'background review usage is separately attributed');
  assert.deepEqual(errors, []);
  fs.writeFileSync(path.join(evidenceDir, 'result.json'), JSON.stringify({ status: 'passed', serverRoot, learningReviews: { staged: researchReview, approval: approvalReview }, evaluatedPromotion: promoted, suspension: { skillId: suspended.id, revision: suspended.revision, lifecycle: suspended.lifecycle, policyRevision: 2 }, checks: ['defaults and existing proposals', 'Bot overrides/reset', 'explicit refinement', 'package resources/pin/lock/project/account/revoke/archive/rollback', 'memory review/source links', 'internal audience', 'response loss/reload/idempotency', 'unknown reconciliation without send', 'permanent workers/dependencies/validated artifacts', 'unevaluated automatic prose stays pending', 'explicit same-scope correction and staged inference', 'owner approval and exact fresh-read receipts', 'owner-authored frozen policy through UI', 'real native five-case automatic promotion', 'visible evaluation cases/hashes/automatic actor/rollback provenance', 'current-policy regression suspends incompatible baseline', 'suspension excluded from runtime retrieval', 'background usage attribution', 'account isolation', 'desktop/mobile'], screenshots: fs.readdirSync(evidenceDir).filter(f => f.endsWith('.png')) }, null, 2));
  console.log('PASS native Hermes experience: real APIs/server, stable delivery recovery, review controls, account isolation, desktop/mobile.');
} catch (error) {
  const stateDb = new Database(env.DB_PATH, { readonly: true });
  try { fs.writeFileSync(path.join(evidenceDir, 'failure-state.json'), JSON.stringify({ reviews: stateDb.prepare('SELECT id,bot_id,reason,status,error,iterations,budget_input_tokens FROM knowledge_learning_reviews').all(), jobs: stateDb.prepare("SELECT bot_id,state,trigger FROM agent_jobs WHERE state IN ('queued','running')").all() }, null, 2)); } finally { stateDb.close(); }
  const page = browser?.contexts()[0]?.pages()[0];
  if (page) { await page.screenshot({ path: path.join(evidenceDir, 'failure.png') }).catch(() => {}); fs.writeFileSync(path.join(evidenceDir, 'failure.html'), await page.content()); }
  fs.writeFileSync(path.join(evidenceDir, 'server.log'), logs.join('')); console.error(logs.join('').slice(-7000)); throw error;
} finally { await browser?.close(); for (const child of children) child.kill(); await sleep(300); fs.rmSync(temp, { recursive: true, force: true }); }
