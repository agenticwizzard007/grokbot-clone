// Demo account for the iPhone App Store screenshots (scripts/apple-screenshot-server.mjs).
// Local SQLite only: invented names and content, no real user data, no provider, app or
// messaging credentials. Rows are written the way the agent loop writes them.
import fs from 'node:fs';
const { db } = await import('../../server/src/db.js');
(await import('../../server/src/agent/rooms.js')).initRooms();
const { createBot } = await import('../../server/src/bots.js');
const { appendRow, getBotRow } = await import('../../server/src/store.js');
const { botSlug } = await import('../../server/src/lib/user-routes.js');

const now = Date.now(), userId = 'ios-demo-owner', session = 'ios-demo-session';
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(userId, 'demo@example.test', 'Alex Demo', now - 14 * 86400_000);
await import('../../server/src/accounts.js');
db.prepare('UPDATE users SET onboarded_at=? WHERE id=?').run(now - 14 * 86400_000, userId);
db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES(session_hash(?),?,?,?)').run(session, userId, now, now + 6 * 3600_000);

const active = (id: string) => db.prepare("UPDATE bot_setups SET onboarding_status='active' WHERE bot_id=?").run(id);
const coordinator = createBot(userId, { name: 'Coordinator', isPrimary: true, avatarShape: 'bird-flock', avatarColor: 'blue' });
const research = createBot(userId, { name: 'Research', avatarShape: 'bird-solo', avatarColor: 'green' });
const writer = createBot(userId, { name: 'Writer', avatarShape: 'bird-solo', avatarColor: 'orange' });
const ops = createBot(userId, { name: 'Operations', avatarShape: 'bird-flock', avatarColor: 'violet' });
for (const bot of [coordinator, research, writer, ops]) active(bot.id);

// A chat with tool calls, like a real agent run. No stored artifact: the server's file store
// uses Linux /proc paths, and this fixture also runs on the macOS CI runner.
const t = now - 20 * 60_000;
appendRow(coordinator.id, 'message', { type: 'message', role: 'user', text: 'Pull last week\'s signups from the dashboard for the Monday update.' });
appendRow(coordinator.id, 'tool-call', { type: 'tool-call', callId: 'demo_nav', name: 'browser_navigate', label: 'Using the browser', status: 'done', args: { url: 'https://dashboard.example.com/signups' }, startedAt: t, completedAt: t + 2400, summary: 'Opened the signups dashboard' });
appendRow(coordinator.id, 'tool-call', { type: 'tool-call', callId: 'demo_py', name: 'shell', label: 'Running commands', status: 'done', args: { command: 'python3 signups.py --week 48' }, startedAt: t + 2600, completedAt: t + 4800, summary: 'exit 0' });
appendRow(coordinator.id, 'tool-call', { type: 'tool-call', callId: 'demo_doc', name: 'write_file', label: 'Writing a file', status: 'done', args: { path: 'monday_update.md' }, startedAt: t + 5000, completedAt: t + 5400, summary: 'Saved monday_update.md' });
appendRow(coordinator.id, 'message', { type: 'message', role: 'assistant', text: [
  'Here are last week\'s signups. Thursday was the busiest day, and the week is up 18% on the one before. I added them to the Monday update draft.',
  '',
  '| Day | Signups |',
  '| --- | --- |',
  '| Monday | 42 |',
  '| Tuesday | 58 |',
  '| Wednesday | 51 |',
  '| Thursday | 73 |',
  '| Friday | 66 |',
].join('\n') });
appendRow(coordinator.id, 'message', { type: 'message', role: 'user', text: 'Great. Ask Research for the competitor pricing summary too.' });
appendRow(coordinator.id, 'message', { type: 'message', role: 'assistant', text: 'Done. Research is collecting the pricing pages now and will post a summary here within the hour.' });

appendRow(research.id, 'message', { type: 'message', role: 'user', text: 'Summarize the pricing pages of our three main competitors.' });
// The tool call screenshot: a short chat whose run log the UI test opens.
const step = (callId: string, name: string, label: string, args: object, at: number, summary: string) =>
  appendRow(research.id, 'tool-call', { type: 'tool-call', callId, name, label, status: 'done', args, startedAt: t + at, completedAt: t + at + 1800, summary });
