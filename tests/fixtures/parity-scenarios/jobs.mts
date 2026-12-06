// Jobs scenario (S15, PAR-55, B10.1 and B10.2): a background job's note and its wake on exit in the chat, written
// the way computers/job-notify.ts writes them (the event rows use its copy functions), with the Bot's replies after.
// Flag job_notify is on for this account only. Web, iOS (JobNoteParityUITests.testJobNoteAppears, S26) and the Mac smoke
// case "jobs" (S27) run it.
import type { Scenario } from './registry.mts';

export default {
  name: 'jobs',
  platforms: ['web', 'ios', 'mac'],
  async seed(h) {
    const { userId } = await h.createUser({ id: 'parity-jobs-owner', name: 'Alex Demo' });
    h.db.prepare("INSERT INTO feature_overrides(user_id,flag,mode,updated_at) VALUES (?,'job_notify','on',?)").run(userId, h.now);
    const bot = h.createBot(userId, { name: 'Scout', isPrimary: true, avatarShape: 'bird-solo', avatarColor: 'green' });
    h.activateBot(bot.id);
    await import('../../../server/src/computers/job-store.ts');
    const { jobNoteText, jobEndedText } = await import('../../../server/src/computers/job-notify.ts');
    const job = (id: string, name: string, command: string, status: string, exitCode: number | null) => {
      h.db.prepare(`INSERT INTO computer_jobs(id,user_id,bot_id,name,command,status,exit_code,started_at,finished_at,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(id, userId, bot.id, name, command, status, exitCode, h.now - 600_000, exitCode === null ? null : h.now, h.now - 600_000, h.now);
      return id;
    };
    h.message(bot.id, 'user', 'Watch the flight price and tell me when it drops below $420.');
    const watch = job('bgjobParityWatch1', 'price-watch', 'python3 watch.py', 'running', null);
    h.appendRow(bot.id, 'event', { type: 'event', event: 'computer-job', text: `Background job started: price-watch (${watch})`, ref: watch, outcome: 'started' });
    h.appendRow(bot.id, 'event', { type: 'event', event: 'computer-job', text: jobNoteText('price-watch', 'Price dropped to $412'), ref: watch });
    h.message(bot.id, 'assistant', 'Good news: the fare dropped to 412 dollars. Want me to hold it?');
    h.message(bot.id, 'user', 'Build the site and tell me when it is done.');
    const build = job('bgjobParityBuild1', 'build', 'npm run build', 'succeeded', 0);
    h.appendRow(bot.id, 'event', { type: 'event', event: 'computer-job', text: jobEndedText('build', 'succeeded', 0), ref: build, outcome: 'succeeded' });
    h.message(bot.id, 'assistant', 'The build finished cleanly.');
    return {
      fragment: h.chatFragment(bot.id),
      expect: ['Background job "price-watch" says: Price dropped to $412.', 'Background job "build" finished (exit 0).', 'The build finished cleanly.'],
    };
  },
} satisfies Scenario;
