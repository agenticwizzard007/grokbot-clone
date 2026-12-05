// Local fixture for fix 1205-i: a long chat for the browser pill band, replies with Output cards (one whose summary
// repeats the reply, one with its own summary), and older pending connect cards (a no sign-in app and a normal one).
// No live account, credentials or network.
import fs from 'node:fs';
const { db } = await import('../../server/src/db.js');
const { initRooms } = await import('../../server/src/agent/rooms.js');
initRooms();
const { createBot } = await import('../../server/src/bots.js');
const { appendRow } = await import('../../server/src/store.js');
const now = Date.now(), userId = 'fixi-owner';
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(userId, 'fixi@example.test', 'Test account', now);
await import('../../server/src/accounts.js');
db.prepare('UPDATE users SET onboarded_at=? WHERE id=?').run(now, userId);
db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES(session_hash(?),?,?,?)').run('fixi-test-token', userId, now, now + 3600_000);

// 1) A long chat: many readable lines to scroll under the pill.
const bot = createBot(userId, { name: 'Operator', isPrimary: true, avatarShape: 'bird-flock', avatarColor: 'blue' });
db.prepare("UPDATE bot_setups SET onboarding_status='active' WHERE bot_id=?").run(bot.id);
for (let i = 1; i <= 8; i++) {
  appendRow(bot.id, 'message', { type: 'message', role: 'user', text: `Check the pricing page of site number ${i} and tell me what changed since last week.` });
  appendRow(bot.id, 'message', { type: 'message', role: 'assistant', text: `Site ${i} raised the starter plan from 9 to 12 dollars a month and added a yearly option.\n\nThe team plan is unchanged at 29 dollars per seat, and the free trial is still 14 days. The comparison table now lists single sign-on as a team feature, and the footer links to a new security page.` });
}

// 2) Output cards and connect cards.
const writer = createBot(userId, { name: 'Writer', avatarShape: 'bird-flock', avatarColor: 'green' });
db.prepare("UPDATE bot_setups SET onboarding_status='active' WHERE bot_id=?").run(writer.id);
appendRow(writer.id, 'message', { type: 'message', role: 'user', text: 'Read the top Hacker News stories and email me a digest.' });
const hn = appendRow(writer.id, 'card', { type: 'card', card: 'connect', toolkit: 'hackernews', toolkitName: 'Hacker News', reason: 'To read the top stories.', noAuth: true, status: 'pending' });
const gmail = appendRow(writer.id, 'card', { type: 'card', card: 'connect', toolkit: 'gmail', toolkitName: 'Gmail', reason: 'To email you the digest.', status: 'pending' });
appendRow(writer.id, 'message', { type: 'message', role: 'user', text: 'Summarize the launch notes and save them as a file.' });
const same = 'I saved the launch notes as launch-notes.md. The release ships on Friday with the new export flow and faster sync.';
appendRow(writer.id, 'message', { type: 'message', role: 'assistant', text: same, jobId: 'job_fixi_same' });
appendRow(writer.id, 'message', { type: 'message', role: 'user', text: 'Compare the three plans in a spreadsheet.' });
const own = 'Done. The spreadsheet is attached.';
appendRow(writer.id, 'message', { type: 'message', role: 'assistant', text: own, jobId: 'job_fixi_own' });

fs.writeFileSync(process.env.PHONE_QA_FIXTURE_FILE!, JSON.stringify({ userId, bot, writer, hnSeq: hn.seq, gmailSeq: gmail.seq, same, own }));
db.close();