step('demo_search', 'web_search', 'Searching the web', { query: 'team plan pricing per seat' }, 60_000, 'Found 3 pricing pages');
step('demo_open1', 'browser_navigate', 'Using the browser', { url: 'https://northwind.example.com/pricing' }, 62_000, 'Opened northwind.example.com/pricing');
step('demo_open2', 'browser_navigate', 'Using the browser', { url: 'https://contoso.example.com/pricing' }, 64_000, 'Opened contoso.example.com/pricing');
step('demo_open3', 'browser_navigate', 'Using the browser', { url: 'https://fabrikam.example.com/plans' }, 66_000, 'Opened fabrikam.example.com/plans');
step('demo_table', 'shell', 'Running commands', { command: 'python3 compare_pricing.py' }, 68_000, 'exit 0');
appendRow(research.id, 'message', { type: 'message', role: 'assistant', text: 'All three moved to per seat pricing this quarter. The middle tier averages $18 per seat per month, and every plan now includes single sign on.' });
appendRow(writer.id, 'message', { type: 'message', role: 'user', text: 'Draft the Monday update for the team.' });
appendRow(writer.id, 'message', { type: 'message', role: 'assistant', text: 'Draft ready: signups up 18%, pricing review in progress, launch checklist on track.' });

// Jobs and tasks.
const task = db.prepare('INSERT INTO tasks(id,bot_id,title,state,note,created_at,updated_at) VALUES(?,?,?,?,?,?,?)');
task.run('task_demoReview', coordinator.id, 'Review the Monday update before it goes to the team', 'needs_input', 'Confirm the signup numbers', now - 3600_000, now - 600_000);
task.run('task_demoPricing', research.id, 'Collect competitor pricing pages', 'working', 'Reading the third pricing page', now - 1800_000, now - 120_000);
task.run('task_demoChecklist', ops.id, 'Update the launch checklist', 'done', 'All items checked', now - 7200_000, now - 5400_000);
const routine = db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES(?,?,?,?,?,?,?,?)');
routine.run('rt_demoMonday', coordinator.id, 'Monday team update', 'Prepare the Monday team update', '0 9 * * 1', 'UTC', 1, now - 7 * 86400_000);
routine.run('rt_demoInbox', ops.id, 'Daily inbox triage', 'Sort and summarize new support email', '0 8 * * *', 'UTC', 1, now - 7 * 86400_000);
const job = db.prepare('INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at,started_at,finished_at) VALUES(?,?,?,?,?,?,?,?)');
job.run('job_demo1', userId, coordinator.id, JSON.stringify({ type: 'user', text: 'Chart last week\'s signups' }), 'completed', t, t, t + 6000);
job.run('job_demo2', userId, research.id, JSON.stringify({ type: 'user', text: 'Summarize competitor pricing' }), 'running', now - 120_000, now - 110_000, null);

// Two weeks of usage.
const usage = db.prepare("INSERT INTO usage_events(user_id,bot_id,kind,provider,model,input_tokens,output_tokens,cost_usd,cost_source,created_at,key_kind) VALUES(?,?,?,?,?,?,?,?,?,?,'native')");
[coordinator, research, writer, ops].forEach((bot, i) => {
  for (let day = 0; day < 14; day++) usage.run(userId, bot.id, 'chat', 'direct', 'demo-model', 4000 + ((day * 37 + i * 11) % 9) * 900, 600 + ((day * 13 + i) % 7) * 120, 0.04 + ((day + i) % 5) * 0.02, 'provider', now - day * 86400_000);
});

fs.writeFileSync(process.env.PHONE_QA_FIXTURE_FILE!, JSON.stringify({ userId, session, chat: `bot/${botSlug(getBotRow(coordinator.id)!)}`, toolChat: `bot/${botSlug(getBotRow(research.id)!)}` }));
db.close();
