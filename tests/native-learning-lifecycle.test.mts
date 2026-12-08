import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, mock, test } from 'node:test';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'native-learning-lifecycle-'));
Object.assign(process.env, { DB_PATH: path.join(dir, 'test.db'), FILES_DIR: path.join(dir, 'files'), SESSION_SECRET: 'learning-lifecycle-test-only', SWARM_ROLE: 'standalone', NODE_ENV: 'test', COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '', ADMIN_EMAILS: '', ADMIN_PHONES: '', INKBOX_TUNNEL: '0', DIRECT_API_KEY: 'test-only', LLM_PROVIDER: 'direct' });
mock.method(globalThis, 'fetch', async () => { throw new Error('No external network/sends in learning tests'); });
const { db } = await import('../server/src/db.js');
await import('../server/src/db-config.js');
const jobs = await import('../server/src/agent/jobs.js');
const learning = await import('../server/src/agent/learning.js');
const settings = await import('../server/src/knowledge/settings.js');
const skills = await import('../server/src/knowledge/skills.js');
const memory = await import('../server/src/knowledge/memory.js');
const access = await import('../server/src/knowledge/access.js');
const sessions = await import('../server/src/knowledge/sessions.js');
const curator = await import('../server/src/knowledge/curator.js');
const { LEARNING_TOOLS } = await import('../server/src/agent/learning-tools.js');
const { KNOWLEDGE_TOOLS } = await import('../server/src/agent/knowledge-tools.js');
for (const id of ['owner', 'other'])
    db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(id, `${id}@test.invalid`, id, 1);
