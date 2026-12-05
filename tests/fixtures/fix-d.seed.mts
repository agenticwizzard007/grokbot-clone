// FIX-D: one local account with a long chat (run logs, cards, images, code blocks, tables),
// a long named Bot and a workflow map with long step labels. No live account, provider or network.
// Rows are written the way the agent loop writes them.
import fs from 'node:fs';
import path from 'node:path';
const { db } = await import('../../server/src/db.js');
const { createBot } = await import('../../server/src/bots.js');
const { appendRow } = await import('../../server/src/store.js');
const { recordArtifact } = await import('../../server/src/deliverables/artifacts.js');
const { savedFileFor } = await import('../../server/src/deliverables/saved-files.js');
const { botSlug, workHash } = await import('../../server/src/lib/user-routes.js');

const images = path.resolve('tests/fixtures/inline-images');
const now = Date.now() - 3600_000;
const userId = 'fixd-owner';
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(userId, 'fixd@example.test', 'Test account', now);
db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES(session_hash(?),?,?,?)').run('fixd-token', userId, now, Date.now() + 3600_000);
const coordinator = createBot(userId, { name: 'Coordinator', isPrimary: true, avatarShape: 'bird-flock', avatarColor: 'blue' });
// Workflow map with long step labels (Tasks > Agent workflow and the Bot's Tasks page).
const workflow = {
  name: 'Weekly brand banner production for every regional launch campaign',
  trigger: 'A regional marketing lead posts a new campaign brief in the shared launch channel',
  steps: [
    'Collect the approved brand colors, fonts, logos and legal copy for the region from the brand library',
    'Draft three banner variants per placement size and check contrast and safe areas',
    'Send the variants for review and wait for approval from the regional lead',
  ],
  output: 'Approved banners saved to the campaign folder and a summary posted back to the launch channel',
};
(await import('../../server/src/agent/subagents.js')).initSubagents();
(await import('../../server/src/agent/rooms.js')).initRooms();
const { createTeammate } = await import('../../server/src/agent/teammates.js');
const { computers } = await import('../../server/src/computers/index.js');
computers.screen = async () => { throw new Error('Fixture computer pending'); };
const ask = appendRow(coordinator.id, 'message', { type: 'message', role: 'user', text: 'Prepare a Brand Banner Studio that produces campaign banners. No external actions.' });
const made = await createTeammate({ creation_request_id: 'fixd-studio', name: 'Brand Banner Studio', purpose: 'Produce campaign banners for regional launches', responsibilities: ['Produce banner variants for every campaign'], out_of_scope: ['Publishing ads'], success_criteria: ['Approved banners for every placement'], context_summary: 'Campaign briefs arrive in this chat.', action_boundaries: 'Draft in chat. Ask before sending anything outside.', handoff_notes: ['Report to the primary Bot'], workflows: [workflow], instructions: 'Be brief.', source_message_seqs: [ask.seq] }, { userId, botId: coordinator.id, depth: 0, enqueueBotMessage: () => { throw new Error('No operational work during setup'); } } as never);
const studio = JSON.parse(made.output as string).bot as { id: string; name: string };
// Created after the Studio, so Tasks opens on the Studio's workflow map.
const qa = createBot(userId, { name: 'QA Test Bot', avatarShape: 'bird-solo', avatarColor: 'green' });

let call = 0;
function job(botId: string) {
  const id = `job-fixd-${++call}`;
  db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at,finished_at) VALUES(?,?,?,'{}','completed',?,?)").run(id, userId, botId, now, now);
  return id;
}
function steps(botId: string, jobId: string, labels: string[]) {
  labels.forEach((label, i) => appendRow(botId, 'tool-call', { type: 'tool-call', callId: `c-${jobId}-${i}`, name: i % 2 ? 'web_search' : 'browser_navigate', label, status: 'done', startedAt: now, completedAt: now + 900 + i * 300, summary: `Done: ${label}`, jobId }));
}
function image(botId: string, jobId: string, name: string, fixture: string) {
  const content = fs.readFileSync(path.join(images, fixture));
  const artifact = recordArtifact({ userId, botId, jobId, filename: name, content });
  const href = workHash({ tab: 'Reports', botSlug: botSlug(db.prepare('SELECT * FROM bots WHERE id=?').get(botId) as any) });
  appendRow(botId, 'tool-call', { type: 'tool-call', callId: `img-${jobId}-${name}`, name: 'download_file', label: 'Downloading a file', status: 'done', startedAt: now, completedAt: now + 1200, summary: `Saved ${name}`, savedFile: savedFileFor(artifact, content, href), jobId });
}
const code = '```ts\nexport function total(items: { price: number; qty: number }[]) {\n  return items.reduce((sum, item) => sum + item.price * item.qty, 0);\n}\n```';
const table = '| Region | Q3 | Q4 |\n| --- | --- | --- |\n| North | 120 | 140 |\n| South | 98 | 131 |\n| West | 77 | 102 |';

function longChat(bot: { id: string; name: string }, rounds: number) {
  for (let round = 0; round < rounds; round++) {
    const jobId = job(bot.id);
    appendRow(bot.id, 'message', { type: 'message', role: 'user', text: `Round ${round + 1}: check the launch plan, compare last quarter, and share what changed.` });
    steps(bot.id, jobId, ['Opening the launch plan', 'Searching last quarter results', 'Reading the revenue sheet', 'Comparing regions'].slice(0, 2 + (round % 3)));
    if (round % 4 === 1) image(bot.id, jobId, `chart-${round}.png`, 'hero.png');
    if (round % 4 === 3) image(bot.id, jobId, `banner-${round}.jpg`, 'banner-02.jpg');
    const body = [
      `Here is the summary for round ${round + 1}. The plan is on track and two regions improved.`,
      round % 3 === 0 ? code : '',
      round % 3 === 1 ? table : '',
      '- North grew 17 percent\n- South grew 34 percent\n- West grew 32 percent',
      round % 5 === 2 ? 'Please [sign in on my screen](https://swarm-team-app.fly.dev/?screen=' + bot.id + ') so I can continue' : '',
    ].filter(Boolean).join('\n\n');
    appendRow(bot.id, 'message', { type: 'message', role: 'assistant', text: body, jobId });
    if (round % 6 === 4) appendRow(bot.id, 'card', { type: 'card', card: 'question', question: 'Which region should the next report cover first?', options: ['North', 'South', 'West'], status: 'answered', answer: 'North', jobId });
    if (round % 6 === 5) appendRow(bot.id, 'card', { type: 'card', card: 'draft', channel: 'email', to: 'team@example.test', subject: 'Launch update', text: 'Hi team,\n\nThe launch plan is on track. North and South improved this quarter.\n\nThanks', status: 'sent', jobId } as never);
  }
}
longChat(coordinator, 18);
longChat(qa, 14);
longChat(studio, 4);

fs.writeFileSync(process.env.PHONE_QA_FIXTURE_FILE!, JSON.stringify({ userId, coordinator, qa, studio, workflow, slugs: Object.fromEntries([coordinator, qa, studio].map(bot => [bot.id, botSlug(bot)])) }));
// tests/fixtures/fix-e.seed.mts adds rows on top of this account before closing.
if (!process.env.FIXD_KEEP_OPEN) db.close();
