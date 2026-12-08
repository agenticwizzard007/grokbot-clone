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
  return layoutServer({ root: path.resolve(process.env.BOT_PAGE_ROOT || '.'), allFlags: true });
}
export async function botPageContext(browser, server, width, theme = 'light') {
  const context = await browser.newContext({ viewport: { width, height: width <= 760 ? 844 : 900 }, colorScheme: theme, reducedMotion: 'reduce', serviceWorkers: 'block' });
  await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
  await context.addInitScript(({ theme, id }) => {
    window.EventSource = class { constructor() { setTimeout(() => this.onopen?.(), 0); } close() {} };
    localStorage.setItem('swarm.theme', theme); localStorage.setItem('swarm.sidebarCollapsed', '0'); localStorage.setItem('swarm.selectedBot', id);
  }, { theme, id: server.fixture.bot.id });
  const flow = JSON.parse(fs.readFileSync(new URL('./flow/golden/empty.json', import.meta.url)));
  flow.botId = server.fixture.bot.id;
  const setup = {
    manifest: { format: 'swarm', version: 1, bot: { name: 'Coordinator', label: 'Coordinator', instructions: '' }, brief: {
      purpose: 'Keep project work on track.', responsibilities: ['Review progress and flag blockers.', 'Prepare a weekly summary.'], success_criteria: ['Clear updates with sources.'],
      action_boundaries: 'Ask before publishing.', out_of_scope: [], open_questions: [], workflows: [], shared_resources: [], handoff_notes: [], working_principles: [], communication_style: 'Keep updates short.',
    } }, computer: { status: 'ready', error: null }, onboarding: { status: 'active', revision: 1, confirmedAt: 1, missing: [] }, files: { 'AGENTS.md': '# Responsibilities\n\nReview progress and prepare a weekly summary.' },
  };
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== server.base) return route.abort();
    const p = url.pathname;
    if (p.endsWith('/rows')) return route.fulfill({ json: { generation: 1, rows: [], hasMore: false } });
    if (p === '/api/models') return route.fulfill({ json: { models: [{ id: 'openai/gpt-4.1', name: 'GPT 4.1', short: 'GPT 4.1', author: 'openai', vision: true }], provider: 'openrouter', billing: 'api', defaultModel: 'openai/gpt-4.1', favourites: [] } });
    if (p.endsWith('/setup')) return route.fulfill({ json: setup });
    if (p.endsWith('/flow')) return route.fulfill({ json: flow, headers: { 'X-Flow-Has-Runs': '1' } });
    if (p === '/api/deliverables/library') return route.fulfill({ json: { total: 19, artifacts: url.searchParams.get('offset') === '0' ? [{ id: 'layout-artifact', botId: server.fixture.bot.id, botName: 'Coordinator', filename: 'weekly-summary.md', kind: 'file', size: 2048, createdAt: Date.now(), role: 'owner', memberCount: 0, commentCount: 0 }] : [] } });
    if (/\/bots\/[^/]+\/files$/.test(p)) return route.fulfill({ json: { status: 'ok', path: '', files: [{ name: 'Deliverables', isDir: true, size: 0, modifiedAt: Date.now() }] } });
    return route.continue();
  });
  return context;
}
export async function openBotPage(page, server, suffix) {
  await page.goto(`${server.base}/#bot/${server.fixture.bot.id}${suffix}`);
  await page.locator('.shell-header').waitFor();
  await page.locator(suffix.startsWith('/settings') ? '.pb-bot-settings' : suffix ? '.pb-details .layout-page' : '.chat__header').waitFor();
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(600);
}