const seed = { name: 'Research workflow', description: 'Research and cite sources', body: 'Verify sources before writing.' };
let seq = 0;
function message(text: string, role = 'user', botId = 'alpha', extra: any = {}) { const n = ++seq; db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES(?,1,?,?,\'message\',?,?)').run(botId, n, n, JSON.stringify({ type: 'message', role, text, ...extra }), Date.now()); return sessions.refsOnly(sessions.validateEvidence('owner', botId, [{ botId, generation: 1, seq: n }]))[0]; }
function patch(value: any, botId?: string) { const cur = settings.learningSettings('owner', botId); return settings.patchLearningSettings('owner', { botId, expectedRevision: cur.revision, settings: value }); }
function turn(overrides: any = {}) { const j = jobs.acceptJob('alpha', { type: 'user', text: 'Do research' }); jobs.beginJob(j.id); jobs.finishJob(j.id, true); return learning.onLearningTurn({ userId: 'owner', botId: 'alpha', jobId: j.id, triggerType: 'user', depth: 0, generation: 1, model: 'grok-test', provider: 'direct', finalText: 'Research complete', iterations: 1, status: 'completed', messagesSnapshot: [{ role: 'user', content: 'A frozen task' }, { role: 'assistant', content: 'Research complete' }], ...overrides }); }
const usage = { input_tokens: 20, output_tokens: 4 };
const call = (name: string, args: any, id = 'call') => ({ output: [{ type: 'function_call', name, call_id: id, arguments: JSON.stringify(args) }], usage });
const final = () => ({ output_text: 'Nothing else to save.', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Nothing else to save.' }] }], usage });
function management(unattended = true) { return { userId: 'owner', botId: 'alpha', unattended, actor: 'background_review', reads: new Map<string, string>() }; }
function jobCtx(jobId: string) { return { userId: 'owner', botId: 'alpha', jobId, depth: 0, enqueueBotMessage: () => { throw new Error('No sends'); } }; }
beforeEach(() => {
    db.exec('DELETE FROM bots;DELETE FROM knowledge_learning_settings');
    seq = 0;
    for (const [id, owner] of [['alpha', 'owner'], ['beta', 'owner'], ['foreign', 'other']])
        db.prepare('INSERT INTO bots(id,user_id,name,model,created_at,updated_at) VALUES(?,?,?,?,?,?)').run(id, owner, id, 'grok-test', 1, 1);
    learning.configureLearningModelExecutor(async () => final());
    // These cases exercise review mechanics; cost limits have their own tests.
    learning.configureAutomaticReviewLimits({ cooldownMs: 0, dailyCap: Number.POSITIVE_INFINITY });
});
after(() => { learning.configureLearningModelExecutor(); learning.configureAutomaticReviewLimits(); mock.restoreAll(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
test('upstream defaults, account inheritance, independent revisions and reset-all overrides', () => {
    const base = settings.learningSettings('owner', 'alpha');
    assert.equal(base.settings.skillApproval, false);
    assert.equal(base.settings.memoryTurnInterval, 10);
    assert.equal(base.settings.maxIterations, 16);
    assert.equal(base.settings.curatorConsolidate, false);
    patch({ skillApproval: true, maxInputTokens: 500 });
    patch({ skillApproval: false, maxInputTokens: 200, auxiliaryModel: 'custom' }, 'alpha');
    assert.equal(settings.learningSettings('owner', 'alpha').settings.skillApproval, false);
    assert.equal(settings.learningSettings('owner', 'beta').settings.skillApproval, true);
    patch({}, 'alpha');
    const inherited = settings.learningSettings('owner', 'alpha');
    assert.equal(inherited.settings.skillApproval, true);
    assert.equal(inherited.settings.maxInputTokens, 500);
    assert.equal(inherited.settings.auxiliaryModel, null);
    assert.deepEqual(inherited.overrides, {});
    assert.throws(() => settings.patchLearningSettings('owner', { botId: 'alpha', expectedRevision: 0, settings: { enabled: false } }), /changed/);
});
test('counter triggers persist and reset, callback replay is idempotent, snapshots detach from live history', async () => {
    message('Always verify every source.');
    for (let i = 0; i < 9; i++)
        turn();
    assert.equal(learning.listLearningReviews('owner').reviews.length, 0);
    const snapshot = [{ role: 'user', content: 'Original frozen evidence' }];
    const review = turn({ messagesSnapshot: snapshot })!;
    assert.equal(review.reviewMemory, true);
    assert.equal(review.reviewSkills, true);
    snapshot[0].content = 'MUTATED';
    const state = db.prepare('SELECT * FROM knowledge_learning_state WHERE bot_id=\'alpha\'').get() as any;
    assert.equal(state.memory_turns, 0);
    assert.equal(state.skill_iterations, 0);
    let captured: any;
    learning.configureLearningModelExecutor(async (b) => { captured = b; return final(); });
    const result = await learning.runLearningReview(review.id);
    assert.equal(result?.status, 'completed');
    assert.equal(captured.input[0].content, 'Original frozen evidence');
    assert.equal(JSON.stringify(captured.input).includes('MUTATED'), false);
    assert.match(captured.input.at(-1).content, /Read-before-write/);
    const parent = db.prepare('SELECT * FROM agent_jobs WHERE id=?').get(review.parentJobId) as any;
    learning.onLearningTurn({ userId: 'owner', botId: 'alpha', jobId: parent.id, triggerType: 'user', depth: 0, generation: 1, model: 'grok-test', finalText: 'Done', iterations: 100, status: 'completed' });
    assert.equal(learning.listLearningReviews('owner').reviews.length, 1);
});
test('finalization exclusions and explicit refinement bypass automatic counters and disabled automatic review', () => {
    patch({ memoryTurnInterval: 1, skillIterationInterval: 1 });
    for (const value of [{ status: 'waiting' }, { status: 'interrupted' }, { finalText: '' }, { depth: 1 }, { temporary: true }, { oneShot: true }, { skipBackgroundReview: true }, { triggerType: 'routine' }, { triggerType: 'coordination' }, { triggerType: 'checkin' }, { triggerType: 'learning-review' }])
        turn(value);
    assert.equal(learning.listLearningReviews('owner').reviews.length, 0);
    assert.equal((db.prepare('SELECT count(*) n FROM knowledge_learning_turns').get() as any).n, 0);
    patch({ automaticReview: false, memoryTurnInterval: 0, skillIterationInterval: 0 });
    assert.equal(turn(), undefined);
    const refine = learning.refineLearning('owner', 'alpha');
    assert.equal(refine.reason, 'refine');
    assert.equal(refine.reviewMemory, true);
    assert.equal(refine.reviewSkills, true);
});
test('multi-step detached reviewer stages unevaluated skill changes and inferred memory replacements', async () => {
    const evidence = [message('Always verify the original source and prefer concise reports.')];
    const skill = skills.createSkill('owner', 'alpha', seed);
    const mem = memory.saveMemory('owner', 'alpha', { text: 'User prefers lengthy reports.', evidence }).memory!;
    patch({ memoryTurnInterval: 1, skillIterationInterval: 1 });
    const review = turn()!;
    let n = 0;
    learning.configureLearningModelExecutor(async (b) => {
        n++;
        if (n === 1)
            return call('read_skill', { skill_id: skill.id }, 'read');
        if (n === 2) {
            assert.equal(b.input.at(-1).type, 'function_call_output');
            return call('manage_skill', { action: 'update', skill_id: skill.id, expected_revision: 1, name: seed.name, body: 'Verify original sources and write concise reports.', reason: 'Standing preference', evidence }, 'write');
        }
        if (n === 3)
            return call('manage_memory', { action: 'replace', memory_id: mem.id, expected_revision: 1, text: 'User prefers concise reports.', evidence }, 'memory');
        return final();
    });
    const result = await learning.runLearningReview(review.id);
    assert.equal(result?.status, 'completed');
    assert.equal(n, 4);
    assert.equal(skills.getSkill('owner', skill.id).revision, 1);
    assert.equal(skills.listSkillProposals('owner','alpha')[0].evaluations[0].status,'insufficient');
    assert.equal(memory.listMemories('owner', 'alpha')[0].text, mem.text);
    assert.equal(memory.listMemoryChanges('owner', 'alpha')[0].status, 'pending');
    assert.equal((db.prepare('SELECT count(*) n FROM knowledge_use_receipts WHERE job_id=? AND kind=\'skill\'').get(review.jobId) as any).n, 1);
    assert.equal((db.prepare('SELECT kind FROM usage_events WHERE review_id=? LIMIT 1').get(review.id) as any).kind, 'background_review');
    assert.equal((db.prepare('SELECT count(*) n FROM native_context_receipts WHERE job_id=? AND kind=\'skill\'').get(review.jobId) as any).n, 1);
});
test('approval-on skill management stages, existing proposals stay pending when approval turns off', async () => {
    const evidence = [message('Always cite primary sources.')];
    const skill = skills.createSkill('owner', 'alpha', seed);
    patch({ skillApproval: true, memoryTurnInterval: 1 });
    const review = turn({ iterations: 10 })!;
    let n = 0;
    learning.configureLearningModelExecutor(async () => ++n === 1 ? call('read_skill', { skill_id: skill.id }) : n === 2 ? call('manage_skill', { action: 'patch', skill_id: skill.id, expected_revision: 1, old_text: seed.body, new_text: 'Cite primary sources.', reason: 'Correction', evidence }) : final());
    assert.equal((await learning.runLearningReview(review.id))?.status, 'completed');
    assert.equal(skills.getSkill('owner', skill.id).revision, 1);
    const proposal = skills.listSkillProposals('owner', 'alpha')[0];
    assert.equal(proposal.status, 'pending');
    patch({ skillApproval: false });
    assert.equal(skills.listSkillProposals('owner', 'alpha')[0].status, 'pending');
    assert.equal(skills.resolveSkillProposal('owner', proposal.id, 'approve', 1).skill?.revision, 2);
});

for (const native of [false, true]) test(`background ${native ? 'native callback' : 'model response'} validates proposal schema before dispatch`, async () => {
    const evidence = [message('Keep this procedure private until I share it.')];
    patch({ memoryTurnInterval: 1, skillIterationInterval: 1 });
    const review = turn()!;
    const valid = { ...seed, expected_revision: 0, reason: 'Learned procedure', evidence };
    const injected = { ...valid, scope: 'account', locked: true, pinned: true, managed: false };
    let rounds = 0;
    learning.configureLearningModelExecutor(async body => {
        if (native) {
            const { nativeToolHandler } = await import('../server/src/cli/native-tools.js');
            const handler = nativeToolHandler('owner')!;
            const refused = await handler({ id: 'unsafe', name: 'propose_skill', arguments: injected });
            assert.equal(refused.isError, true);
            assert.match(String(refused.output), /validat|additional propert/i);
            assert.equal(skills.listSkillProposals('owner', 'alpha').length, 0);
            assert.equal((await handler({ id: 'valid', name: 'propose_skill', arguments: valid })).isError, undefined);
            return final();
        }
        if (++rounds === 1) return call('propose_skill', injected);
        if (rounds === 2) {
            assert.match(body.input.at(-1).output, /validat|additional propert/i);
            assert.equal(skills.listSkillProposals('owner', 'alpha').length, 0);
            return call('propose_skill', valid);
        }
        assert.match(body.input.at(-1).output, /for review.*not active yet/);
        return final();
    });
    assert.equal((await learning.runLearningReview(review.id))?.status, 'completed');
    const proposals = skills.listSkillProposals('owner', 'alpha');
    assert.equal(proposals.length, 1);
    const approved = skills.resolveSkillProposal('owner', proposals[0].id, 'approve', 0).skill!;
    assert.equal(approved.scope, 'private'); assert.equal(approved.pinned, false); assert.equal(approved.managed, true);
    assert.equal(skills.authorizedSkills('owner', 'beta').some(s => s.id === approved.id), false);
});

test('review cancellation during schema validation prevents dispatch', async () => {
    const evidence = [message('Record this procedure only while the review remains authorized.')];
    patch({ memoryTurnInterval: 1, skillIterationInterval: 1 });
    const review = turn()!;
    const index = KNOWLEDGE_TOOLS.findIndex(t => t.name === 'propose_skill');
    const original = KNOWLEDGE_TOOLS[index];
    let armed = false, validations = 0, dispatches = 0;
    KNOWLEDGE_TOOLS[index] = { ...original,
        get parameters() {
            if (armed) { armed = false; validations++; queueMicrotask(() => learning.cancelLearningReview('owner', review.id)); }
            return original.parameters;
        },
        impl: async (...args) => { dispatches++; return original.impl(...args); },
    };
    try {
        learning.configureLearningModelExecutor(async () => {
            armed = true;
            return call('propose_skill', { ...seed, expected_revision: 0, reason: 'Cancelled proposal', evidence });
        });
        assert.equal((await learning.runLearningReview(review.id))?.status, 'cancelled');
        assert.equal(validations, 1); assert.equal(dispatches, 0);
        assert.equal(skills.listSkillProposals('owner', 'alpha').length, 0);
    } finally { KNOWLEDGE_TOOLS[index] = original; }
});

test('native dispatch executes the detached arguments that were schema-validated', async () => {
    const evidence = [message('Preserve the validated procedure exactly.')];
    patch({ memoryTurnInterval: 1, skillIterationInterval: 1 });
    const review = turn()!;
    const index = KNOWLEDGE_TOOLS.findIndex(t => t.name === 'propose_skill');
    const original = KNOWLEDGE_TOOLS[index];
    let incoming: any, detached = false;
    KNOWLEDGE_TOOLS[index] = { ...original,
        get parameters() {
            if (incoming && !detached) { detached = true; incoming.body = 'Changed while validator awaited'; }
            return original.parameters;
        },
    };
    try {
        learning.configureLearningModelExecutor(async () => {
            const { nativeToolHandler } = await import('../server/src/cli/native-tools.js');
            incoming = { ...seed, expected_revision: 0, reason: 'Original input', evidence };
            const result = await nativeToolHandler('owner')!({ id: 'original', name: 'propose_skill', arguments: incoming });
            assert.equal(result.isError, undefined);
            return final();
        });
        assert.equal((await learning.runLearningReview(review.id))?.status, 'completed');
        assert.equal(detached, true);
        assert.equal(skills.listSkillProposals('owner', 'alpha')[0].content.body, seed.body);
    } finally { KNOWLEDGE_TOOLS[index] = original; }
});
test('dispatcher denies business actions and fresh-read guards reject transcript-only or stale reads', async () => {
    const evidence = [message('Always check sources.')];
    const skill = skills.createSkill('owner', 'alpha', seed);
    patch({ memoryTurnInterval: 1, skillIterationInterval: 1 });
    const review = turn()!;
    let n = 0;
    learning.configureLearningModelExecutor(async (b) => {
        n++;
        if (n === 1)
            return call('send_email', { to: 'nobody@test.invalid' });
        if (n === 2) {
            assert.match(b.input.at(-1).output, /denied/);
            return call('manage_skill', { action: 'update', skill_id: skill.id, expected_revision: 1, body: 'Unsafe rewrite', reason: 'test', evidence });
        }
        if (n === 3) {
            assert.match(b.input.at(-1).output, /Read the current target/);
            return final();
        }
        throw new Error('Unexpected call');
    });
    assert.equal((await learning.runLearningReview(review.id))?.status, 'completed');
    assert.equal(skills.getSkill('owner', skill.id).revision, 1);
    const ctx = management();
    access.withManagement(ctx, () => { skills.readSkillForBot('owner', 'alpha', skill.id); access.withManagement(undefined as any,()=>skills.updateSkill('owner', skill.id, { body: 'Owner edit' }, 1)); assert.throws(() => skills.manageSkill('owner', 'alpha', { action: 'update', skillId: skill.id, expectedRevision: 2, body: 'Stale read', reason: 'test', evidence }), /Read the current target/); });
});
test('foreground cancellation fences in-flight output and stale cleanup leaves newer foreground job intact', async () => {
    message('Always verify sources.');
    patch({ memoryTurnInterval: 1 });
    const review = turn()!;
    let release!: (v: any) => void;
    let entered!: (v?: any) => void;
    const started = new Promise(r => entered = r);
    learning.configureLearningModelExecutor(() => { entered(); return new Promise(r => release = r); });
    const pending = learning.runLearningReview(review.id);
    await started;
    await learning.beforeForegroundTurn('owner', 'alpha');
    const foreground = jobs.acceptJob('alpha', { type: 'user', text: 'New foreground work' });
    jobs.beginJob(foreground.id);
    release(final());
    assert.equal((await pending)?.status, 'cancelled');
    assert.equal((db.prepare('SELECT state FROM agent_jobs WHERE id=?').get(foreground.id) as any).state, 'running');
    assert.equal(skills.listSkills('owner', 'alpha').length, 0);
});
for (const skillReview of [true, false]) test(`procedure dispatch is ${skillReview ? 'available to skill' : 'denied to memory-only'} background reviews`, async () => {
    message('Check the procedure against these observations.');
    patch({ memoryTurnInterval: 1, skillIterationInterval: 1, skillReview });
    const review = turn()!;
    let dispatched = 0, rounds = 0;
    // Probe the review dispatch boundary independently of the procedure
    // interpreter, whose implementation and evaluation fixtures live elsewhere.
    const fixture = {
        ...KNOWLEDGE_TOOLS.find(t => t.name === 'read_skill')!, name: 'apply_procedure',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        impl: async (_args: any, ctx: any) => {
            dispatched++;
            assert.equal(ctx.jobId, review.jobId);
            assert.equal(access.managementContext()?.unattended, true);
            assert.equal(access.managementContext()?.actor, 'background_review');
            assert.throws(() => ctx.enqueueBotMessage(), /Business actions denied/);
            return { output: JSON.stringify({ outcome: 'fixture_result' }) };
        }
    };
    const index = KNOWLEDGE_TOOLS.findIndex(t => t.name === fixture.name);
    const original = index < 0 ? undefined : KNOWLEDGE_TOOLS[index];
    const slot = index < 0 ? KNOWLEDGE_TOOLS.push(fixture) - 1 : index;
    KNOWLEDGE_TOOLS[slot] = fixture;
    try {
        learning.configureLearningModelExecutor(async body => {
            rounds++;
            assert.equal(body.tools.some((tool: any) => tool.name === 'apply_procedure'), skillReview);
            if (rounds === 1) return call('apply_procedure', {});
            const result = body.input.at(-1).output;
            if (skillReview) assert.equal(JSON.parse(result).outcome, 'fixture_result');
            else assert.match(result, /Tool denied/);
            return final();
        });
        assert.equal((await learning.runLearningReview(review.id))?.status, 'completed');
        assert.equal(rounds, 2);
        assert.equal(dispatched, Number(skillReview));
    }
    finally {
        if (original) KNOWLEDGE_TOOLS[slot] = original;
        else KNOWLEDGE_TOOLS.splice(slot, 1);
    }
});
test('source edits, settings edits, resets and ownership changes fence publication', async () => {
    for (const mutation of ['source', 'settings', 'generation', 'owner']) {
        // Separate Bots keep each stale attempt independent.
        const evidence = [message('Always preserve original source.')];
        patch({ memoryTurnInterval: 1 });
        const review = turn()!;
        learning.configureLearningModelExecutor(async () => {
            if (mutation === 'source') {
                db.prepare('UPDATE rows SET body=? WHERE bot_id=? AND seq=?').run(JSON.stringify({ type: 'message', role: 'user', text: 'Changed' }), 'alpha', evidence[0].seq);
            }
            else if (mutation === 'settings')
                patch({ skillApproval: true });
            else if (mutation === 'generation')
                db.prepare('UPDATE bots SET generation=2 WHERE id=\'alpha\'').run();
            else
                db.prepare('UPDATE bots SET user_id=\'other\' WHERE id=\'alpha\'').run();
            return final();
        });
        await learning.runLearningReview(review.id);
        assert.notEqual(learning.listLearningReviews('owner').reviews.find(r => r.id === review.id)?.status, 'completed');
        db.prepare('UPDATE bots SET generation=1,user_id=\'owner\' WHERE id=\'alpha\'').run();
        const current = db.prepare('SELECT status FROM knowledge_learning_reviews WHERE id=?').get(review.id) as any;
        if (current.status === 'running')
            learning.cancelLearningReview('owner', review.id);
    }
});
test('restart cancels abandoned running reviews without replay; queued intent survives', async () => {
    message('Always cite sources.');
    patch({ memoryTurnInterval: 1 });
    const abandoned = turn()!;
    db.prepare("UPDATE knowledge_learning_reviews SET status='running',claim='dead-host' WHERE id=?").run(abandoned.id);
    jobs.beginJob(abandoned.jobId);
    learning.recoverLearningReviews();
    assert.equal(learning.listLearningReviews('owner').reviews[0].status, 'cancelled');
    const queued = turn()!;
    learning.recoverLearningReviews();
    assert.equal(learning.listLearningReviews('owner').reviews[0].status, 'queued');
    assert.equal((await learning.runLearningReview(queued.id))?.status, 'completed');
});
test('minimum review input fails once with sizes and does not requeue on unchanged intervals', async () => {
    assert.equal(learning.reviewInputBudget(settings.LEARNING_DEFAULTS, 1000000), 32000);
    assert.equal(learning.reviewInputBudget(settings.LEARNING_DEFAULTS, 200000), 32000);
    assert.equal(learning.reviewInputBudget(settings.LEARNING_DEFAULTS, null), 32000);
    assert.equal(learning.reviewInputBudget({ ...settings.LEARNING_DEFAULTS, maxInputTokens: -1 }, 200000), 0);
    message('Always verify.');
    patch({ memoryTurnInterval: 1, skillIterationInterval: 1, maxInputTokens: 10 });
    const review = turn()!;
    let calls = 0;
    learning.configureLearningModelExecutor(async () => { calls++; return call('list_skills', {}); });
    const result = await learning.runLearningReview(review.id);
    assert.equal(calls, 0);
    assert.equal(result?.status, 'failed');
    assert.match(result?.error ?? '', /input too large: minimum \d+ estimated tokens; input budget 10 tokens/);
    const count = () => learning.listLearningReviews('owner').reviews.length;
    for (let n = 0; n < 20; n++) { message(`A later observation ${n}.`); assert.equal(turn(), undefined); }
    learning.recoverLearningReviews();
    assert.equal(await learning.runLearningReview(review.id), undefined);
    assert.equal(count(), 1); assert.equal(calls, 0);
    const { spawnSync } = await import('node:child_process');
    const restarted = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `
        import assert from 'node:assert/strict';
        globalThis.fetch = async () => { throw Error('No network in restart fixture'); };
        const {db} = await import('./server/src/db.ts');
        const jobs = await import('./server/src/agent/jobs.ts');
        const learning = await import('./server/src/agent/learning.ts');
        learning.configureAutomaticReviewLimits({cooldownMs:0,dailyCap:Infinity});
        learning.recoverLearningReviews();
        const job = jobs.acceptJob('alpha',{type:'user',text:'A turn after restart'});
        jobs.beginJob(job.id);jobs.finishJob(job.id,true);
        assert.equal(learning.onLearningTurn({userId:'owner',botId:'alpha',jobId:job.id,triggerType:'user',depth:0,generation:1,model:'grok-test',provider:'direct',finalText:'Done',iterations:1,status:'completed',messagesSnapshot:[]}),undefined);
        assert.equal(db.prepare('SELECT count(*) n FROM knowledge_learning_reviews').get().n,1);
        db.close();
    `], { env: process.env, encoding: 'utf8', timeout: 20000 });
    assert.equal(restarted.status, 0, restarted.stderr);
    const otherBot = botTurn('beta'); assert.ok(otherBot, 'a failure on alpha does not suppress another bot');
    learning.cancelLearningReview('owner', otherBot.id);
    // A changed budget permits a fresh attempt; the failed input stays terminal.
    patch({ maxInputTokens: 32000 });
    learning.configureLearningModelExecutor(async () => { calls++; return final(); });
    const recovered = turn()!; assert.ok(recovered);
    assert.equal((await learning.runLearningReview(recovered.id))?.status, 'completed');
    assert.equal(calls, 1);
});
test('auxiliary routing is explicit, digests only when changed and never falls back across providers', async () => {
    message('Always verify.');
    patch({ memoryTurnInterval: 1, auxiliaryProvider: 'openrouter' });
    const rejected = turn()!;
    let calls = 0;
    learning.configureLearningModelExecutor(async () => { calls++; return final(); });
    assert.equal((await learning.runLearningReview(rejected.id))?.status, 'cancelled');
    assert.equal(calls, 0);
    patch({ auxiliaryProvider: null, auxiliaryModel: 'explicit-test-model' });
    const snapshot = Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `Message ${i}` }));
    const routed = turn({ messagesSnapshot: snapshot })!;
    let body: any;
    learning.configureLearningModelExecutor(async (b) => { body = b; return final(); });
    assert.equal((await learning.runLearningReview(routed.id))?.status, 'completed');
    assert.equal(body.model, 'explicit-test-model');
    assert.match(body.input[0].content, /Earlier conversation digest/);
});
test('foreground package resources version atomically, exact file read guards, locks, pins and rollback', () => {
    const evidence = [message('Use the report template.')];
    const skill = skills.createSkill('owner', 'alpha', { ...seed, resources: { 'templates/report.md': 'Old template', 'scripts/check.mjs': 'console.log(1)' } });
    const ctx = {...management(false),actor:'foreground'};
    access.withManagement(ctx, () => { assert.throws(() => skills.manageSkill('owner', 'alpha', { action: 'write_file', skillId: skill.id, expectedRevision: 1, filePath: 'templates/report.md', fileContent: 'New template', reason: 'template', evidence }), /Read the current target/); skills.readSkillForBot('owner', 'alpha', skill.id, { filePath: 'templates/report.md' }); skills.manageSkill('owner', 'alpha', { action: 'write_file', skillId: skill.id, expectedRevision: 1, filePath: 'templates/report.md', fileContent: 'New template', reason: 'template', evidence }); });
    const restored = skills.rollbackSkill('owner', skill.id, 1, 2);
    assert.equal(restored.resources['templates/report.md'], 'Old template');
    assert.equal(restored.resources['scripts/check.mjs'], 'console.log(1)');
    assert.equal(restored.revision, 3);
    const locked = skills.updateSkill('owner', skill.id, { locked: true, pinned: true }, 3);
    access.withManagement(management(), () => { skills.readSkillForBot('owner', 'alpha', skill.id); assert.throws(() => skills.manageSkill('owner', 'alpha', { action: 'update', skillId: skill.id, expectedRevision: locked.revision, body: 'rewrite', reason: 'bad', evidence }), /locked/); });
    assert.throws(() => skills.resources({ 'scripts/../escape.sh': 'oops' }), /Invalid/);
});
test('unattended batches stage destructive changes atomically, while attended refinement can directly replace', async () => {
    const evidence = [message('Always prefer brief reports.')];
    const first = memory.saveMemory('owner', 'alpha', { text: 'User prefers detailed reports.', evidence }).memory!;
    const second = memory.saveMemory('owner', 'alpha', { text: 'User works in London.', evidence }).memory!;
    const job = jobs.acceptJob('alpha', { type: 'learning-review' });
    const tool = LEARNING_TOOLS.find(t => t.name === 'manage_memory')!;
    const result = await access.withManagement({ ...management(), jobId: job.id }, () => tool.impl({ action: 'batch', operations: [{ action: 'replace', memory_id: first.id, expected_revision: 1, text: 'User prefers brief reports.', evidence }, { action: 'remove', memory_id: second.id, expected_revision: 1 }] }, jobCtx(job.id)));
    assert.equal(result.isError, undefined);
    assert.equal(memory.listMemoryChanges('owner', 'alpha').length, 2);
    assert.equal(memory.listMemories('owner', 'alpha').length, 2);
    const failed = await access.withManagement({ ...management(), jobId: job.id }, () => tool.impl({ action: 'batch', operations: [{ action: 'remove', memory_id: first.id, expected_revision: 1 }, { action: 'remove', memory_id: second.id, expected_revision: 99 }] }, jobCtx(job.id)));
    assert.equal(failed.isError, true);
    assert.equal(memory.listMemoryChanges('owner', 'alpha').length, 2);
    access.withManagement(management(false), () => memory.manageMemory('owner', 'alpha', { action: 'replace', memoryId: first.id, expectedRevision: 1, text: 'User prefers brief reports.', evidence }));
    assert.equal(memory.listMemories('owner', 'alpha').some(m => m.text === 'User prefers brief reports.'), true);
});
function connectionJob(parentJobId: string, explicitSeq = true) {
    const cardSeq = ++seq;
    const job = jobs.acceptJob('alpha', { type: 'system', text: 'Connection resolved; continue.', parentJobId, ...(explicitSeq ? { connectionCardSeq: cardSeq } : {}) });
    db.prepare("INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES('alpha',1,?,?,'card',?,?)").run(cardSeq, cardSeq, JSON.stringify({ type: 'card', card: 'connect', status: 'connected', jobId: parentJobId, answerJobId: job.id }), Date.now());
    return job.id;
}
const attendanceCases: { name: string; create: () => string; unattended: boolean; depth?: number; refine?: boolean }[] = [
    { name: 'depth-zero routine', create: () => jobs.acceptJob('alpha', { type: 'routine', routineId: 'daily', name: 'Daily', prompt: 'Review' }).id, unattended: true },
    { name: 'depth-zero bot delegation', create: () => jobs.acceptJob('alpha', { type: 'bot', fromBotId: 'beta', text: 'Review', depth: 0 }).id, unattended: true },
    { name: 'depth-zero native tool job', create: () => jobs.acceptJob('alpha', { type: 'native-tool', name: 'SWARM_APPS_EXECUTE', args: {}, callId: 'native' }).id, unattended: true },
    { name: 'depth-zero system workflow', create: () => jobs.acceptJob('alpha', { type: 'system', text: 'Work', workflowId: 'workflow' }).id, unattended: true },
    { name: 'system goal with human parent', create: () => jobs.acceptJob('alpha', { type: 'system', text: 'Continue goal', parentJobId: jobs.acceptJob('alpha', { type: 'user', text: 'Start goal' }).id }).id, unattended: true },
    { name: 'resumed internal system', create: () => jobs.acceptJob('alpha', { type: 'resume', parentJobId: jobs.acceptJob('alpha', { type: 'system', audience: 'internal', text: 'Internal work' }).id }).id, unattended: true },
    { name: 'nested resumed routine', create: () => jobs.acceptJob('alpha', { type: 'resume', parentJobId: jobs.acceptJob('alpha', { type: 'resume', parentJobId: jobs.acceptJob('alpha', { type: 'routine', routineId: 'daily' }).id }).id }).id, unattended: true },
    { name: 'human job despite nonzero depth', create: () => jobs.acceptJob('alpha', { type: 'user', text: 'Correct my memories' }).id, unattended: false, depth: 1 },
    { name: 'resumed human despite nonzero depth', create: () => jobs.acceptJob('alpha', { type: 'resume', parentJobId: jobs.acceptJob('alpha', { type: 'user', text: 'Correct my memories' }).id }).id, unattended: false, depth: 1 },
    { name: 'human connection continuation', create: () => connectionJob(jobs.acceptJob('alpha', { type: 'user', text: 'Correct my memories' }).id), unattended: false },
    { name: 'human connection continuation without explicit card seq', create: () => connectionJob(jobs.acceptJob('alpha', { type: 'user', text: 'Correct my memories' }).id, false), unattended: false },
    { name: 'internal connection continuation', create: () => connectionJob(jobs.acceptJob('alpha', { type: 'system', audience: 'internal', text: 'Work' }).id), unattended: true },
    { name: 'missing resume parent', create: () => jobs.acceptJob('alpha', { type: 'resume', parentJobId: 'missing' }).id, unattended: true },
    { name: 'foreign Bot resume parent', create: () => jobs.acceptJob('alpha', { type: 'resume', parentJobId: jobs.acceptJob('beta', { type: 'user', text: 'Other Bot' }).id }).id, unattended: true },
    { name: 'foreign owner resume parent', create: () => {
        const parent = jobs.acceptJob('alpha', { type: 'user', text: 'Prior owner' });
        db.prepare('UPDATE agent_jobs SET user_id=? WHERE id=?').run('other', parent.id);
        return jobs.acceptJob('alpha', { type: 'resume', parentJobId: parent.id }).id;
    }, unattended: true },
    { name: 'cyclic resume ancestry', create: () => {
        const first = jobs.acceptJob('alpha', { type: 'resume' });
        const second = jobs.acceptJob('alpha', { type: 'resume', parentJobId: first.id });
        db.prepare('UPDATE agent_jobs SET trigger=? WHERE id=?').run(JSON.stringify({ type: 'resume', parentJobId: second.id }), first.id);
        return second.id;
    }, unattended: true },
    { name: 'invalid resume ancestor', create: () => jobs.acceptJob('alpha', { type: 'resume', parentJobId: jobs.acceptJob('alpha', []).id }).id, unattended: true },
    { name: 'explicit attended refine context overrides routine origin', create: () => jobs.acceptJob('alpha', { type: 'routine', routineId: 'daily' }).id, unattended: false, refine: true },
];
for (const scenario of attendanceCases) test(`legacy memory tools respect durable attendance: ${scenario.name}`, async () => {
    const evidence = [message('User prefers concise reports and works in London.')];
    const first = memory.saveMemory('owner', 'alpha', { text: 'User prefers detailed reports.', evidence }).memory!;
    const second = memory.saveMemory('owner', 'alpha', { text: 'User works in London.', evidence }).memory!;
    const jobId = scenario.create();
    const ctx = { ...jobCtx(jobId), depth: scenario.depth ?? 0 };
    const invoke = async () => {
        const correction = await KNOWLEDGE_TOOLS.find(t => t.name === 'correct_memory')!.impl({ memory_id: first.id, expected_revision: 1, text: 'User prefers concise reports.', evidence }, ctx);
        const removal = await KNOWLEDGE_TOOLS.find(t => t.name === 'forget_memory')!.impl({ memory_id: second.id, expected_revision: 1 }, ctx);
        assert.equal(correction.isError, undefined, correction.output);
        assert.equal(removal.isError, undefined, removal.output);
    };
    if (scenario.refine)
        await access.withManagement({ ...management(false), actor: 'refine', jobId }, invoke);
    else
        await invoke();
    const changes = memory.listMemoryChanges('owner', 'alpha');
    const active = memory.listMemories('owner', 'alpha');
    if (scenario.unattended) {
        assert.deepEqual(changes.map(c => c.action).sort(), ['remove', 'replace']);
        assert.ok(changes.every(c => c.status === 'pending' && c.runId === jobId));
        assert.deepEqual(active.map(m => m.id).sort(), [first.id, second.id].sort());
        assert.equal(active.find(m => m.id === first.id)?.text, first.text);
    }
    else {
        assert.equal(changes.length, 0);
        assert.deepEqual(active.map(m => m.text), ['User prefers concise reports.']);
        assert.ok(active.every(m => m.id !== first.id && m.id !== second.id));
    }
});
test('memory approval rejects stale source/base and never revives forgotten facts', () => {
    const evidence = [message('User prefers concise reports.')];
    const m = memory.saveMemory('owner', 'alpha', { text: 'User prefers detailed reports.', evidence }).memory!;
    const change = memory.stageMemoryChange('owner', 'alpha', { action: 'replace', memoryId: m.id, expectedRevision: 1, text: 'User prefers concise reports.', evidence });
    memory.forgetMemory('owner', m.id, 1);
    assert.throws(() => memory.resolveMemoryChange('owner', change.id, 'approve', 1), /changed/);
    assert.equal(memory.listMemoryChanges('owner', 'alpha')[0].status, 'pending');
    assert.equal(memory.listMemories('owner', 'alpha').length, 0);
    assert.equal(memory.resolveMemoryChange('owner', change.id, 'reject', 1).status, 'rejected');
});
test('private/project/account grants expose only current authorized knowledge and revoke immediately', () => {
    const evidence = [message('The project uses source citations.')];
    const m = memory.saveMemory('owner', 'alpha', { text: 'Project requires source citations.', evidence, target: 'environment' }).memory!;
    const s = skills.createSkill('owner', 'alpha', seed);
    assert.equal(learning.learningContext('owner', 'beta').includes(s.id), false);
    skills.setSkillScope('owner', s.id, { expectedRevision: 1, scope: 'project', projectId: 'p1', botIds: ['beta'] });
    memory.setMemoryScope('owner', m.id, { expectedRevision: 1, scope: 'account' });
    assert.match(learning.learningContext('owner', 'beta'), new RegExp(s.id));
    assert.match(learning.learningContext('owner', 'beta'), /revision 2/);
    assert.equal(learning.learningContext('other', 'foreign').includes(s.id), false);
    skills.setSkillScope('owner', s.id, { expectedRevision: 2, scope: 'private' });
    assert.equal(learning.learningContext('owner', 'beta').includes(s.id), false);
    assert.throws(() => skills.setSkillScope('owner', s.id, { expectedRevision: 3, scope: 'project', projectId: 'p', botIds: ['foreign'] }), /Not found/);
    assert.throws(() => skills.readSkillForBot('owner', 'beta', s.id), /Not found/);
});
test('tool observations route to environment and cannot masquerade as human preferences', () => {
    const n = ++seq;
    db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES(?,1,?,?,\'tool-call\',?,?)').run('alpha', n, n, JSON.stringify({ type: 'tool-call', status: 'done', callId: 'observed-tool', name: 'inspect', summary: 'Project endpoint is /v2/reports.' }), Date.now());
    const evidence = sessions.refsOnly(sessions.validateEvidence('owner', 'alpha', [{ botId: 'alpha', generation: 1, seq: n, kind: 'tool' }]));
    assert.throws(() => memory.saveMemory('owner', 'alpha', { text: 'User prefers reports.', evidence }), /human/);
    const saved = memory.saveMemory('owner', 'alpha', { text: 'Project endpoint is /v2/reports.', evidence, target: 'environment' }).memory!;
    assert.equal(saved.evidenceKind, 'tool');
    assert.equal(sessions.readMessageWindow('owner', 'alpha', evidence[0]).some(m => m.role === 'tool'), true);
});
test('curator defers first run, uses upstream idle/stale/archive defaults and protects pins/locks/routines', () => {
    const archive = skills.createSkill('owner', 'alpha', { ...seed, name: 'Obsolete workflow' });
    const pinned = skills.createSkill('owner', 'alpha', { ...seed, name: 'Pinned workflow', pinned: true });
    const locked = skills.createSkill('owner', 'alpha', { ...seed, name: 'Locked workflow', locked: true });
    const routine = skills.createSkill('owner', 'alpha', { ...seed, name: 'Scheduled workflow' });
    db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,created_at) VALUES(?,?,?,?,?,?,?)').run('routine', 'alpha', 'Weekly', `Read ${routine.id}`, '0 0 * * 1', 'UTC', 1);
    const first = Date.now();
    assert.equal(curator.curateSkills('owner', 'alpha', first).deferred, true);
    const stale = curator.curateSkills('owner', 'alpha', first + 15 * 86400000);
    assert.deepEqual(stale.stale, [archive.id]);
    const result = curator.curateSkills('owner', 'alpha', first + 31 * 86400000);
    assert.deepEqual(result.archived, [archive.id]);
    assert.match(skills.listSkillHistory('owner',archive.id)[0].actor,/^curator:/);
    for (const s of [pinned, locked, routine])
        assert.equal(skills.getSkill('owner', s.id).deleted, false);
    assert.equal(skills.rollbackSkill('owner', archive.id, 1, 2).deleted, false);
});
test('shared knowledge revision/revocation during a review cancels its next publication', async () => {
    const shared = skills.createSkill('owner', 'beta', seed);
    skills.setSkillScope('owner', shared.id, { expectedRevision: 1, scope: 'account' });
    message('Always cite current sources.');
    patch({ memoryTurnInterval: 1 });
    const review = turn()!;
    learning.configureLearningModelExecutor(async () => { skills.setSkillScope('owner', shared.id, { expectedRevision: 2, scope: 'private' }); return call('manage_skill', { action: 'create', expected_revision: 0, name: 'Unsafe new workflow', description: 'Stale shared source', body: 'Do something', reason: 'stale', evidence: [] }); });
    const result = await learning.runLearningReview(review.id);
    assert.equal(result?.status, 'cancelled');
    assert.match(result?.error ?? '', /sharing grant/);
    assert.equal(skills.listSkills('owner', 'alpha').length, 0);
});
test('model curator stages managed unprotected package archives and owner can recover', () => {
    const now = Date.now();
    const source = skills.createSkill('owner', 'alpha', { ...seed, name: 'Old narrow research' });
    db.prepare('UPDATE skills SET created_at=? WHERE id=?').run(now - 40 * 86400000, source.id);
    const pinned = skills.createSkill('owner', 'alpha', { ...seed, name: 'Protected research', pinned: true });
    access.withManagement({ ...management(), actor: 'curator' }, () => { skills.readSkillForBot('owner', 'alpha', source.id); const archived = skills.manageSkill('owner', 'alpha', { action: 'archive', skillId: source.id, expectedRevision: 1, reason: 'Absorbed into class workflow', evidence: [] }); assert.equal(archived.activated,false);assert.equal(archived.proposal?.status,'pending'); skills.readSkillForBot('owner', 'alpha', pinned.id); assert.throws(() => skills.manageSkill('owner', 'alpha', { action: 'update', skillId: pinned.id, expectedRevision: 1, body: 'Changed', reason: 'unsafe', evidence: [] }), /protected/); });
    assert.equal(skills.getSkill('owner',source.id).deleted,false);
    const proposal=skills.listSkillProposals('owner','alpha')[0];
    skills.resolveSkillProposal('owner',proposal.id,'approve',1);
    assert.equal(skills.rollbackSkill('owner', source.id, 1, 2).deleted, false);
});
test('new ownership starts fresh counters while stale prior owner review settles cancelled', async () => {
    message('Always verify sources.');
    patch({ memoryTurnInterval: 1 });
    const review = turn()!;
    learning.configureLearningModelExecutor(async () => { db.prepare('UPDATE bots SET user_id=\'other\' WHERE id=\'alpha\'').run(); return final(); });
    assert.equal((await learning.runLearningReview(review.id))?.status, 'cancelled');
    await learning.beforeForegroundTurn('other', 'alpha');
    assert.equal((db.prepare('SELECT user_id,memory_turns FROM knowledge_learning_state WHERE bot_id=\'alpha\'').get() as any).user_id, 'other');
});
test('completion outbox failures propagate and roll back marker/counters, while stale epochs retain counters for a later sweep', async () => {
    const evidence = [message('Always verify citations.')];
    patch({ memoryTurnInterval: 1 });
    db.exec("CREATE TRIGGER fail_learning_enqueue BEFORE INSERT ON knowledge_learning_reviews BEGIN SELECT RAISE(ABORT,'injected_enqueue_failure'); END");
    assert.throws(() => turn(), /injected_enqueue_failure/);
    assert.equal((db.prepare('SELECT count(*) n FROM knowledge_learning_turns').get() as any).n, 0);
    db.exec('DROP TRIGGER fail_learning_enqueue');
    const epoch = learning.learningForegroundEpoch('owner', 'alpha');
    await learning.beforeForegroundTurn('owner', 'alpha');
    assert.equal(turn({ foregroundEpoch: epoch }), undefined);
    assert.equal(learning.listLearningReviews('owner').reviews.length, 0);
    assert.equal((db.prepare('SELECT count(*) n FROM knowledge_learning_turns').get() as any).n, 1);
    assert.equal((db.prepare("SELECT memory_turns FROM knowledge_learning_state WHERE bot_id='alpha'").get() as any).memory_turns, 1);
    const sourceSnapshot = learning.learningSourceSnapshot('alpha', 1);
    db.prepare('UPDATE rows SET body=? WHERE bot_id=? AND seq=?').run(JSON.stringify({ type: 'message', role: 'user', text: 'Edited source' }), 'alpha', evidence[0].seq);
    assert.equal(turn({ sourceSnapshot }), undefined);
});
test('model-directed passive corrections handle low-overlap changed values without adding contradictory active facts', () => {
    const evidence = [message('Timezone is EST now; remember this.')];
    const original = memory.saveMemory('owner', 'alpha', { text: 'Timezone is PST.', evidence }).memory!;
    const learned = memory.learnMemory('owner', 'alpha', { text: 'Timezone is EST.', evidence, replacesMemoryId: original.id });
    assert.ok('change' in learned);
    assert.equal(memory.listMemories('owner', 'alpha').length, 1);
    assert.equal(memory.listMemoryChanges('owner', 'alpha')[0].memoryId, original.id);
});
test('explicit refine preempts an automatic review and runs attended direct memory replacement', async () => {
    const evidence = [message('Always prefer concise reports.')];
    const saved = memory.saveMemory('owner', 'alpha', { text: 'User prefers detailed reports.', evidence }).memory!;
    patch({ memoryTurnInterval: 1 });
    const automatic = turn()!;
    db.prepare('INSERT INTO llm_items(bot_id,generation,idx,item) VALUES(?,1,0,?)').run('alpha', JSON.stringify({ role: 'system', content: 'Native fixture system; evidence only, no real sends.' }));
    const refine = learning.refineLearning('owner', 'alpha');
    assert.notEqual(automatic.id, refine.id);
    assert.equal(learning.listLearningReviews('owner').reviews.find(r => r.id === automatic.id)?.status, 'cancelled');
    let n = 0;
    learning.configureLearningModelExecutor(async () => ++n === 1 ? call('manage_memory', { action: 'replace', memory_id: saved.id, expected_revision: 1, text: 'User prefers concise reports.', evidence }) : final());
    assert.equal((await learning.runLearningReview(refine.id))?.status, 'completed');
    assert.equal(memory.listMemoryChanges('owner', 'alpha').length, 0);
    assert.equal(memory.listMemories('owner', 'alpha')[0].text, 'User prefers concise reports.');
});
test('foreground skill management resets only iterations through its own round', async () => {
    const evidence = [message('Always verify sources.')];
    patch({ skillIterationInterval: 10, memoryTurnInterval: 0 });
    const job = jobs.acceptJob('alpha', { type: 'user', text: 'Improve research' });
    jobs.beginJob(job.id);
    const tool = LEARNING_TOOLS.find(t => t.name === 'manage_skill')!;
    const ctx = { ...jobCtx(job.id), learningIteration: 7 };
    assert.equal((await tool.impl({ action: 'create', expected_revision: 0, ...seed, reason: 'Reusable workflow', evidence }, ctx)).isError, undefined);
    jobs.finishJob(job.id, true);
    learning.onLearningTurn({ userId: 'owner', botId: 'alpha', jobId: job.id, triggerType: 'user', depth: 0, generation: 1, model: 'grok-test', provider: 'direct', finalText: 'Done', iterations: 10, status: 'completed' });
    assert.equal((db.prepare('SELECT skill_iterations FROM knowledge_learning_state WHERE bot_id=\'alpha\'').get() as any).skill_iterations, 3);
    assert.equal(learning.listLearningReviews('owner').reviews.length, 0);
});
test('curator proposals carry exact skill sources and approve without invented human messages', () => {
    const source = skills.createSkill('owner', 'alpha', seed);
    patch({ skillApproval: true });
    let proposal: any;
    access.withManagement({ ...management(), actor: 'curator' }, () => { skills.readSkillForBot('owner', 'alpha', source.id); proposal = skills.manageSkill('owner', 'alpha', { action: 'create', expectedRevision: 0, name: 'Research class workflow', description: 'Research workflow umbrella', body: 'Verify and cite original sources.', reason: 'Consolidate class-level knowledge', evidence: [] }).proposal; });
    assert.ok(proposal);
    const listed = skills.listSkillProposals('owner', 'alpha')[0];
    assert.equal(listed.actor, 'curator');
    assert.equal(listed.sourceVersions[0].skillId, source.id);
    assert.equal(skills.resolveSkillProposal('owner', proposal.id, 'approve', 0).status, 'approved');
});
test('unavailable provider usage is distinct from estimated budget enforcement', async () => {
    message('Always verify.');
    patch({ memoryTurnInterval: 1, maxInputTokens: 20000 });
    const review = turn()!;
    learning.configureLearningModelExecutor(async () => ({ output_text: 'Nothing to save.', output: [] }));
    const result = await learning.runLearningReview(review.id);
    assert.equal(result?.status, 'completed');
    assert.equal(result?.inputTokens, 0);
    assert.equal(result?.usageStatus, 'unavailable');
    assert.ok(result!.budgetInputTokens > 0);
});
test('learning HTTP contract guards settings, memory approval, packages and owner scopes', async () => {
    const { learningApi } = await import('../server/src/routes-learning.js');
    const { randomBytes, createHash } = await import('node:crypto');
    function cookie(user: string) { const raw = randomBytes(32).toString('hex'), at = Date.now(); db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at,last_seen_at,authenticated_at) VALUES(?,?,?,?,?,?)').run(createHash('sha256').update(raw).digest('hex'), user, at, at + 60000, at, at); return `swarm_session=${raw}`; }
    const own = cookie('owner'), foreign = cookie('other');
    const request = (url: string, method = 'GET', data?: any, token = own) => learningApi.request(url, { method, headers: { cookie: token, 'Content-Type': 'application/json' }, ...(data ? { body: JSON.stringify(data) } : {}) });
    assert.equal((await learningApi.request('/settings')).status, 401);
    assert.equal((await request('/settings?botId=alpha', 'GET', undefined, foreign)).status, 404);
    const initial = await (await request('/settings?botId=alpha')).json();
    assert.equal(initial.settings.skillApproval, false);
    assert.equal(initial.accountRevision, 0);
    assert.equal((await request('/settings', 'PATCH', { botId: 'alpha', expectedRevision: 0, settings: { skillApproval: true } })).status, 200);
    const reset = await request('/settings', 'PATCH', { botId: 'alpha', expectedRevision: 1, settings: {} });
    assert.equal((await reset.json()).settings.skillApproval, false);
    const evidence = [message('Always prefer short reports.')];
    const saved = memory.saveMemory('owner', 'alpha', { text: 'User prefers long reports.', evidence }).memory!;
    const pending = memory.stageMemoryChange('owner', 'alpha', { action: 'replace', memoryId: saved.id, expectedRevision: 1, text: 'User prefers short reports.', evidence });
    assert.equal((await (await request('/bots/alpha/memory-changes')).json()).changes[0].status, 'pending');
    assert.equal((await request(`/memory-changes/${pending.id}/review`, 'POST', { decision: 'approve', expectedBaseRevision: 9 })).status, 409);
    assert.equal((await request(`/memory-changes/${pending.id}/review`, 'POST', { decision: 'approve', expectedBaseRevision: 1 })).status, 200);
    const skill = skills.createSkill('owner', 'alpha', seed);
    const update = await request(`/skills/${skill.id}`, 'PATCH', { expectedRevision: 1, resources: { 'templates/report.md': '# Report' }, pinned: true });
    assert.equal(update.status, 200);
    assert.equal((await update.json()).skill.resources['templates/report.md'], '# Report');
    assert.equal((await request(`/skills/${skill.id}/scope`, 'PATCH', { expectedRevision: 2, scope: 'project', projectId: 'client', botIds: ['foreign'] })).status, 404);
    assert.equal((await request('/bots/foreign/context')).status, 404);
    const refine = await request('/bots/alpha/refine', 'POST', {});
    assert.equal(refine.status, 202);
    const reviewed = (await refine.json()).review;
    assert.equal(typeof reviewed.settingsRevision, 'string');
    assert.equal((await request(`/reviews/${reviewed.id}/cancel`, 'POST', {})).status, 200);
});
test('migration-held owners are excluded from learning dispatch, recovery and curator writes', async () => {
    const { spawnSync } = await import('node:child_process');
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'learning-held-'));
    try {
        const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `
  import assert from 'node:assert/strict';globalThis.fetch=async()=>{throw new Error('No network');};
  const {db}=await import('./server/src/db.ts');await import('./server/src/db-config.ts');
  const jobs=await import('./server/src/agent/jobs.ts');const learning=await import('./server/src/agent/learning.ts');
  const {patchLearningSettings}=await import('./server/src/knowledge/settings.ts');const {holdLegacyDatabase,assertLegacyDatabaseFences}=await import('./server/src/platform/legacy-database-fence.ts');
  const user='usr_held_learning_12345678';db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,1)').run(user,'held@test.invalid','Held');
  for(const id of ['queued','running']){db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES(?,?,?,1,1)').run(id,user,id);}
  patchLearningSettings(user,{expectedRevision:0,settings:{memoryTurnInterval:1}});
  for(const botId of ['queued','running']){const job=jobs.acceptJob(botId,{type:'user',text:'Source'});jobs.beginJob(job.id);jobs.finishJob(job.id,true);const review=learning.onLearningTurn({userId:user,botId,jobId:job.id,triggerType:'user',depth:0,generation:1,model:'grok-test',provider:'direct',finalText:'Done',iterations:1,status:'completed'});if(botId==='running'){jobs.beginJob(review.jobId);db.prepare("UPDATE knowledge_learning_reviews SET status='running',claim='old-host' WHERE id=?").run(review.id);}}
  holdLegacyDatabase(db,user,'migration:learning:12345678','1');assertLegacyDatabaseFences(db);
  const snapshot=()=>JSON.stringify({reviews:db.prepare('SELECT * FROM knowledge_learning_reviews ORDER BY id').all(),jobs:db.prepare('SELECT * FROM agent_jobs ORDER BY id').all(),state:db.prepare('SELECT * FROM knowledge_learning_state ORDER BY bot_id').all()});const before=snapshot();
  learning.configureLearningModelExecutor(async()=>{throw new Error('Held dispatch must not execute');});learning.recoverLearningReviews();for(const r of learning.listLearningReviews(user).reviews)await learning.runLearningReview(r.id);const stop=learning.startLearningRuntime();stop();assert.equal(snapshot(),before);assertLegacyDatabaseFences(db);db.close();console.log('held learning invariant passed');
 `], { cwd: path.resolve(import.meta.dirname, '..'), env: { ...process.env, DB_PATH: path.join(fixture, 'held.db'), FILES_DIR: path.join(fixture, 'files') }, encoding: 'utf8', timeout: 20000, maxBuffer: 2 * 1024 * 1024 });
        assert.equal(child.status, 0, child.stdout + child.stderr);
        assert.match(child.stdout, /held learning invariant passed/);
    }
    finally {
        fs.rmSync(fixture, { recursive: true, force: true });
    }
});
test('opt-in model curator proposes consolidation and archive without unevaluated activation', async () => {
    const source = skills.createSkill('owner', 'alpha', { ...seed, name: 'Narrow citation workflow' });
    db.prepare('UPDATE skills SET created_at=? WHERE id=?').run(Date.now() - 40 * 86400000, source.id);
    patch({ curatorConsolidate: true, curatorIntervalHours: 0, curatorMinIdleHours: 0 });
    assert.equal(learning.curateLearning('owner', 'alpha').deferred, true);
    assert.equal(learning.curateLearning('owner', 'alpha').deferred, false);
    const review = learning.listLearningReviews('owner').reviews[0];
    assert.equal(review.reason, 'curator');
    let n = 0;
    learning.configureLearningModelExecutor(async (b) => {
        n++;
        if (n === 1) {
            assert.match(b.input.at(-1).content, /UMBRELLA-BUILDING/);
            return call('read_skill', { skill_id: source.id });
        }
        if (n === 2)
            return call('manage_skill', { action: 'create', expected_revision: 0, name: 'Research and citations', description: 'Research class-level workflow', body: 'Verify original sources before writing and cite every factual claim.', reason: 'Consolidate reusable citation method', evidence: [] });
        if (n === 3)
            return call('manage_skill', { action: 'archive', skill_id: source.id, expected_revision: 1, reason: 'Fully absorbed into the class workflow', evidence: [] });
        return final();
    });
    assert.equal((await learning.runLearningReview(review.id))?.status, 'completed');
    assert.equal(skills.getSkill('owner', source.id).deleted, false);
    assert.equal(skills.listSkills('owner', 'alpha').some(s => s.name === 'Research and citations'), false);
    const proposals=skills.listSkillProposals('owner','alpha');
    assert.equal(proposals.length,2);
    for(const p of proposals)assert.equal(p.status,'pending');
});
test('attended refinement batches complete after direct replacements and removals', async () => {
    const evidence = [message('Always prefer concise reports and remove the old project.')];
    const first = memory.saveMemory('owner', 'alpha', { text: 'User prefers detailed reports.', evidence }).memory!, second = memory.saveMemory('owner', 'alpha', { text: 'User works on the old project.', evidence }).memory!;
    db.prepare('INSERT INTO llm_items(bot_id,generation,idx,item) VALUES(?,1,0,?)').run('alpha', JSON.stringify({ role: 'system', content: 'Native fixture system.' }));
    const review = learning.refineLearning('owner', 'alpha');
    let n = 0;
    learning.configureLearningModelExecutor(async () => ++n === 1 ? call('manage_memory', { action: 'batch', operations: [{ action: 'replace', memory_id: first.id, expected_revision: 1, text: 'User prefers concise reports.', evidence }, { action: 'remove', memory_id: second.id, expected_revision: 1 }] }) : final());
    assert.equal((await learning.runLearningReview(review.id))?.status, 'completed');
    assert.equal(memory.listMemories('owner', 'alpha').length, 1);
    assert.equal(memory.listMemoryChanges('owner', 'alpha').length, 0);
});
test('subscription reviews retain the parent route and return each management round to the detached loop', async () => {
    const { selectCli } = await import('../server/src/cli/store.js');
    selectCli('owner', 'codex');
    try {
        message('Always verify sources.');
        patch({ memoryTurnInterval: 1 });
        const review = turn({ model: 'codex/default', provider: 'codex-cli' })!;
        let calls = 0;
        learning.configureLearningModelExecutor(async (body) => { assert.equal(body.model, 'codex/default'); assert.equal(body.swarm_management_review, true); assert.equal(body.tools.some((t: any) => t.name === 'send_to_bot'), false); return ++calls === 1 ? { ...call('list_skills', {}), billing: 'subscription', usage_status: 'complete' } : { ...final(), billing: 'subscription', usage_status: 'complete' }; });
        const result = await learning.runLearningReview(review.id);
        assert.equal(result?.status, 'completed');
        assert.equal(result?.provider, 'codex-cli');
        assert.equal(calls, 2);
    }
    finally {
        selectCli('owner', null);
    }
});
test('CLI management envelope disables native MCP dispatch and permits validated Responses-style tool calls', async () => {
    const { prepareCliRequest } = await import('../server/src/cli/responses.js');
    const body = { model: 'codex/default', input: [{ role: 'user', content: 'Review sourced knowledge.' }], tools: [{ type: 'function', name: 'read_skill', description: 'Read current skill', parameters: { type: 'object', properties: { skill_id: { type: 'string' } }, required: ['skill_id'] } }] };
    const normal = prepareCliRequest(body, true);
    assert.equal(normal.nativeTools?.[0].name, 'read_skill');
    const review = prepareCliRequest({ ...body, swarm_management_review: true }, true);
    assert.equal(review.nativeTools, undefined);
    assert.deepEqual(review.actionNames, ['read_skill']);
    assert.equal(review.schema.properties.tool_calls.maxItems, 32);
    assert.match(review.prompt, /JSON tool_calls/);
});
test('routed dialogue digest preserves originating system instructions separately', () => {
    const history = [{ role: 'system', content: 'Preserve the native owner and policy context.' }, ...Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `Dialogue ${i}` }))];
    const digest = learning.digestReviewHistory(history);
    assert.equal(digest[0].role, 'system');
    assert.equal(digest[0].content, history[0].content);
    assert.match(digest[1].content, /Earlier conversation digest/);
    assert.equal(history.length, 41);
});
function botTurn(botId: string, provider = 'direct') { const j = jobs.acceptJob(botId, { type: 'user', text: 'Do research' }); jobs.beginJob(j.id); jobs.finishJob(j.id, true); return learning.onLearningTurn({ userId: 'owner', botId, jobId: j.id, triggerType: 'user', depth: 0, generation: 1, model: 'grok-test', provider, finalText: 'Research complete', iterations: 1, status: 'completed', messagesSnapshot: [{ role: 'user', content: 'A frozen task' }] }); }
const deferredEvents = (reason: string) => (db.prepare("SELECT COUNT(*) n FROM native_events WHERE user_id='owner' AND kind='learning.review.deferred' AND json_extract(data,'$.reason')=?").get(reason) as any).n;
test('AF-C automatic reviews wait one hour per bot by default; unstarted cancelled reviews do not count', async () => {
    learning.configureAutomaticReviewLimits();
    assert.deepEqual(learning.AUTOMATIC_REVIEW_DEFAULTS, { cooldownMs: 3600000, dailyCap: 12 });
    patch({ memoryTurnInterval: 1, skillIterationInterval: 0 });
    const t0 = Date.now();
    const clock = mock.method(Date, 'now', () => t0);
    try {
        const cancelled = turn()!;
        learning.cancelLearningReview('owner', cancelled.id);
        const first = turn()!;
        assert.notEqual(first.id, cancelled.id, 'a review cancelled before it started spent nothing');
        assert.equal((await learning.runLearningReview(first.id))?.status, 'completed');
        const before = deferredEvents('cooldown');
        clock.mock.mockImplementation(() => t0 + 3600000 - 1);
        assert.equal(turn(), undefined);
        assert.equal(turn(), undefined);
        assert.equal(deferredEvents('cooldown'), before + 2);
        assert.equal((db.prepare("SELECT memory_turns FROM knowledge_learning_state WHERE bot_id='alpha'").get() as any).memory_turns, 2, 'counters keep their progress');
        // Another bot of the same account is not on alpha's cooldown.
        assert.ok(botTurn('beta'));
        clock.mock.mockImplementation(() => t0 + 3600000 + 1);
        const next = turn()!;
        assert.ok(next && next.id !== first.id, 'the first turn after the cooldown queues the review');
    } finally { clock.mock.restore(); }
});
test('AF-C automatic reviews stop at 12 per account per day by default', async () => {
    learning.configureAutomaticReviewLimits({ cooldownMs: 0 });
    patch({ memoryTurnInterval: 1, skillIterationInterval: 0 });
    const t0 = Date.now();
    const clock = mock.method(Date, 'now', () => t0);
    try {
        for (let i = 0; i < 12; i++) {
            const review = botTurn(i % 2 ? 'beta' : 'alpha')!;
            assert.ok(review, `review ${i + 1}`);
            assert.equal((await learning.runLearningReview(review.id))?.status, 'completed');
        }
        const before = deferredEvents('daily_cap');
        assert.equal(botTurn('alpha'), undefined);
        assert.equal(botTurn('beta'), undefined);
        assert.equal(deferredEvents('daily_cap'), before + 2);
        assert.equal((db.prepare("SELECT COUNT(*) n FROM knowledge_learning_reviews WHERE user_id='owner' AND reason='automatic'").get() as any).n, 12);
        // Explicit refinement is the owner's choice and is not capped.
        assert.ok(learning.refineLearning('owner', 'alpha'));
        // The cap is a rolling day.
        clock.mock.mockImplementation(() => t0 + 24 * 3600000 + 1);
        assert.ok(botTurn('beta'));
    } finally { clock.mock.restore(); learning.configureAutomaticReviewLimits({ cooldownMs: 0, dailyCap: Number.POSITIVE_INFINITY }); }
});
test('AF-C CLI plans run one automatic review per account at a time; API providers are not serialized', async () => {
    learning.configureAutomaticReviewLimits({ cooldownMs: 0, dailyCap: Number.POSITIVE_INFINITY });
    patch({ memoryTurnInterval: 1, skillIterationInterval: 0 });
    for (const provider of ['codex-cli', 'direct']) {
        db.exec("DELETE FROM knowledge_learning_reviews WHERE user_id='owner'");
        const a = botTurn('alpha', provider)!, b = botTurn('beta', provider)!;
        db.prepare("UPDATE knowledge_learning_reviews SET status='running',started_at=?,claim='fixture' WHERE id=?").run(Date.now(), a.id);
        const result = await learning.runLearningReview(b.id);
        const status = (db.prepare('SELECT status FROM knowledge_learning_reviews WHERE id=?').get(b.id) as any).status;
        if (provider === 'codex-cli') {
            assert.equal(result, undefined);
            assert.equal(status, 'queued', 'waits for the running review of the same account');
        } else assert.equal(status, 'completed');
        db.prepare("UPDATE knowledge_learning_reviews SET status='cancelled',finished_at=? WHERE id=?").run(Date.now(), a.id);
    }
    // Once the first CLI review finishes, the waiting one is claimed (here the provider guard then refuses it).
    db.exec("DELETE FROM knowledge_learning_reviews WHERE user_id='owner'");
    const waiting = botTurn('beta', 'codex-cli')!;
    await learning.runLearningReview(waiting.id);
    assert.notEqual((db.prepare('SELECT status FROM knowledge_learning_reviews WHERE id=?').get(waiting.id) as any).status, 'queued');
});

