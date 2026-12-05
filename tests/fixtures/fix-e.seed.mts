// FIX-E: the FIX-D account plus, in the QA Test Bot chat, a question card still waiting for an answer whose
// prompt carries a bare live screen URL and two sentences on two lines (the live card text). Local only.
import fs from 'node:fs';
process.env.FIXD_KEEP_OPEN = '1';
await import('./fix-d.seed.mts');
const { db } = await import('../../server/src/db.js');
const { appendRow } = await import('../../server/src/store.js');
const fixture = JSON.parse(fs.readFileSync(process.env.PHONE_QA_FIXTURE_FILE!, 'utf8'));
const qa = fixture.qa;
appendRow(qa.id, 'message', { type: 'message', role: 'user', text: 'Open the vendor portal and download the latest invoice.' });
appendRow(qa.id, 'tool-call', { type: 'tool-call', callId: 'fixe-open', name: 'browser_navigate', label: 'Opening the vendor portal', status: 'done', startedAt: Date.now() - 60_000, completedAt: Date.now() - 58_000, summary: 'The portal asks for a sign-in', jobId: 'job_fixe' });
const question = `Please sign in on the live screen: https://swarm-team-app.fly.dev/?screen=${qa.id}\nNo Conductor settings have changed.`;
appendRow(qa.id, 'card', { type: 'card', card: 'question', jobId: 'job_fixe', question, options: ['Done', 'Not now'], status: 'pending' });
fs.writeFileSync(process.env.PHONE_QA_FIXTURE_FILE!, JSON.stringify({ ...fixture, question }));
db.close();
