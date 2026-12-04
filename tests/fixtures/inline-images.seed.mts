// IMG: a local account whose Test Bot runs saved images, plus a second account for access checks.
// No live account, provider or network. Rows are written the way the agent loop writes them.
import fs from 'node:fs';
import path from 'node:path';
const { db } = await import('../../server/src/db.js');
const { createBot } = await import('../../server/src/bots.js');
const { appendRow } = await import('../../server/src/store.js');
const { recordArtifact } = await import('../../server/src/deliverables/artifacts.js');
// Optional so the same transcript can be seeded on a checkout without inline images, for comparison.
const savedFileFor = await import('../../server/src/deliverables/saved-files.js').then(m => m.savedFileFor, () => undefined);
const { botSlug, workHash } = await import('../../server/src/lib/user-routes.js');

const dir = path.resolve('tests/fixtures/inline-images');
const file = (name: string) => fs.readFileSync(path.join(dir, name));
const now = Date.now();
const account = (id: string, token: string) => {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(id, `${id}@example.test`, 'Test account', now);
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES(session_hash(?),?,?,?)').run(token, id, now, now + 3600_000);
};
account('img-owner', 'img-owner-token');
account('img-other', 'img-other-token');
const bot = createBot('img-owner', { name: 'Design Test Bot', isPrimary: true, avatarShape: 'bird-flock', avatarColor: 'blue' });
const safety = createBot('img-owner', { name: 'Safety Test Bot', avatarShape: 'bird-solo', avatarColor: 'green' });
const otherBot = createBot('img-other', { name: 'Other Test Bot', avatarShape: 'bird-solo', avatarColor: 'green' });

let call = 0;
const artifacts: Record<string, string> = {};
function run(botId: string, owner: string, prompt: string, saves: { name: string; fixture?: string; text?: string; tool: 'save_file' | 'download_file'; legacy?: boolean }[], reply: string) {
  const jobId = `job-img-${++call}`;
  db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at,finished_at) VALUES(?,?,?,'{}','completed',?,?)").run(jobId, owner, botId, now, now);
  appendRow(botId, 'message', { type: 'message', role: 'user', text: prompt });
  const href = workHash({ tab: 'Reports', botSlug: botSlug(db.prepare('SELECT * FROM bots WHERE id=?').get(botId) as any) });
  for (const save of saves) {
    const content = save.text !== undefined ? Buffer.from(save.text) : file(save.fixture!);
    const artifact = recordArtifact({ userId: owner, botId, jobId, filename: save.name, content });
    artifacts[save.name] = artifact.id;
    // A legacy row is stored exactly as saves were before inline images: filename and link only.
    const savedFile = save.legacy || !savedFileFor ? { filename: save.name, href } : savedFileFor(artifact, content, href);
    appendRow(botId, 'tool-call', { type: 'tool-call', callId: `call-${call}-${save.name}`, name: save.tool, label: save.tool === 'save_file' ? 'Saving notes' : 'Downloading a file',
      status: 'done', startedAt: now, completedAt: now + 1200, summary: `Saved ${save.name}`, savedFile, jobId });
  }
  appendRow(botId, 'message', { type: 'message', role: 'assistant', text: reply, jobId });
}

run(bot.id, 'img-owner', 'Make a hero image for the spring launch and write short launch notes.', [
  { name: 'spring-launch-hero.png', fixture: 'hero.png', tool: 'download_file' },
  { name: 'launch-notes.md', text: '# Spring launch notes\n\n- Hero image approved for the landing page.\n', tool: 'save_file' },
], 'Here is the hero image for the spring launch. The launch notes are saved as a separate file.');
run(bot.id, 'img-owner', 'Draw the logo as an SVG, plus an animated version.', [
  { name: 'logo.svg', fixture: 'logo.svg', tool: 'save_file' },
  { name: 'logo-motion.svg', fixture: 'logo-motion.svg', tool: 'save_file' },
], 'Both logo versions are ready. The second one animates.');
run(bot.id, 'img-owner', 'Make a tall infographic strip for the blog.', [
  { name: 'infographic-strip.webp', fixture: 'tall.webp', tool: 'download_file' },
  { name: 'loading-badge.gif', fixture: 'pulse.gif', tool: 'download_file', legacy: true },
], 'The tall strip and an animated loading badge are saved.');
run(bot.id, 'img-owner', 'Make four banner variants for launch week, 1200 x 627.', [
  { name: '2026-12-04_banner-01_launch_1200x627_v2.png', fixture: 'banner-01.png', tool: 'download_file' },
  { name: '2026-12-04_banner-02_launch_1200x627_v2.jpg', fixture: 'banner-02.jpg', tool: 'download_file' },
  { name: '2026-12-04_banner-03_launch_1200x627_v2.webp', fixture: 'banner-03.webp', tool: 'download_file' },
  { name: '2026-12-04_banner-04_launch_1200x627_v2-motion.svg', fixture: 'banner-04-motion.svg', tool: 'save_file' },
], 'Four banner variants for launch week. Banner 04 is animated.');
run(safety.id, 'img-owner', 'Save the red test card as an SVG.', [
  { name: 'unsafe.svg', fixture: 'unsafe.svg', tool: 'save_file' },
], 'Saved the test card.');
run(otherBot.id, 'img-other', 'Save a private image.', [
  { name: 'other-private.png', fixture: 'hero.png', tool: 'download_file' },
], 'Saved.');

fs.writeFileSync(process.env.PHONE_QA_FIXTURE_FILE!, JSON.stringify({ userId: 'img-owner', bot, safety, otherBot, artifacts }));
db.close();