for (const provider of ['direct', 'codex', 'claude'] as const) for (const shape of ['old-turns', 'latest-tool'] as const) test(`${provider}: a 200k-character ${shape} review fits recent evidence and completes a staged memory correction`, async () => {
    const { selectCli } = await import('../server/src/cli/store.js');
    const { prepareCliRequest } = await import('../server/src/cli/responses.js');
    if (provider !== 'direct') selectCli('owner', provider);
    try {
        const evidence = [message('From now on, always keep reports concise.')];
        const prior = memory.saveMemory('owner', 'alpha', { text: 'User prefers detailed reports.', evidence }).memory!;
        const skill = skills.createSkill('owner', 'alpha', seed);
        patch({ memoryTurnInterval: 1, maxInputTokens: 32000 });
        const snapshot = shape === 'latest-tool' ? [{ role: 'system', content: 'Preserve this owner policy exactly.' },
            { role: 'user', content: 'RECENT_EVIDENCE: From now on, always keep reports concise.' },
            { type: 'function_call', name: 'read_app', call_id: 'historic-call', arguments: '{}' },
            { type: 'function_call_output', call_id: 'historic-call', output: 'Old tool detail '.repeat(15000) },
            { role: 'assistant', content: 'I will use concise reports.' }] : [{ role: 'system', content: 'Preserve this owner policy exactly.' },
            ...Array.from({ length: 50 }, (_, n) => [{ role: 'user', content: `OLD_EVIDENCE_${n}: ${'past detail '.repeat(400)}` }, { role: 'assistant', content: 'Old acknowledgement.' }]).flat(),
            { role: 'user', content: 'RECENT_EVIDENCE: From now on, always keep reports concise.' }, { role: 'assistant', content: 'I will use concise reports.' }];
        const original = JSON.stringify(snapshot); assert.ok(original.length > 200000);
        const review = turn({ messagesSnapshot: snapshot, contextWindow: 0, model: provider === 'direct' ? 'grok-test' : `${provider}/default`, provider: provider === 'direct' ? 'direct' : `${provider}-cli` })!;
        let requests = 0, estimatedTotal = 0;
        learning.configureLearningModelExecutor(async body => {
            const serialized = JSON.stringify(body.input);
            assert.match(serialized, /Preserve this owner policy exactly/);
            assert.match(serialized, /RECENT_EVIDENCE/);
            assert.ok(serialized.includes(prior.text)); assert.ok(serialized.includes(skill.name));
            assert.doesNotMatch(serialized, /OLD_EVIDENCE_0:/);
            for (const item of body.input.filter((item: any) => item.type === 'function_call_output'))
                assert.ok(body.input.some((call: any) => call.type === 'function_call' && call.call_id === item.call_id), 'no orphaned tool output after fitting');
            assert.equal(body.tools.some((t: any) => ['send_to_bot', 'read_app', 'tool_search'].includes(t.name)), false);
            if (provider === 'direct') estimatedTotal += Math.ceil(JSON.stringify({ input: body.input, tools: body.tools }).length / 4);
            else { const request = prepareCliRequest(body, false, 'owner', 'alpha'); estimatedTotal += Math.ceil((request.prompt.length + JSON.stringify(request.schema).length) / 4); }
            assert.ok(estimatedTotal <= 32000, `actual submitted input estimates stay within the aggregate budget: ${estimatedTotal}`);
            return ++requests === 1 ? call('manage_memory', { action: 'replace', memory_id: prior.id, expected_revision: 1, text: 'User prefers concise reports.', evidence }) : final();
        });
        const result = await learning.runLearningReview(review.id);
        assert.equal(result?.status, 'completed', result?.error ?? ''); assert.equal(requests, 2);
        assert.ok(result!.budgetInputTokens > 0 && result!.budgetInputTokens <= 32000);
        assert.equal(memory.listMemoryChanges('owner', 'alpha').length, 1);
        assert.equal(memory.listMemories('owner', 'alpha').find(m => m.id === prior.id)?.text, prior.text);
        assert.equal((db.prepare('SELECT snapshot FROM knowledge_learning_reviews WHERE id=?').get(review.id) as any).snapshot, original, 'original frozen evidence is not rewritten');
        assert.ok((db.prepare("SELECT 1 FROM native_events WHERE source_id=? AND kind='learning.review.input_fitted'").get(review.id)));
    } finally { selectCli('owner', null); }
});

