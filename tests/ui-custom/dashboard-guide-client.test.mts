import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import type { DashboardGuideTurnInput, DashboardGuideTurnResponse } from '../../server/src/ui-config/dashboard-guide.js';
import { requestDashboardGuide } from '../../web/src/dashboards/guide-api.js';

const root = fileURLToPath(new URL('../..', import.meta.url));
const baseTurn: DashboardGuideTurnInput = { leadBotId: 'lead', botIds: ['lead'], goal: 'Plan a campaign dashboard', messages: [] };

test('guide stream parses progress and the terminal result when both CRLF boundaries are split', async t => {
  const response: DashboardGuideTurnResponse = {
    requestId: 'turn-1', status: 'clarification', message: 'What should the dashboard show?',
    questions: [{ id: 'scope', prompt: 'Which campaign?' }], limitations: [],
  };
  const progressFrame = 'data: ' + JSON.stringify({ type: 'progress', message: 'Reading your goal.' });
  const resultFrame = 'data: ' + JSON.stringify({ type: 'result', response });
  const encoder = new TextEncoder();
  let cancelled = false;
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(controller) {
      for (const chunk of [': heartbeat\r\n\r\n', progressFrame + '\r', '\n\r', '\n', resultFrame + '\r', '\n\r', '\n']) {
        controller.enqueue(encoder.encode(chunk));
      }
    },
    cancel() { cancelled = true; },
  }), { headers: { 'Content-Type': 'text/event-stream' } }));

  const progress: string[] = [];
  const actual = await requestDashboardGuide(baseTurn, new AbortController().signal, item => progress.push(item));
  assert.deepEqual(actual, response);
  assert.deepEqual(progress, ['Reading your goal.']);
  assert.equal(cancelled, true);
});

test('all three clarification answers survive retry and the proposal retains its original explanation', { timeout: 20_000 }, async () => {
  const prompts = ['A', 'B', 'C'].map((letter, index) => ({ id: `question-${index}`, prompt: letter.repeat(279) + '?' }));
  const clarification: DashboardGuideTurnResponse = {
    requestId: 'ask', status: 'clarification', message: 'I have three questions.', questions: prompts, limitations: [],
  };
  const proposal: DashboardGuideTurnResponse = {
    requestId: 'plan', status: 'proposal', message: 'This layout puts artwork first.',
    questions: [], limitations: ['The gallery uses saved artwork.'],
    proposal: { name: 'Campaign dashboard', widgets: [{ type: 'gallery', span: 12, rows: 4, options: { botIds: ['lead'] } }] },
  };
  const later: DashboardGuideTurnResponse = {
    requestId: 'follow-up', status: 'clarification', message: 'I need more context for a timeline.',
    questions: [{ id: 'timeline', prompt: 'Which date window?' }], limitations: ['No date window was selected.'],
  };
  const bundle = await build({
    stdin: {
      contents: `
        import { useState } from 'react';
        import { createRoot } from 'react-dom/client';
        import { DashboardGuidePanel } from './web/src/dashboards/DashboardGuidePanel';
        const [initial, proposal, later] = ${JSON.stringify([clarification, proposal, later])};
        window.guideRequests = [];
        window.fetch = async (_url, options) => {
          const count = window.guideRequests.push(JSON.parse(options.body));
          if (count === 1) return Response.json({ message: 'Please retry this turn.' }, { status: 503 });
          return Response.json(count === 2 ? proposal : later);
        };
        function Harness() {
          const [value, change] = useState({
            messages: Array.from({ length: 16 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', content: 'Earlier message ' + index })),
            response: initial,
          });
          return <DashboardGuidePanel leadBotId="lead" botIds={['lead']} leadName="Guide" goal="Plan a campaign dashboard"
            value={value} change={change} review={(draft, explanation) => { window.guideReview = { draft, explanation }; }}
            busyChange={() => {}} />;
        }
        createRoot(document.getElementById('root')).render(<Harness />);
      `, resolveDir: root, loader: 'tsx',
    },
    tsconfig: path.join(root, 'web/tsconfig.json'), outfile: 'guide-harness.js', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' }, bundle: true, write: false,
  });
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    await page.setContent('<div id="root"></div>');
    await page.addScriptTag({ content: bundle.outputFiles[0].text });

    const answers = ['x', 'y', 'z'].map(letter => letter.repeat(400));
    for (const [index, question] of prompts.entries()) {
      await page.getByRole('textbox', { name: `Answer: ${question.prompt}`, exact: true }).fill(answers[index]);
    }
    await page.getByRole('button', { name: 'Send answers', exact: true }).click();
    await page.getByRole('alert').getByText('Please retry this turn.').waitFor();
    await page.getByRole('button', { name: 'Retry last message', exact: true }).click();
    await page.getByRole('button', { name: 'Review dashboard', exact: true }).waitFor();

    const [initial, retry] = await page.evaluate(() => (window as unknown as { guideRequests: DashboardGuideTurnInput[] }).guideRequests);
    assert.equal(initial.messages.length, 16);
    assert.deepEqual(initial.messages.slice(-3), prompts.map((question, index) => ({
      role: 'user', content: `${question.prompt}\n${answers[index]}`,
    })));
    assert.deepEqual(retry, initial);

    await page.getByRole('textbox', { name: 'Message dashboard agent', exact: true }).fill('Could we add a timeline?');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await page.getByRole('textbox', { name: 'Answer: Which date window?', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Review dashboard', exact: true }).click();
    const reviewed = await page.evaluate(() => (window as unknown as { guideReview: unknown }).guideReview);
    assert.deepEqual(reviewed, { draft: proposal.proposal, explanation: proposal });
  } finally { await browser.close(); }
});
