import fs from 'node:fs';
const { db } = await import('../../server/src/db.js');
const { createBot } = await import('../../server/src/bots.js');
const now=Date.now(),userId='lr-web-test';
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(userId,'wizzardagentic@gmail.com','Web audit',now);
db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES(session_hash(?),?,?,?)').run('layout-test-token',userId,now,now+3600000);
const bot=createBot(userId,{name:'Quinn',isPrimary:true});
fs.writeFileSync(process.env.PHONE_QA_FIXTURE_FILE!,JSON.stringify({userId,bot}));db.close();