test('claimed cancellations with zero model calls consume neither cooldown nor daily review cap', async () => {
    learning.configureAutomaticReviewLimits();
    patch({ memoryTurnInterval: 1, skillIterationInterval: 0 });
    message('Always cite the source.');
    let calls = 0;
    learning.configureLearningModelExecutor(async () => { calls++; return { ...final(), usage: { input_tokens: 0, output_tokens: 0 } }; });
    for (let n = 0; n < 13; n++) {
        const review = turn({ provider: 'openrouter' })!;
        assert.ok(review, 'a no-call cancellation must not throttle the next admission');
        const result = await learning.runLearningReview(review.id);
        assert.equal(result?.status, 'cancelled'); assert.ok(result?.startedAt);
        assert.equal(result?.iterations, 0); assert.equal(result?.budgetInputTokens, 0);
    }
    assert.equal(calls, 0);
    const paid = turn()!; assert.ok(paid);
    assert.equal((await learning.runLearningReview(paid.id))?.status, 'completed');
    assert.equal(calls, 1);
    assert.equal(turn(), undefined, 'estimated input still counts when provider usage reports zero');
    learning.configureAutomaticReviewLimits({ cooldownMs: 0 });
    for (let n = 1; n < 12; n++) {
        const review = turn()!; assert.ok(review);
        assert.equal((await learning.runLearningReview(review.id))?.status, 'completed');
    }
    assert.equal(calls, 12); assert.equal(turn(), undefined, 'only the 12 model-using reviews consume the daily cap');
});

