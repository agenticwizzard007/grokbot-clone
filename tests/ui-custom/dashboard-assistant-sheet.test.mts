import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import type { DashboardGuideProposal, DashboardGuideTurnInput } from '../../server/src/ui-config/dashboard-guide.js';
import type { Dashboard } from '../../server/src/ui-config/schema.js';

const root = fileURLToPath(new URL('../..', import.meta.url));
const proposal: DashboardGuideProposal = {
  name: 'Campaign delivery',
  description: 'Review approved artwork and current work.',
  widgets: [{
    type: 'gallery', title: 'Approved artwork', span: 8, rows: 4, options: { botIds: ['lead'] },
  }, {
    type: 'list', title: 'Active work', span: 4, rows: 3, source: { id: 'tasks.list', params: { botIds: ['lead'], state: 'working' } },
    options: { limit: 5 },
  }],
  widgetReasons: [{ index: 0, reason: 'Put approved images first.' }],
};
const dashboard: Dashboard = {
  id: 'd_12345678', name: 'Campaign work', description: 'Track delivery.', icon: 'briefcase',
  context: { leadBotId: 'lead', botIds: ['lead'], goal: 'Track delivery.' },
  widgets: [{
    id: 'w_12345678', type: 'list', title: 'Active work', span: 6, rows: 3,
    source: { id: 'tasks.list', params: { botIds: ['lead'], state: 'working' } }, options: { limit: 5 },
  }],
};

let browser: Browser;
let script: string;
before(async () => {
  const bundle = await build({
    stdin: {
      contents: `
        import { useState } from 'react';
        import { createRoot } from 'react-dom/client';
        import { DashboardAssistantSheet } from './web/src/dashboards/DashboardAssistantSheet';
        import { useStore } from './web/src/store';

        const dashboard = ${JSON.stringify(dashboard)};
        const proposal = ${JSON.stringify(proposal)};
        const mode = new URLSearchParams(location.search).get('mode');
        if (mode === 'empty') { dashboard.widgets = []; delete proposal.description; }
        if (mode === 'unsupported') dashboard.widgets = [{ id: 'w_12345678', type: 'shortcuts', span: 4, rows: 2, options: { items: [{ label: 'Tasks', target: 'tasks' }] } }];
        useStore.setState({ bots: [{ id: 'lead', name: 'Campaign agent' }] });
        window.guideRequests = [];
        window.guideAborts = [];
        window.applied = [];
        window.fetch = async (url, options) => {
          if (url !== '/api/ui/dashboard-guide/turn') throw new Error('Unexpected request to ' + url);
          const attempt = window.guideRequests.push(JSON.parse(options.body));
          if (mode === 'pending') return new Promise((_, reject) => {
            options.signal.addEventListener('abort', () => { window.guideAborts.push(attempt); reject(options.signal.reason); }, { once: true });
          });
          if (mode === 'normal' && attempt === 1) return Response.json({
            requestId: 'ask', status: 'clarification', message: 'I can update the existing layout.',
            questions: [{ id: 'priorities', prompt: 'Which work should come first?', options: ['Artwork', 'Tasks'] }], limitations: [],
          });
          return Response.json({ requestId: 'plan', status: 'proposal', message: 'Here is the revised layout.',
            questions: [], limitations: ['Gallery uses saved images.'], proposal });
        };
        function Harness() {
          const [open, setOpen] = useState(true), [error, setError] = useState('');
          return open ? <DashboardAssistantSheet dashboard={dashboard} leadBotId="lead" botIds={['lead']} close={() => setOpen(false)} error={error}
            apply={async draft => {
              const attempt = window.applied.push(draft);
              if (mode === 'normal' && attempt === 1) { setError('The dashboard layout could not be saved.'); return false; }
              return true;
            }} /> : <p>Assistant closed.</p>;
        }
        createRoot(document.getElementById('root')).render(<Harness />);
      `,
      resolveDir: root, loader: 'tsx',
    },
    tsconfig: path.join(root, 'web/tsconfig.json'), outfile: 'assistant-harness.js', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env.DEV': 'false' },
    loader: { '.css': 'empty' }, bundle: true, write: false,
  });
  script = bundle.outputFiles[0].text;
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome', args: ['--no-sandbox'] });
});
after(async () => { await browser?.close(); });

async function open(mode: 'normal' | 'empty' | 'unsupported' | 'pending'): Promise<Page> {
  const page = await browser.newPage();
  page.setDefaultTimeout(5_000);
  await page.route('http://assistant.test/**', route => route.fulfill({ contentType: 'text/html', body: '<main id="root"></main>' }));
  await page.goto(`http://assistant.test/?mode=${mode}`);
  await page.addScriptTag({ content: script });
  await page.getByRole('dialog', { name: 'Customize dashboard', exact: true }).waitFor();
  return page;
}

