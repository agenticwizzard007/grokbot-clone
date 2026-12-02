import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { DashboardBuilder } from '../../server/src/ui/dashboard-builder.js';
import { dashboardRecommendationSchema } from '../../server/src/ui-config/dashboard-builder.js';
import { dashboardSchema, widgetSchema } from '../../server/src/ui-config/schema.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-builder-'));
Object.assign(process.env, {
  NODE_ENV: 'test', DB_PATH: ':memory:', FILES_DIR: path.join(temp, 'files'), CLI_PROFILES_DIR: path.join(temp, 'profiles'),
  SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1', SESSION_SECRET: 'dashboard-builder-test',
  COMPUTER_PROVIDER: 'local', INKBOX_TUNNEL: '0', DIRECT_API_KEY: '', OPENROUTER_API_KEY: '', COMPOSIO_API_KEY: '',
});
const { db } = await import('../../server/src/db.js');
const { initSubagents } = await import('../../server/src/agent/subagents.js');
const { initRooms } = await import('../../server/src/agent/rooms.js');
await import('../../server/src/handoffs/db.js');
initSubagents();
initRooms();
after(() => {
  db.close();
  fs.rmSync(temp, { recursive: true, force: true });
});

const builder = new DashboardBuilder(db);
const owner = 'dashboard-owner';
const foreign = 'dashboard-foreign';
const editor = 'bot-editor';
const support = 'bot-support';
const qa = 'bot-qa';
const illustrator = 'bot-illustrator';
const incoming = 'bot-copy';
const unrelated = 'bot-irrelevant';
const legacy = 'bot-legacy';
const broken = 'bot-broken';
const hidden = 'bot-hidden';
const room = 'bot-room';
const child = 'bot-child';
const outsider = 'bot-outsider';

function agent(id: string, name: string, options: {
  user?: string; label?: string; description?: string; hidden?: boolean;
  kind?: 'agent' | 'room'; parent?: string; mode?: string;
} = {}) {
  db.prepare(`
    INSERT INTO bots(id,user_id,name,label,description,instructions,hidden,kind,parent_bot_id,mode,created_at,updated_at)
    VALUES(?,?,?,?,?,'PRIVATE_BOT_INSTRUCTIONS',?,?,?,?,100,100)
  `).run(id, options.user ?? owner, name, options.label ?? '', options.description ?? '', Number(options.hidden ?? false),
    options.kind ?? 'agent', options.parent ?? null, options.mode ?? 'teammate');
}

function setup(botId: string, brief: Record<string, unknown> | string, status = 'active', revision = 5) {
  db.prepare(`
    INSERT INTO bot_setups(bot_id,brief,source,onboarding_status,revision,pending_handoff,updated_at)
    VALUES(?,?,'PRIVATE_SETUP_SOURCE',?,?,'PRIVATE_SETUP_HANDOFF',100)
  `).run(botId, typeof brief === 'string' ? brief : JSON.stringify(brief), status, revision);
}

function output(id: string, botId: string, status: string, userId = owner) {
  db.prepare(`
    INSERT INTO run_outputs(id,user_id,bot_id,source,status,title,summary,manifest,provenance,content_hash,created_at)
    VALUES(?,?,?,'run',?,'PRIVATE_OUTPUT_TITLE','PRIVATE_OUTPUT_BODY','[]','{}','hash',100)
  `).run(id, userId, botId, status);
}

function handoff(id: string, from: string, to: string, outputId: string, userId = owner) {
  db.prepare(`
    INSERT INTO handoffs(id,user_id,from_bot_id,to_bot_id,source_output_id,initiated_by,instruction,status,
      idempotency_key,fingerprint,created_at,updated_at)
    VALUES(?,?,?,?,?,'agent','PRIVATE_HANDOFF_INSTRUCTION','completed',?,'hash',100,100)
  `).run(id, userId, from, to, outputId, id);
}