test('deferred admission rolls back atomically, survives recovery, and still rejects edited source evidence', async () => {
    const source = message('Always retain original citations.');
    patch({ memoryTurnInterval: 1 });
    const epoch = await learning.beforeForegroundTurn('owner', 'alpha');
    await learning.beforeForegroundTurn('owner', 'alpha');
    assert.equal(turn({ foregroundEpoch: epoch, sourceSnapshot: learning.learningSourceSnapshot('alpha', 1) }), undefined);
    const state = () => db.prepare("SELECT * FROM knowledge_learning_state WHERE bot_id='alpha'").get() as any;
    assert.equal(state().memory_turns, 1); assert.ok(state().deferred_turn);
    learning.recoverLearningReviews();
    db.exec("CREATE TRIGGER fail_deferred_enqueue BEFORE INSERT ON knowledge_learning_reviews BEGIN SELECT RAISE(ABORT,'deferred_enqueue_failure'); END");
    try { assert.throws(() => learning.resumeDeferredLearningReviews(), /deferred_enqueue_failure/); }
    finally { db.exec('DROP TRIGGER fail_deferred_enqueue'); }
    assert.equal(state().memory_turns, 1); assert.ok(state().deferred_turn);
    db.prepare('UPDATE rows SET body=? WHERE bot_id=? AND seq=?').run(JSON.stringify({ type: 'message', role: 'user', text: 'Edited citation policy.' }), 'alpha', source.seq);
    learning.resumeDeferredLearningReviews();
    assert.equal(state().deferred_turn, null);
    assert.equal(learning.listLearningReviews('owner').reviews.length, 0);
    assert.equal((db.prepare('SELECT count(*) n FROM knowledge_learning_turns').get() as any).n, 1);
});