const pageState = (page: Page) => page.evaluate(() => {
  const state = window as unknown as { guideRequests: DashboardGuideTurnInput[]; guideAborts: number[]; applied: DashboardGuideProposal[] };
  return { requests: state.guideRequests, aborts: state.guideAborts, applied: state.applied };
});

test('existing layout starts the conversation and a reviewed proposal applies only on confirmation', async () => {
  const page = await open('normal');
  try {
    await page.getByRole('heading', { name: 'Plan with Campaign agent', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Artwork', exact: true }).waitFor();
    const initial = await pageState(page);
    const { id: _id, ...originalWidget } = dashboard.widgets[0];
    assert.equal(initial.requests[0].goal, dashboard.context?.goal);
    assert.deepEqual(initial.requests[0].botIds, ['lead']);
    assert.deepEqual(initial.requests[0].proposal, {
      name: dashboard.name, description: dashboard.description, widgets: [originalWidget],
    });
    assert.deepEqual(initial.applied, []);

    await page.getByRole('button', { name: 'Review dashboard', exact: true }).click();
    await page.getByRole('heading', { name: 'Current layout', exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Apply changes', exact: true }).count(), 0);
    await page.getByRole('button', { name: 'Back to conversation', exact: true }).click();

    await page.getByRole('button', { name: 'Artwork', exact: true }).click();
    await page.getByRole('button', { name: 'Send answers', exact: true }).click();
    await page.getByText('Here is the revised layout.').waitFor();
    await page.getByRole('button', { name: 'Review dashboard', exact: true }).click();
    await page.getByRole('heading', { name: 'Review changes', exact: true }).waitFor();
    await page.getByText(proposal.name, { exact: true }).waitFor();
    await page.getByText(proposal.description!, { exact: true }).waitFor();
    await page.getByText('1 current widget will be removed or replaced.', { exact: true }).waitFor();
    const widgets = await page.getByRole('list', { name: 'Proposed widgets' }).getByRole('listitem').allTextContents();
    assert.equal(widgets.length, 2);
    assert.match(widgets[0], /Approved artwork.*8 columns × 4 rows.*Put approved images first\./s);
    assert.match(widgets[1], /Active work.*4 columns × 3 rows/s);
    await page.getByText('Gallery uses saved images.', { exact: true }).waitFor();
    assert.deepEqual((await pageState(page)).applied, []);

    await page.getByRole('button', { name: 'Apply changes', exact: true }).click();
    await page.getByRole('alert').getByText('The dashboard layout could not be saved.').waitFor();
    assert.deepEqual((await pageState(page)).applied, [proposal]);
    await page.getByRole('button', { name: 'Apply changes', exact: true }).click();
    await page.getByText('Assistant closed.').waitFor();
    assert.deepEqual((await pageState(page)).applied, [proposal, proposal]);
  } finally { await page.close(); }
});

test('an unsupported saved widget is explained and never sent to the guide', async () => {
  const page = await open('unsupported');
  try {
    await page.getByRole('alert').getByText(/shortcut widgets are edited manually/).waitFor();
    assert.deepEqual((await pageState(page)).requests, []);
    await page.getByRole('button', { name: 'Close assistant', exact: true }).click();
    await page.getByText('Assistant closed.').waitFor();
  } finally { await page.close(); }
});

test('an empty existing dashboard plans widgets and applies the proposal to its parent', async () => {
  const page = await open('empty');
  try {
    await page.getByText('Here is the revised layout.').waitFor();
    assert.equal((await pageState(page)).requests[0].proposal, undefined);
    await page.getByRole('button', { name: 'Review dashboard', exact: true }).click();
    await page.getByText(dashboard.description!, { exact: true }).waitFor();
    await page.getByText('0 current widgets will be removed or replaced.', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Apply changes', exact: true }).click();
    await page.getByText('Assistant closed.').waitFor();
    assert.deepEqual((await pageState(page)).applied, [{ ...proposal, description: dashboard.description }]);
  } finally { await page.close(); }
});

test('stopping and closing abort the active guide request while retry preserves the dashboard draft', async () => {
  const page = await open('pending');
  try {
    await page.getByRole('button', { name: 'Stop', exact: true }).click();
    await page.getByRole('alert').getByText(/Planning stopped/).waitFor();
    assert.deepEqual((await pageState(page)).aborts, [1]);
    await page.getByRole('button', { name: 'Retry last message', exact: true }).click();
    await page.getByRole('button', { name: 'Stop', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByText('Assistant closed.').waitFor();
    const state = await pageState(page);
    assert.deepEqual(state.aborts, [1, 2]);
    assert.deepEqual(state.requests[1], state.requests[0]);
    assert.deepEqual(state.applied, []);
  } finally { await page.close(); }
});