db.transaction(() => {
  for (const userId of [owner, foreign]) {
    db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,100)').run(userId, `${userId}@example.test`, userId);
  }
  agent(editor, 'Lina', { label: 'Editorial', description: 'Stale public description', mode: 'personal' });
  agent(support, 'Ren', { label: 'Customer Support' });
  agent(qa, 'Quinn');
  agent(illustrator, 'Morgan');
  agent(incoming, 'Jules');
  agent(unrelated, 'Morgana');
  agent(legacy, 'Yara', { description: 'Track inventory assignments.' });
  agent(broken, 'Dara', { description: 'Check inventory exceptions.' });
  agent(hidden, 'Private Hidden', { hidden: true });
  agent(room, 'Private Room', { kind: 'room' });
  agent(child, 'Private Child', { parent: editor });
  agent(outsider, 'Private Foreign', { user: foreign });

  setup(editor, {
    purpose: 'Publish clear editorial digests.\napi_key: "secret pass phrase"',
    responsibilities: ['Write the company digest.', 'password: SuperSecret', 'Save finalized briefings.'],
    workflows: [{ name: 'Editorial review', trigger: 'After notes arrive', output: 'Ready-to-publish digest', steps: ['PRIVATE_WORKFLOW_STEPS'] }],
    success_criteria: ['Publish a digest with verified links.'],
    handoff_notes: ['Ask Morgan for illustrations.'],
    context_summary: 'PRIVATE_BRIEF_CONTEXT', action_boundaries: 'PRIVATE_BRIEF_BOUNDARIES',
  });
  setup(support, {
    purpose: 'Resolve customer incidents.',
    responsibilities: ['Escalate incidents that need approval.'],
    success_criteria: ['Escalate blocked cases with a clear decision.'],
    handoff_notes: [],
  }, 'review', 8);
  setup(incoming, { purpose: 'Proofread submitted copy.', handoff_notes: ['Proofread copy from Lina.'] });
  setup(broken, '{invalid brief');
  setup(outsider, { purpose: 'PRIVATE_FOREIGN_MISSION' });

  const task = db.prepare(`INSERT INTO tasks(id,bot_id,title,state,note,created_at,updated_at)
    VALUES(?,?,'PRIVATE_TASK_TITLE',?,'PRIVATE_TASK_NOTE',100,100)`);
  task.run('editor-task', editor, 'done');
  task.run('support-active', support, 'working');
  task.run('support-input', support, 'needs_input');
  task.run('hidden-task', hidden, 'working');
  task.run('foreign-task', outsider, 'working');
  db.prepare(`
    INSERT INTO routines(id,bot_id,name,prompt,schedule,created_at) VALUES('editor-routine',?,'Editorial reminder','PRIVATE_ROUTINE_PROMPT','0 9 * * *',100)
  `).run(editor);
  db.prepare(`
    INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at) VALUES('editor-run',?,?,'{}','completed',100)
  `).run(owner, editor);
  output('editor-final', editor, 'final');
  output('editor-draft', editor, 'draft');
  output('editor-old', editor, 'superseded');
  output('foreign-submitted', editor, 'final', foreign);
  output('foreign-final', outsider, 'final', foreign);
  output('qa-final', qa, 'final');
  handoff('editor-qa-1', editor, qa, 'editor-final');
  handoff('editor-qa-2', editor, qa, 'editor-final');
  handoff('editor-qa-return', qa, editor, 'qa-final');
  handoff('wrong-output-agent', qa, editor, 'editor-final');
  handoff('editor-room', editor, room, 'editor-final');
  handoff('editor-hidden', editor, hidden, 'editor-final');
  handoff('editor-cross-owner', editor, outsider, 'editor-final');
  handoff('foreign-handoff', editor, illustrator, 'foreign-final', foreign);
})();

test('validates a bounded, unique team with its lead and defaults the goal', () => {
  assert.deepEqual(dashboardRecommendationSchema.parse({ leadBotId: editor, botIds: [editor] }),
    { leadBotId: editor, botIds: [editor], goal: '' });
  for (const input of [
    { leadBotId: editor, botIds: [] },
    { leadBotId: editor, botIds: [support] },
    { leadBotId: editor, botIds: [editor, editor] },
    { leadBotId: editor, botIds: [editor, ...Array.from({ length: 12 }, (_, i) => `bot-${i}`)] },
    { leadBotId: editor, botIds: [editor], goal: 'X'.repeat(601) },
  ]) assert.equal(dashboardRecommendationSchema.safeParse(input).success, false);
});