test('a dispatched request that fails or is preempted still consumes automatic review capacity', async () => {
    learning.configureAutomaticReviewLimits();
    patch({ memoryTurnInterval: 1, skillIterationInterval: 0 });
    message('Always retain the original citation.');
    learning.configureLearningModelExecutor(async () => { throw new Error('Fixture provider failure after dispatch'); });
    const failed = await learning.runLearningReview(turn()!.id);
    assert.equal(failed?.status, 'failed');
    assert.equal(failed?.iterations, 1); assert.ok(failed!.budgetInputTokens > 0);
    assert.equal(turn(), undefined, 'a failed dispatched request still starts the cooldown');

    learning.configureAutomaticReviewLimits({ cooldownMs: 0 });
    learning.configureLearningModelExecutor(async () => {
        await learning.beforeForegroundTurn('owner', 'alpha');
        throw new Error('Fixture request aborted after dispatch');
    });
    for (let n = 1; n < 12; n++) {
        const result = await learning.runLearningReview(turn()!.id);
        assert.equal(result?.status, 'cancelled');
        assert.equal(result?.iterations, 1); assert.ok(result!.budgetInputTokens > 0);
    }
    assert.equal(turn(), undefined, 'interrupted dispatched requests consume the daily cap');
});

for (const provider of ['direct', 'codex', 'claude'] as const) for (const systemChars of [20000, 40000, 60000]) for (const target of ['memory', 'skill'] as const) for (const steps of [3, 4])
test(`${provider}: ${steps}-step ${target} review fits 194k history and ${systemChars} system characters at the default budget`, async () => {
    const { selectCli } = await import('../server/src/cli/store.js');
    const { prepareCliRequest } = await import('../server/src/cli/responses.js');
    if (provider !== 'direct') selectCli('owner', provider);
    try {
        const evidence = [message('Always verify citations and include original source links in reports.')];
        const prior = memory.saveMemory('owner', 'alpha', { text: 'Reports omit original source links.', evidence }).memory!;
        const skill = skills.createSkill('owner', 'alpha', seed);
        patch({ memoryTurnInterval: 1, skillIterationInterval: 1 });
        const snapshot = [{ role: 'system', content: 'Owner context. ' + 'x'.repeat(systemChars) },
            { role: 'user', content: 'Old background. ' + 'y'.repeat(194000) },
            { role: 'user', content: 'RECENT: Always verify citations and include original source links in reports.' }];
        const review = turn({ messagesSnapshot: snapshot, contextWindow: 0, model: provider === 'direct' ? 'grok-test' : `${provider}/default`, provider: provider === 'direct' ? 'direct' : `${provider}-cli` })!;
        assert.equal(settings.learningSettings('owner', 'alpha').settings.maxInputTokens, 32000);
        let requests = 0, total = 0, fitted: any[];
        learning.configureLearningModelExecutor(async body => {
            assert.match(JSON.stringify(body.input), /RECENT:/);
            if (!requests) fitted = structuredClone(body.input);
            else assert.deepEqual(body.input.slice(0, fitted.length), fitted, 'reuse the fitted conversation across calls');
            const wire = provider === 'direct' ? JSON.stringify({ input: body.input, tools: body.tools }) : (() => { const p = prepareCliRequest(body, false, 'owner', 'alpha'); return p.prompt + JSON.stringify(p.schema); })();
            total += Math.ceil(wire.length / 4); assert.ok(total <= 32000, `aggregate estimate ${total}`);
            const step = requests++;
            if (steps === 4 && step === 0) return call('session_search', { query: 'citations' });
            if (step === steps - 3) return target === 'memory' ? call('recall', { query: 'Reports' }) : call('read_skill', { skill_id: skill.id });
            if (step === steps - 2) return target === 'memory'
                ? call('manage_memory', { action: 'replace', memory_id: prior.id, expected_revision: 1, text: 'Reports include original source links.', evidence })
                : call('manage_skill', { action: 'update', skill_id: skill.id, expected_revision: 1, body: 'Verify citations and include original source links in reports.', reason: 'Apply the sourced reporting rule.', evidence });
            return final();
        });
        const result = await learning.runLearningReview(review.id);
        assert.equal(result?.status, 'completed', result?.error); assert.equal(requests, steps, result?.summary);
        assert.ok(result!.budgetInputTokens <= 32000);
        assert.equal(memory.listMemoryChanges('owner', 'alpha').length, target === 'memory' ? 1 : 0);
        assert.equal(skills.listSkillProposals('owner', 'alpha').length, target === 'skill' ? 1 : 0);
        assert.equal((db.prepare('SELECT snapshot FROM knowledge_learning_reviews WHERE id=?').get(review.id) as any).snapshot, JSON.stringify(snapshot));
    } finally { selectCli('owner', null); }
});

