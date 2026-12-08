import fs from 'node:fs';
import path from 'node:path';
import { layoutServer } from './layout-fixture.mjs';

export const botPageRoutes = [
  ['chat', ''], ['flow', '/details/flow'], ['activity', '/details/activity'], ['tasks', '/details/tasks'],
  ['artifacts', '/details/files'], ['artifact-library', '/details/files/reports'],
  ['setup', '/details/setup'], ...['responsibilities', 'harness', 'files', 'history'].map(tab => [`setup-${tab}`, `/details/setup/${tab}`]),
  ...['general', 'skills', 'memories', 'routines', 'learning', 'analytics'].map(tab => [tab === 'general' ? 'settings' : `settings-${tab}`, `/settings/${tab}`]),
];
export async function botPageServer() {
  const server = await layoutServer({ root: path.resolve(process.env.BOT_PAGE_ROOT || '.'), allFlags: true });
  const { bots } = await fetch(`${server.api}/api/bots`, { headers: { Cookie: 'swarm_session=layout-test-token' } }).then(r => r.json());
  server.profiles = ['primary', 'setup', 'room'].map(kind => {
    const bot = bots.find(bot => kind === 'room' ? bot.kind === 'room' : kind === 'primary' ? bot.isPrimary : !bot.isPrimary && bot.kind !== 'room');
    if (!bot) throw new Error(`Missing ${kind} fixture bot`);
    return { ...bot, model: 'openai/gpt-4.1', label: kind === 'room' ? 'Project discussion' : kind === 'primary' ? 'Project coordination' : 'Research and project planning', onboarding: { status: kind === 'setup' ? 'pending' : 'active', revision: 1 }, profile: kind };
  });
  server.bots = server.profiles;
  server.profiles = [...server.profiles, ...['working', 'needs-you'].map(profile => ({ ...server.bots[0], profile }))];
  return server;
}
export async function botPageContext(browser, server, width, theme = 'light', bot = server.profiles[0]) {
  const context = await browser.newContext({ viewport: { width, height: width <= 760 ? 844 : 900 }, colorScheme: theme, reducedMotion: 'reduce', serviceWorkers: 'block' });
  await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
  await context.addInitScript(({ theme, id }) => {
    window.EventSource = class { constructor() { setTimeout(() => this.onopen?.(), 0); } close() {} };
    localStorage.setItem('swarm.theme', theme); localStorage.setItem('swarm.sidebarCollapsed', '0'); localStorage.setItem('swarm.selectedBot', id);
  }, { theme, id: bot.id });
  const flow = JSON.parse(fs.readFileSync(new URL('./flow/golden/empty.json', import.meta.url)));
  flow.botId = bot.id;
  const setup = {
    manifest: { format: 'swarm', version: 1, bot: { name: 'Coordinator', label: 'Coordinator', instructions: '' }, brief: {
      purpose: 'Keep project work on track.', responsibilities: ['Review progress and flag blockers.', 'Prepare a weekly summary.'], success_criteria: ['Clear updates with sources.'],
      action_boundaries: 'Ask before publishing.', out_of_scope: [], open_questions: [], workflows: [], shared_resources: [], handoff_notes: [], working_principles: [], communication_style: 'Keep updates short.',
    } }, computer: { status: 'ready', error: null }, onboarding: { status: bot.onboarding.status, revision: 1, confirmedAt: bot.profile === 'setup' ? null : 1, missing: [] }, files: { 'AGENTS.md': '# Responsibilities\n\nReview progress and prepare a weekly summary.' },
  };
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== server.base) return route.abort();
    const p = url.pathname;
    if (p === '/api/bots') return route.fulfill({ json: { bots: server.bots, live: ['working', 'needs-you'].includes(bot.profile) ? [{ botId: bot.id, isRunning: true, awaiting: bot.profile === 'needs-you' ? { reason: 'Review the next step.', since: 1 } : null, audience: 'user', revision: 1, activity: null, startedAt: 1 }] : [] } });
    if (p.endsWith('/rows')) return route.fulfill({ json: { generation: 1, rows: [], hasMore: false } });
    if (p === '/api/models') return route.fulfill({ json: { models: [{ id: 'openai/gpt-4.1', name: 'GPT 4.1', short: 'GPT 4.1', author: 'openai', vision: true }], provider: 'openrouter', billing: 'api', defaultModel: 'openai/gpt-4.1', favourites: [] } });
    if (p.endsWith('/setup')) return route.fulfill({ json: setup });
    if (p.endsWith('/flow')) return route.fulfill({ json: flow, headers: { 'X-Flow-Has-Runs': '1' } });
    if (p === '/api/deliverables/library') return route.fulfill({ json: { total: 19, artifacts: url.searchParams.get('offset') === '0' ? [{ id: 'layout-artifact', botId: bot.id, botName: bot.name, filename: 'weekly-summary.md', kind: 'file', size: 2048, createdAt: Date.now(), role: 'owner', memberCount: 0, commentCount: 0 }] : [] } });
    if (/\/bots\/[^/]+\/files$/.test(p)) return route.fulfill({ json: { status: 'ok', path: '', files: [{ name: 'Deliverables', isDir: true, size: 0, modifiedAt: Date.now() }] } });
    return route.continue();
  });
  return context;
}
export async function openBotPage(page, server, suffix, bot = server.profiles[0]) {
  const hash = `#bot/${bot.id}${suffix}`;
  if (page.url().startsWith(server.base + '/')) await page.evaluate(hash => { location.hash = hash; }, hash);
  else await page.goto(`${server.base}/${hash}`);
  await page.locator('.shell-header').waitFor();
  await page.locator(suffix.startsWith('/settings') ? '.pb-bot-settings' : suffix ? '.pb-details .layout-page' : '.chat__header').waitFor();
  // SPA navigation may reuse Setup while its route effect selects the new subtab.
  // Wait for that selected state before sending keyboard input to an overflow menu.
  const setupTab = suffix.match(/^\/details\/setup\/(responsibilities|harness|files|history)$/)?.[1];
  if (setupTab && await page.locator('.priority-nav [role=tablist]').count()) await page.locator(`.priority-nav__row [role=tab][aria-selected=true][id$="-${setupTab}"]`).waitFor();
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(200);
}