test('projects owned brief fields and local record counts without instructions or credentials', () => {
  const { agents, relationships } = builder.context(owner);
  assert.deepEqual(new Set(agents.map(bot => bot.id)),
    new Set([editor, support, qa, illustrator, incoming, unrelated, legacy, broken]));
  const lina = agents.find(bot => bot.id === editor)!;
  assert.equal(lina.mission, 'Publish clear editorial digests.');
  assert.equal(lina.setupRevision, 5);
  assert.deepEqual(lina.responsibilities, ['Write the company digest.', 'Save finalized briefings.']);
  assert.deepEqual(lina.successCriteria, ['Publish a digest with verified links.']);
  assert.deepEqual(lina.workflows, [{ name: 'Editorial review', trigger: 'After notes arrive', output: 'Ready-to-publish digest' }]);
  assert.deepEqual(lina.evidence, { tasks: 1, outputs: 1, routines: 1 });
  assert.deepEqual(relationships, [
    { fromBotId: editor, toBotId: qa, count: 2 },
    { fromBotId: qa, toBotId: editor, count: 1 },
  ]);
  assert.doesNotMatch(JSON.stringify({ agents, relationships }), /PRIVATE_|secret pass phrase|SuperSecret|Private /);
  const otherContext = builder.context(foreign);
  assert.deepEqual(otherContext.agents.map(bot => bot.id), [outsider]);
  assert.deepEqual(otherContext.agents[0].evidence, { tasks: 1, outputs: 1, routines: 0 });
  assert.deepEqual(otherContext.relationships, []);
});

test('rejects missing, hidden, room, child, and foreign agents as lead or teammate', () => {
  for (const botId of [hidden, child, room, outsider, 'bot-missing']) {
    assert.throws(() => builder.recommend(owner, { leadBotId: botId, botIds: [botId] }), /lead agent is unavailable/i);
    assert.throws(() => builder.recommend(owner, { leadBotId: editor, botIds: [editor, botId] }), /selected agent is unavailable/i);
  }
  assert.throws(() => builder.recommend(foreign, { leadBotId: editor, botIds: [editor] }), /unavailable/i);
});

test('legacy and malformed setups use public descriptions while pending agents remain selectable', () => {
  const { agents } = builder.context(owner);
  assert.deepEqual(agents.filter(bot => [broken, legacy].includes(bot.id)).map(bot =>
    [bot.id, bot.mission, bot.status, bot.setupRevision, bot.responsibilities]), [
    [broken, 'Check inventory exceptions.', 'active', 5, []],
    [legacy, 'Track inventory assignments.', 'active', 0, []],
  ]);
  const fallback = builder.recommend(owner, { leadBotId: broken, botIds: [broken] });
  assert.match(fallback.description, /inventory exceptions/);
  assert.ok(fallback.limitations.some(message => /No usable setup brief for Dara/.test(message)));
  assert.ok(fallback.limitations.some(message => /No saved tasks, final outputs, routines/.test(message)));
  const pending = builder.recommend(owner, { leadBotId: support, botIds: [support] });
  assert.equal(agents.find(bot => bot.id === support)?.status, 'review');
  assert.ok(pending.limitations.some(message => /Setup is pending for Ren/.test(message)));
});

test('saved roles and goals change widget order and cite the strongest relevant evidence', () => {
  const editorial = builder.recommend(owner, { leadBotId: editor, botIds: [editor] });
  const service = builder.recommend(owner, { leadBotId: support, botIds: [support] });
  const schedule = builder.recommend(owner, { leadBotId: editor, botIds: [editor], goal: 'Check the recurring schedule' });
  assert.equal(editorial.suggestions[0].widget.source?.id, 'outputs.recent');
  assert.equal(service.suggestions[0].widget.source?.id, 'needsYou.list');
  assert.equal(schedule.suggestions[0].widget.source?.id, 'routines.list');
  assert.ok(editorial.suggestions[0].evidence.some(item => /success criterion.*Publish a digest with verified links/.test(item)));
  assert.ok(schedule.suggestions[0].evidence.some(item => /Your goal.*recurring schedule/.test(item)));
  assert.equal(editorial.suggestions[0].reason, 'Open the latest finalized work.');
  assert.ok(service.suggestions.some(({ widget, evidence }) =>
    widget.source?.id === 'tasks.list' && widget.source.params.state === 'working' && evidence[0].includes('1 task in progress')));
  assert.ok(service.suggestions.some(({ widget }) => widget.source?.id === 'tasks.counts' && widget.options.field === 'working'));
  assert.doesNotMatch(JSON.stringify([editorial, service, schedule]), /PRIVATE_|secret pass phrase|SuperSecret/);
});