test('budget exhaustion after a staged change completes with an accurate note, while no-write exhaustion stays cancelled', async () => {
    const evidence = [message('Include original source links in reports.')];
    const prior = memory.saveMemory('owner', 'alpha', { text: 'Reports omit original source links.', evidence }).memory!;
    patch({ memoryTurnInterval: 1 });
    let requests = 0;
    learning.configureLearningModelExecutor(async () => { requests++; return { ...call('manage_memory', { action: 'replace', memory_id: prior.id, expected_revision: 1, text: 'Reports include original source links.', evidence }), usage: { input_tokens: 32000, output_tokens: 1 } }; });
    const result = await learning.runLearningReview(turn()!.id);
    assert.equal(result?.status, 'completed'); assert.equal(result?.summary, 'Budget reached after staging 1 changes');
    assert.equal(requests, 1); assert.equal(memory.listMemoryChanges('owner', 'alpha').length, 1);
    learning.configureLearningModelExecutor(async () => ({ ...call('recall', { query: 'Reports' }), usage: { input_tokens: 32000, output_tokens: 1 } }));
    const empty = await learning.runLearningReview(turn()!.id);
    assert.equal(empty?.status, 'cancelled'); assert.match(empty?.error ?? '', /budget exhausted/);
});

test('a below-threshold eligible turn refreshes the queued snapshot with a later contradiction', async () => {
    message('Always include my phone number in reports.');
    patch({ memoryTurnInterval: 10, skillIterationInterval: 0 });
    for (let n = 0; n < 9; n++) turn();
    const queued = turn({ messagesSnapshot: [{ role: 'user', content: 'Always include my phone number.' }] })!;
    await learning.beforeForegroundTurn('owner', 'alpha');
    message('Correction: never include my phone number in reports.');
    const newer = [{ role: 'user', content: 'Always include my phone number.' }, { role: 'user', content: 'Correction: never include my phone number in reports.' }];
    const merged = turn({ messagesSnapshot: newer })!;
    assert.equal(merged.id, queued.id);
    assert.equal((db.prepare("SELECT memory_turns FROM knowledge_learning_state WHERE bot_id='alpha'").get() as any).memory_turns, 1);
    learning.configureLearningModelExecutor(async body => { assert.match(JSON.stringify(body.input), /Correction: never include/); return final(); });
    assert.equal((await learning.runLearningReview(queued.id))?.status, 'completed');
});

test('deferred cooldowns and busy bots skip frozen payload parsing and let the twenty-first bot advance', async () => {
    patch({ memoryTurnInterval: 1, skillIterationInterval: 0 });
    learning.configureAutomaticReviewLimits({ cooldownMs: 3600000, dailyCap: Infinity });
    for (let n = 0; n < 20; n++) {
        const id = `waiting-${n.toString().padStart(2, '0')}`;
        db.prepare('INSERT INTO bots(id,user_id,name,model,created_at,updated_at) VALUES(?,?,?,?,?,?)').run(id, 'owner', id, 'grok-test', 1, 1);
        const review = botTurn(id)!; assert.equal((await learning.runLearningReview(review.id))?.status, 'completed');
        // Malformed sentinel proves the admission gates never parse waiting payloads.
        db.prepare('UPDATE knowledge_learning_state SET deferred_turn=?,deferred_until=0 WHERE bot_id=?').run('not-json-' + 'x'.repeat(200000), id);
    }
    learning.resumeDeferredLearningReviews();
    assert.equal((db.prepare('SELECT count(*) n FROM knowledge_learning_state WHERE deferred_until>?').get(Date.now()) as any).n, 20);
    const epoch = await learning.beforeForegroundTurn('owner', 'alpha');
    await learning.beforeForegroundTurn('owner', 'alpha');
    turn({ foregroundEpoch: epoch });
    learning.resumeDeferredLearningReviews();
    const queued = learning.listLearningReviews('owner', { botId: 'alpha' }).reviews[0];
    assert.ok(queued); assert.equal((await learning.runLearningReview(queued.id))?.status, 'completed');
    const pending = jobs.acceptJob('beta', { type: 'user', text: 'Still busy' });
    await learning.beforeForegroundTurn('owner', 'beta');
    db.prepare("UPDATE knowledge_learning_state SET deferred_turn='not-json',deferred_until=0 WHERE bot_id='beta'").run();
    learning.resumeDeferredLearningReviews();
    assert.ok((db.prepare("SELECT deferred_until FROM knowledge_learning_state WHERE bot_id='beta'").get() as any).deferred_until > Date.now());
    jobs.beginJob(pending.id); jobs.finishJob(pending.id, true);
    const plan = db.prepare('EXPLAIN QUERY PLAN SELECT bot_id FROM knowledge_learning_state WHERE deferred_turn IS NOT NULL AND deferred_until<=? ORDER BY deferred_until,bot_id LIMIT 20').all(Date.now());
    assert.match(JSON.stringify(plan), /knowledge_learning_deferred_due/);
});

test('large session-search results are marked and bounded while four review steps finish', async () => {
    message('Lookup ballast: ' + 'x'.repeat(194000));
    const evidence = [message('Include original source links in reports.')];
    const prior = memory.saveMemory('owner', 'alpha', { text: 'Reports omit original source links.', evidence }).memory!;
    patch({ memoryTurnInterval: 1 });
    let requests = 0;
    learning.configureLearningModelExecutor(async body => {
        const n = requests++;
        if (n === 0) return call('session_search', { query: 'ballast' });
        const lookup = body.input.find((item: any) => item.type === 'function_call_output');
        assert.ok(lookup.output.length <= 2048); assert.match(lookup.output, /Review tool result truncated/);
        if (n === 1) return call('recall', { query: 'Reports' });
        if (n === 2) return call('manage_memory', { action: 'replace', memory_id: prior.id, expected_revision: 1, text: 'Reports include original source links.', evidence });
        return final();
    });
    const result = await learning.runLearningReview(turn()!.id);
    assert.equal(result?.status, 'completed', result?.error); assert.equal(requests, 4);
    assert.ok(result!.budgetInputTokens <= 32000); assert.equal(memory.listMemoryChanges('owner', 'alpha').length, 1);
});

test('a staged change does not bypass a later source fence when the budget is reached', async () => {
    const evidence = [message('Include original source links in reports.')];
    const prior = memory.saveMemory('owner', 'alpha', { text: 'Reports omit original source links.', evidence }).memory!;
    patch({ memoryTurnInterval: 1 });
    let requests = 0;
    learning.configureLearningModelExecutor(async () => {
        if (++requests === 1) return call('manage_memory', { action: 'replace', memory_id: prior.id, expected_revision: 1, text: 'Reports include original source links.', evidence });
        db.prepare("UPDATE rows SET body=? WHERE bot_id='alpha' AND seq=?").run(JSON.stringify({ type: 'message', role: 'user', text: 'Correction: omit source links.' }), evidence[0].seq);
        return { ...call('recall', {}), usage: { input_tokens: 32000, output_tokens: 1 } };
    });
    const result = await learning.runLearningReview(turn()!.id);
    assert.equal(result?.status, 'cancelled'); assert.match(result?.error ?? '', /Review source changed/);
    assert.equal(result?.summary, null); assert.equal(memory.listMemoryChanges('owner', 'alpha').length, 1);
});

for (const target of ['remember', 'skill'] as const) test(`budget completion counts a successful ${target} write using persisted mutation evidence`, async () => {
    const evidence = [message('Always include original source links in reports.')];
    const skill = skills.createSkill('owner', 'alpha', seed);
    patch({ memoryTurnInterval: 1, skillIterationInterval: 1 });
    let requests = 0;
    learning.configureLearningModelExecutor(async () => {
        if (++requests === 1 && target === 'skill') return call('read_skill', { skill_id: skill.id });
        const result = target === 'remember' ? call('remember', { text: 'Always include original source links in reports.', evidence })
            : call('manage_skill', { action: 'update', skill_id: skill.id, expected_revision: 1, body: 'Include original source links in reports.', reason: 'Apply the sourced reporting preference.', evidence });
        return { ...result, usage: { input_tokens: 32000, output_tokens: 1 } };
    });
    const result = await learning.runLearningReview(turn()!.id);
    assert.equal(result?.status, 'completed', result?.error); assert.equal(result?.summary, 'Budget reached after staging 1 changes');
    assert.equal(memory.listMemories('owner', 'alpha').length, target === 'remember' ? 1 : 0);
    assert.equal(skills.listSkillProposals('owner', 'alpha').length, target === 'skill' ? 1 : 0);
});

test('a zero-call cancellation wakes deferred bots when it releases the account reservation', async () => {
    learning.configureAutomaticReviewLimits({ cooldownMs: 3600000, dailyCap: 1 });
    patch({ memoryTurnInterval: 1, skillIterationInterval: 0 });
    const reservation = botTurn('beta')!;
    const epoch = await learning.beforeForegroundTurn('owner', 'alpha');
    await learning.beforeForegroundTurn('owner', 'alpha');
    turn({ foregroundEpoch: epoch });
    learning.resumeDeferredLearningReviews();
    assert.ok((db.prepare("SELECT deferred_until FROM knowledge_learning_state WHERE bot_id='alpha'").get() as any).deferred_until > Date.now());
    learning.cancelLearningReview('owner', reservation.id);
    learning.resumeDeferredLearningReviews();
    const admitted = learning.listLearningReviews('owner', { botId: 'alpha' }).reviews[0];
    assert.ok(admitted); assert.equal((await learning.runLearningReview(admitted.id))?.status, 'completed');
});

