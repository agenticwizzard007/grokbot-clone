import fs from 'node:fs';
import { db } from '../../server/src/db.js';
import { seedAgentFlow } from './agent-flow-data.mts';
const fixture=seedAgentFlow();
db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES(session_hash(?),?,?,?)').run('layout-test-token',fixture.userId,Date.now(),Date.now()+3600000);
fs.writeFileSync(process.env.PHONE_QA_FIXTURE_FILE!,JSON.stringify(fixture));
db.close();