test('suggests only collaborators with prior handoffs or explicit notes', () => {
  const proposal = builder.recommend(owner, { leadBotId: editor, botIds: [editor] });
  assert.deepEqual(proposal.collaborators.map(({ botId }) => botId).sort(), [incoming, illustrator, qa].sort());
  assert.match(proposal.collaborators[0].reason, /3 recorded handoffs with Lina/);
  assert.match(proposal.collaborators.find(({ botId }) => botId === illustrator)!.reason, /Lina names Morgan.*Ask Morgan for illustrations/);
  assert.match(proposal.collaborators.find(({ botId }) => botId === incoming)!.reason, /Jules names Lina.*Proofread copy from Lina/);
  const team = builder.recommend(owner, { leadBotId: editor, botIds: [qa, editor] });
  assert.ok(team.collaborators.every(candidate => candidate.botId !== qa));
});

test('selected team widgets are schema-valid, scoped, actionable, and clear about image support', () => {
  const botIds = [editor, support];
  const proposal = builder.recommend(owner, {
    leadBotId: editor, botIds, goal: 'Track recurring schedule, tasks, approvals, runs and banner image galleries.',
  });
  const allowed = new Set(['tasks.counts', 'tasks.list', 'needsYou.list', 'bots.status', 'runs.recent',
    'routines.list', 'outputs.recent', 'handoffs.list']);
  const defaults = proposal.suggestions.filter(suggestion => suggestion.recommended);
  assert.ok(defaults.length <= 6);
  for (const required of ['bots.status', 'handoffs.list']) assert.ok(defaults.some(item => item.widget.source?.id === required));
  assert.ok(defaults.some(item => item.widget.type === 'gallery'));
  assert.ok(proposal.suggestions.some(suggestion => !suggestion.recommended));
  assert.ok(proposal.suggestions.every(suggestion => suggestion.evidence.length <= 2 && suggestion.title.length < 30));
  const widgets = proposal.suggestions.map(({ widget }, index) => {
    if (widget.type === 'gallery') {
      assert.equal(widget.source, undefined);
      assert.deepEqual(widget.options, { botIds, fit: 'contain', columns: 3 });
    } else {
      assert.ok(widget.source && allowed.has(widget.source.id));
      assert.deepEqual(widget.source.params.botIds, botIds);
    }
    return widgetSchema.parse({ ...widget, id: `w_${String(index).padStart(8, '0')}` });
  });
  dashboardSchema.parse({ id: 'd_00000001', name: proposal.name, description: proposal.description, icon: 'bot', widgets });
  assert.match(proposal.summary, /Lina.*mission.*Your goal/);
  assert.ok(proposal.limitations.some(item => /accessible images.*saved image or output metadata/.test(item)));
  assert.doesNotMatch(proposal.limitations.join(' '), /galleries are unavailable/i);
});

test('an image goal recommends a gallery without inferring a strategy or claiming images are saved', () => {
  const unrelated = builder.recommend(owner, { leadBotId: broken, botIds: [broken], goal: 'Track inventory decisions.' });
  assert.ok(unrelated.suggestions.every(item => item.widget.type !== 'gallery'));
  const proposal = builder.recommend(owner, { leadBotId: broken, botIds: [broken], goal: 'Show banners for the spring launch.' });
  const gallery = proposal.suggestions[0];
  assert.equal(gallery.widget.type, 'gallery');
  assert.equal(gallery.recommended, true);
  assert.deepEqual(gallery.widget.options.botIds, [broken]);
  assert.equal(gallery.widget.options.query, undefined);
  assert.match(gallery.evidence[0], /scoped to 1 selected agent/);
});

test('bounds dashboard names and descriptions and removes prohibited plain-text punctuation', () => {
  const name = '<Long agent> — ' + '🌱'.repeat(30);
  agent('bot-long-name', name, { label: name });
  const proposal = builder.recommend(owner, { leadBotId: 'bot-long-name', botIds: ['bot-long-name'], goal: '<Schedule> — ' + 'important work '.repeat(35) });
  dashboardSchema.parse({ id: 'd_00000002', name: proposal.name, description: proposal.description, icon: 'bot', widgets: [] });
  assert.doesNotMatch(proposal.name + proposal.description, /[<>—]/);
});