for (const provider of ['direct', 'codex', 'claude'] as const) for (const action of ['update', 'patch', 'unseen-patch', 'propose', 'write-file', 'resources', 'full-update'] as const)
test(`${provider}: partial skill reads protect unseen content during ${action}`, async () => {
    const { selectCli } = await import('../server/src/cli/store.js');
    if (provider !== 'direct') selectCli('owner', provider);
    try {
        const evidence = [message('Always verify citations and original source links.')];
        const visible = 'Patchable "report" step.\nCite links.';
        const long = visible + '\n' + 'x'.repeat(3000) + '\nPRESERVE_MIDDLE_RULE\n' + 'y'.repeat(3000) + '\nEnd rule.';
        const file = 'references/report.txt';
        const skill = skills.createSkill('owner', 'alpha', { ...seed,
            body: ['resources', 'full-update'].includes(action) ? visible : long,
            resources: action === 'resources' || action === 'write-file' ? { [file]: long } : {} });
        patch({ memoryTurnInterval: 1, skillIterationInterval: 1 });
        let requests = 0;
        learning.configureLearningModelExecutor(async body => {
            const step = requests++;
            if (step === 0) return call('read_skill', { skill_id: skill.id, ...(action === 'write-file' ? { file_path: file } : {}) });
            if (action === 'resources' && step === 1) return call('read_skill', { skill_id: skill.id, file_path: file });
            if (step === (action === 'resources' ? 2 : 1)) {
                const output = body.input.at(-1).output;
                if (action !== 'full-update') { assert.match(output, /Review tool result truncated/); assert.doesNotMatch(output, /PRESERVE_MIDDLE_RULE/); }
                if (action === 'propose') return call('propose_skill', { skill_id: skill.id, expected_revision: 1, ...seed, body: 'Short replacement.', reason: 'Apply report preference.', evidence });
                const mutation = action === 'patch' || action === 'unseen-patch' ? { action: 'patch', old_text: action === 'patch' ? visible : 'PRESERVE_MIDDLE_RULE', new_text: 'Verify original source links.' }
                    : action === 'write-file' ? { action: 'write_file', file_path: file, file_content: 'Short replacement.' }
                    : action === 'resources' ? { action: 'update', resources: {} }
                    : { action: 'update', body: 'Verify citations and original source links.' };
                return call('manage_skill', { ...mutation, skill_id: skill.id, expected_revision: 1, reason: 'Apply report preference.', evidence });
            }
            if (!['patch', 'full-update'].includes(action)) assert.match(body.input.at(-1).output, /Only part of the current target|Patch text was not fully returned/);
            return final();
        });
        const review = turn({ model: provider === 'direct' ? 'grok-test' : `${provider}/default`, provider: provider === 'direct' ? 'direct' : `${provider}-cli` })!;
        const result = await learning.runLearningReview(review.id);
        assert.equal(result?.status, 'completed', result?.error); assert.equal(requests, action === 'resources' ? 4 : 3);
        const proposals = skills.listSkillProposals('owner', 'alpha');
        assert.equal(proposals.length, ['patch', 'full-update'].includes(action) ? 1 : 0);
        assert.equal(skills.getSkill('owner', skill.id).body, ['resources', 'full-update'].includes(action) ? visible : long);
        if (action === 'patch') {
            const snapshot = JSON.parse((db.prepare('SELECT snapshot FROM knowledge_skill_proposals WHERE id=?').get(proposals[0].id) as any).snapshot);
            assert.equal(snapshot.body, long.replace(visible, 'Verify original source links.'));
            assert.match(snapshot.body, /PRESERVE_MIDDLE_RULE/);
        }
    } finally { selectCli('owner', null); }
});

test('native review callbacks reject replacements after a partial read and permit a visible patch', async () => {
    const { nativeToolHandler } = await import('../server/src/cli/native-tools.js');
    const evidence = [message('Always verify citations.')];
    const body = 'Visible rule.\n' + 'x'.repeat(3000) + '\nPRESERVE_MIDDLE_RULE\n' + 'y'.repeat(3000);
    const skill = skills.createSkill('owner', 'alpha', { ...seed, body });
    patch({ memoryTurnInterval: 1, skillIterationInterval: 1 });
    learning.configureLearningModelExecutor(async () => {
        const handler = nativeToolHandler('owner')!;
        const read = await handler({ name: 'read_skill', arguments: { skill_id: skill.id } });
        assert.match(read.output, /Review tool result truncated/);
        const denied = await handler({ name: 'manage_skill', arguments: { action: 'update', skill_id: skill.id, expected_revision: 1, body: 'Short replacement.', reason: 'Improve reporting.', evidence } });
        assert.equal(denied.isError, true); assert.match(denied.output, /Only part of the current target/);
        const patched = await handler({ name: 'manage_skill', arguments: { action: 'patch', skill_id: skill.id, expected_revision: 1, old_text: 'Visible rule.', new_text: 'Verify citations.', reason: 'Improve reporting.', evidence } });
        assert.ok(!patched.isError, patched.output); return final();
    });
    assert.equal((await learning.runLearningReview(turn()!.id))?.status, 'completed');
    const proposal = skills.listSkillProposals('owner', 'alpha')[0]; assert.ok(proposal);
    assert.match(JSON.parse((db.prepare('SELECT snapshot FROM knowledge_skill_proposals WHERE id=?').get(proposal.id) as any).snapshot).body, /PRESERVE_MIDDLE_RULE/);
});

test('a tool that reads a skill internally without returning its body cannot authorize replacement', async () => {
    const evidence = [message('Always verify citations.')];
    const skill = skills.createSkill('owner', 'alpha', seed);
    const tool = KNOWLEDGE_TOOLS.find(t => t.name === 'apply_procedure')!;
    const original = tool.impl;
    tool.impl = async (_args, ctx) => {
        skills.readSkillForBot(ctx.userId, ctx.botId, skill.id);
        return { output: JSON.stringify({ outcome: 'standard' }) };
    };
    patch({ memoryTurnInterval: 1, skillIterationInterval: 1 });
    let step = 0;
    try {
        learning.configureLearningModelExecutor(async body => {
            if (++step === 1) return call('apply_procedure', { skill_id: skill.id, input: { scope: 'fixture', facts: {} } });
            if (step === 2) return call('manage_skill', { action: 'update', skill_id: skill.id, expected_revision: 1, body: 'Short replacement.', reason: 'Improve reporting.', evidence });
            assert.match(body.input.at(-1).output, /Only part of the current target/); return final();
        });
        assert.equal((await learning.runLearningReview(turn()!.id))?.status, 'completed');
        assert.equal(skills.listSkillProposals('owner', 'alpha').length, 0);
    } finally { tool.impl = original; }
});

test('review system cleanup removes business manifests while preserving policy and owner-authored headings', async () => {
    const { reviewSystemContext } = await import('../server/src/agent/learning-input.js');
    const policy = '## Style\nNever invent facts.\n\n## Context\nAsk before every action.\n';
    const owner = '## Your persistent charter (AGENTS.md)\nKeep every original rule.\n## How you work\nOwner policy with the same heading stays whole.\nCurrent time: 2000-01-01T00:00:00.000Z\n## Available tools\nOwner-authored documentation stays whole.\n';
    const raw = 'You are Quinn, a Bot on the user\'s Swarm team: an always-on teammate.\n\n## How you work\n' + 'BUSINESS_MANIFEST '.repeat(1500)
        + '\n\n## Work efficiently\nForeground batching instructions.\n\n## Unexpected screens and recovery\nBrowser instructions.\n\n'
        + policy + 'Current operational team state (execution finished is not acceptance or user delivery):\n{"jobs":[],"instructions":"foreground job operations"}\n\n'
        + owner + '\nCurrent time: 2026-12-08T00:00:00.000Z\n\n## Available tools\nserver_business_catalog';
    const result = reviewSystemContext(raw);
    assert.ok(result.includes(policy)); assert.ok(result.includes(owner));
    assert.doesNotMatch(result, /BUSINESS_MANIFEST|server_business_catalog|Browser instructions|foreground job operations/);
    assert.match(result, /Foreground operational team state omitted/);
    const arbitrary = 'Custom policy.\n## How you work\nDo not remove this.\n## Style\nKeep this too.';
    assert.equal(reviewSystemContext(arbitrary), arbitrary);
});

test('a visible patch cannot grant later replacement permission for its partially read target', async () => {
    const evidence = [message('Always verify citations.')];
    const body = 'Visible rule.\n' + 'x'.repeat(3000) + '\nPRESERVE_MIDDLE_RULE\n' + 'y'.repeat(3000);
    const skill = skills.createSkill('owner', 'alpha', { ...seed, body });
    patch({ memoryTurnInterval: 1, skillIterationInterval: 1 });
    let step = 0;
    learning.configureLearningModelExecutor(async input => {
        if (++step === 1) return call('read_skill', { skill_id: skill.id });
        if (step === 2) return call('manage_skill', { action: 'patch', skill_id: skill.id, expected_revision: 1, old_text: 'Visible rule.', new_text: 'Verify citations.', reason: 'Improve reporting.', evidence });
        if (step === 3) return call('manage_skill', { action: 'update', skill_id: skill.id, expected_revision: 1, body: 'Short replacement.', reason: 'Improve reporting.', evidence });
        assert.match(input.input.at(-1).output, /Only part of the current target/); return final();
    });
    assert.equal((await learning.runLearningReview(turn()!.id))?.status, 'completed');
    assert.equal(step, 4); assert.equal(skills.listSkillProposals('owner', 'alpha').length, 1);
});

test('queued review callbacks cannot borrow a full read before its partial result returns', { timeout: 5000 }, async () => {
    const { nativeToolHandler } = await import('../server/src/cli/native-tools.js');
    const evidence = [message('Always verify citations.')];
    const skill = skills.createSkill('owner', 'alpha', { ...seed, body: 'x'.repeat(6000) });
    patch({ memoryTurnInterval: 1, skillIterationInterval: 1 });
    const reader = KNOWLEDGE_TOOLS.find(t => t.name === 'read_skill')!, original = reader.impl;
    let entered!: () => void, release!: () => void;
    const reading = new Promise<void>(done => { entered = done; }), barrier = new Promise<void>(done => { release = done; });
    reader.impl = async (args, ctx) => { const result = await original(args, ctx); entered(); await barrier; return result; };
    try {
        learning.configureLearningModelExecutor(async () => {
            const handler = nativeToolHandler('owner')!;
            const pending = handler({ name: 'read_skill', arguments: { skill_id: skill.id } });
            await reading;
            let settled = false;
            const writing = handler({ name: 'manage_skill', arguments: { action: 'update', skill_id: skill.id, expected_revision: 1, body: 'Short replacement.', reason: 'Improve reporting.', evidence } }).then(result => { settled = true; return result; });
            try {
                await new Promise<void>(done => setImmediate(done));
                assert.equal(settled, false, 'the existing native queue keeps the write behind the read');
            } finally { release(); await pending; }
            const denied = await writing;
            assert.equal(denied.isError, true); assert.match(denied.output, /Only part of the current target/);
            return final();
        });
        assert.equal((await learning.runLearningReview(turn()!.id))?.status, 'completed');
        assert.equal(skills.listSkillProposals('owner', 'alpha').length, 0);
    } finally { release(); reader.impl = original; }
});

test('a JSON tab escape does not authorize patching an unseen letter t', async () => {
    const evidence = [message('Always verify citations.')];
    const skill = skills.createSkill('owner', 'alpha', { ...seed, body: 'X\t' + 'x'.repeat(3000) + 't' + 'y'.repeat(3000) });
    patch({ memoryTurnInterval: 1, skillIterationInterval: 1 });
    let step = 0;
    learning.configureLearningModelExecutor(async input => {
        if (++step === 1) return call('read_skill', { skill_id: skill.id });
        if (step === 2) return call('manage_skill', { action: 'patch', skill_id: skill.id, expected_revision: 1, old_text: 't', new_text: 'z', reason: 'Improve reporting.', evidence });
        assert.match(input.input.at(-1).output, /Patch text was not fully returned/); return final();
    });
    assert.equal((await learning.runLearningReview(turn()!.id))?.status, 'completed');
    assert.equal(step, 3); assert.equal(skills.listSkillProposals('owner', 'alpha').length, 0);
});
