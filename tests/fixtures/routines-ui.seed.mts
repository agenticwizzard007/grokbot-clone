import fs from 'node:fs';
const { db } = await import('../../server/src/db.js');
await import('../../server/src/db-config.js');
const { initRooms } = await import('../../server/src/agent/rooms.js');
initRooms();
const { createBot } = await import('../../server/src/bots.js');
await import('../../server/src/routines.js');
const now = Date.now(), userId = 'routines-ui-owner';
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(userId, 'wizzardagentic@gmail.com', 'Test account', now);
db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES(session_hash(?),?,?,?)').run('layout-test-token', userId, now, now + 3600_000);
const bot = createBot(userId, { name: 'Routines fixture', isPrimary: true });
const helper = createBot(userId, { name: 'Helper fixture' });
db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=?").run(now);
for (const [id, name, schedule] of [['routine-ui', 'Daily preview', '0 9 * * *'], ['event-ui', 'Event preview', 'event:TEST']]) {
  db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES(?,?,?,?,?,?,1,?)')
    .run(id, bot.id, name, 'Ask the helper to review the local fixture.', schedule, 'UTC', now);
}
for (const hours of [19, 25, 72]) {
  db.prepare("INSERT INTO routine_executions(id,user_id,bot_id,routine_id,routine_name,fire_key,kind,status,created_at,finished_at) VALUES(?,?,?,?,?,?,'schedule','completed',?,?)")
    .run(`history-${hours}`, userId, bot.id, 'routine-ui', 'Daily preview', `history-${hours}`, now - hours * 3600_000, now - hours * 3600_000 + 1000);
}
fs.writeFileSync(process.env.PHONE_QA_FIXTURE_FILE!, JSON.stringify({ userId, bot, helper }));
db.close();
