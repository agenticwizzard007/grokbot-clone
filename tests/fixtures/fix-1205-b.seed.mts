// Local fixture for fix 1205-b: a Bot that showed a chart from its computer with show_image and took a computer
// screenshot, as the agent loop persists them. No live account, credentials or network.
import fs from 'node:fs';
import path from 'node:path';
const { db } = await import('../../server/src/db.js');
const { initRooms } = await import('../../server/src/agent/rooms.js');
initRooms();
const { createBot } = await import('../../server/src/bots.js');
const { appendRow, getBotRow } = await import('../../server/src/store.js');
const { recordArtifact } = await import('../../server/src/deliverables/artifacts.js');
const { savedFileFor } = await import('../../server/src/deliverables/saved-files.js');
const { recordToolResult } = await import('../../server/src/activity/events.js');
const { botSlug, workHash } = await import('../../server/src/lib/user-routes.js');
const now = Date.now(), userId = 'fixb-owner';
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(userId, 'fixb@example.test', 'Test account', now);
await import('../../server/src/accounts.js');
db.prepare('UPDATE users SET onboarded_at=? WHERE id=?').run(now, userId);
db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES(session_hash(?),?,?,?)').run('fixb-test-token', userId, now, now + 3600_000);
const bot = createBot(userId, { name: 'Operator', isPrimary: true, avatarShape: 'bird-flock', avatarColor: 'blue' });
db.prepare("UPDATE bot_setups SET onboarding_status='active' WHERE bot_id=?").run(bot.id);
const dir = path.resolve('tests/fixtures/fix-1205-b');
const href = workHash({ tab: 'Reports', botSlug: botSlug(getBotRow(bot.id)!) });
const save = (filename: string, file: string) => {
  const content = fs.readFileSync(path.join(dir, file));
  return savedFileFor(recordArtifact({ userId, botId: bot.id, filename, content, mimeType: 'image/png' }), content, href);
};
const t = Date.now() - 60_000;

appendRow(bot.id, 'message', { type: 'message', role: 'user', text: 'Make a bar chart of our weekly signups and show it here.' });
appendRow(bot.id, 'tool-call', { type: 'tool-call', callId: 'call_py', name: 'shell', label: 'Running commands', status: 'done', args: { command: 'python3 chart.py' }, startedAt: t, completedAt: t + 2000, summary: 'exit 0' });
const chart = save('bar_chart.png', 'bar_chart.png');
const shown = appendRow(bot.id, 'tool-call', { type: 'tool-call', callId: 'call_show', name: 'show_image', label: 'Showing an image', status: 'done', args: { path: 'bar_chart.png' }, startedAt: t + 2100, completedAt: t + 2600, summary: 'Showed bar_chart.png', savedFile: chart });
recordToolResult(userId, bot.id, getBotRow(bot.id).generation, shown.seq, 'bar_chart.png (320x220) is now shown inline in the chat, with download and full size view.', chart);
appendRow(bot.id, 'message', { type: 'message', role: 'assistant', text: 'Here is the weekly signups chart. Thursday was the busiest day with 73 signups.' });

appendRow(bot.id, 'message', { type: 'message', role: 'user', text: 'Open example.com and take a screenshot of your computer screen.' });
appendRow(bot.id, 'tool-call', { type: 'tool-call', callId: 'call_nav', name: 'browser_navigate', label: 'Using the browser', status: 'done', args: { url: 'https://example.com' }, startedAt: t + 10_000, completedAt: t + 12_000, summary: 'Opened https://example.com' });
const screen = save('screenshot-2026-12-05-101500.png', 'screen.png');
const shot = appendRow(bot.id, 'tool-call', { type: 'tool-call', callId: 'call_shot', name: 'computer_screenshot', label: 'Looking at the screen', status: 'done', args: {}, startedAt: t + 12_100, completedAt: t + 12_600, summary: 'Current screen.', savedFile: screen });
recordToolResult(userId, bot.id, getBotRow(bot.id).generation, shot.seq, [
  { type: 'input_text', text: 'Current screen. Screen is 1280x720px. This screenshot is shown inline in the chat.' },
  { type: 'input_image', image_url: `data:image/png;base64,${fs.readFileSync(path.join(dir, 'screen.png')).toString('base64')}`, detail: 'high' },
], screen);
appendRow(bot.id, 'message', { type: 'message', role: 'assistant', text: 'Here is my screen with example.com open in Chrome.' });

// A second Bot already waiting on a takeover card: the card carries Take over, so the chat shows no second control.
const signer = createBot(userId, { name: 'Signer', avatarShape: 'bird-flock', avatarColor: 'green' });
db.prepare("UPDATE bot_setups SET onboarding_status='active' WHERE bot_id=?").run(signer.id);
appendRow(signer.id, 'message', { type: 'message', role: 'user', text: 'Download the report from the reports site.' });
appendRow(signer.id, 'card', { type: 'card', card: 'takeover', botId: signer.id, reason: 'Please sign in to the reports site on my screen.', status: 'waiting' });

fs.writeFileSync(process.env.PHONE_QA_FIXTURE_FILE!, JSON.stringify({ userId, bot, signer, chart: chart.artifactId, screen: screen.artifactId }));
db.close();
