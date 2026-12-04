import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { DEFAULT_CONFIG, type UiConfig, type Widget } from '../../server/src/ui-config/index.js';
import { SqliteUiConfigService } from '../../server/src/ui/service.js';

function fixture(t: TestContext) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE users(id TEXT PRIMARY KEY);
    INSERT INTO users VALUES('a'),('b');
    CREATE TABLE bots(id TEXT PRIMARY KEY,user_id TEXT,name TEXT);
    INSERT INTO bots VALUES('lead','a','Lead'),('peer','a','Peer'),('last','a','Last'),('foreign','b','Foreign');
  `);
  const events: { userId: string; revision: number; inTransaction: boolean }[] = [];
  let flag = 'on';
  const service = new SqliteUiConfigService(db, {
    clock: () => 1000, flag: () => flag, metrics: () => {},
    emit: (userId, event) => {
      if (event.type === 'ui_config') events.push({ userId, revision: event.revision, inTransaction: db.inTransaction });
    },
  });
  const remove = (botId: string) => service.removeBotReferences('a', botId, () => {
    assert.equal(db.inTransaction, true);
    db.prepare('DELETE FROM bots WHERE user_id=? AND id=?').run('a', botId);
  });
  return { db, service, events, remove, disable: () => { flag = 'off'; }, enable: () => { flag = 'on'; } };
}

const widget = { span: 4, rows: 1 };
const tasks = (id: string, params: Record<string, unknown>): Widget => ({
  ...widget, id, type: 'stat', source: { id: 'tasks.counts', params }, options: { field: 'total' },
});
const shortcuts = (id: string, targets: string[]): Widget => ({
  ...widget, id, type: 'shortcuts', options: { items: targets.map(target => ({ label: 'Fixture shortcut', target })) },
});
function teamDoc(botIds: string[], widgets: Widget[]): UiConfig {
  const doc = structuredClone(DEFAULT_CONFIG);
  doc.dashboards.push({
    id: 'd_teamdata', name: 'Team work', description: 'Preserve this description', icon: 'briefcase',
    context: { botIds, leadBotId: 'lead', goal: 'Review work' }, widgets,
  });
  return doc;
}

test('deleting a collaborator removes its references and permits unrelated config saves', t => {
  const { service, remove, events } = fixture(t);
  const doc = teamDoc(['lead', 'peer'], [
    tasks('w_00000001', { botIds: ['lead', 'peer'] }),
    tasks('w_00000002', { botId: 'peer' }),
    { ...widget, id: 'w_00000003', type: 'taskBoard', source: { id: 'tasks.list', params: { limit: 10 } }, options: { botId: 'peer' } },
    { ...widget, id: 'w_00000004', type: 'taskBoard', source: { id: 'tasks.list', params: { botIds: ['peer', 'lead'], limit: 4 } }, options: { botId: 'peer' } },
    { ...widget, id: 'w_00000005', type: 'agent', options: { botId: 'peer', prompt: 'Summarize tasks' } },
    shortcuts('w_00000006', ['bot:peer', 'ask:peer:Summarize tasks', 'bot:lead', 'tasks']),
    shortcuts('w_00000007', ['ask:peer:Summarize tasks']),
  ]);
  doc.dashboards.push({ id: 'd_00000002', name: 'Other dashboard', icon: 'home', widgets: [tasks('w_00000008', {})] });
  doc.layout.pinned = [{ type: 'bot', id: 'peer' }, { type: 'bot', id: 'lead' }, { type: 'dashboard', id: 'd_teamdata' }];
  const saved = service.replace('a', doc, 0);
  assert.ok(saved.ok, JSON.stringify(saved));
  const foreign = service.replace('b', { ...structuredClone(DEFAULT_CONFIG), layout: { ...DEFAULT_CONFIG.layout, pinned: [{ type: 'bot', id: 'foreign' }] } }, 0);
  assert.ok(foreign.ok, JSON.stringify(foreign));
  events.length = 0;

  remove('peer');
  const result = service.get('a');
  assert.equal(result.revision, 2);
  assert.deepEqual(events, [{ userId: 'a', revision: 2, inTransaction: false }]);
  assert.deepEqual(result.doc.layout.pinned, doc.layout.pinned.slice(1));
  assert.deepEqual(result.doc.dashboards[0].context, { leadBotId: 'lead', botIds: ['lead'], goal: 'Review work' });
  const [count, board, links] = result.doc.dashboards[0].widgets;
  assert.deepEqual(result.doc.dashboards[0].widgets.map(item => item.id), ['w_00000001', 'w_00000004', 'w_00000006']);
  assert.deepEqual(count.source?.params, { botIds: ['lead'] });
  assert.deepEqual(board.source?.params, { botIds: ['lead'], limit: 4 });
  assert.deepEqual(board.options, {});
  assert.deepEqual(links.options, shortcuts(links.id, ['bot:lead', 'tasks']).options);
  assert.deepEqual(result.doc.dashboards[1], saved.doc.dashboards[1]);
  assert.deepEqual(service.get('b').doc, foreign.doc);

  const theme = service.patch('a', [{ op: 'replace', path: '/theme/mode', value: 'dark' }], 2, 'user');
  assert.ok(theme.ok, JSON.stringify(theme));
  assert.equal(theme.doc.theme.mode, 'dark');
});

test('deleting the lead promotes the first surviving agent and an empty scope removes its widget', t => {
  const { service, remove } = fixture(t);
  const doc = teamDoc(['lead', 'last', 'peer'], [tasks('w_00000001', { botIds: ['lead', 'peer', 'last'] }), tasks('w_00000002', {}), { ...widget, id: 'w_00000003', type: 'gallery', options: { botIds: ['lead', 'last'], query: 'Spring strategy' } }]);
  assert.ok(service.replace('a', doc, 0).ok);

  remove('lead');
  assert.deepEqual(service.get('a').doc.dashboards[0].context, { leadBotId: 'last', botIds: ['last', 'peer'], goal: 'Review work' });
  assert.deepEqual(service.get('a').doc.dashboards[0].widgets.find(item => item.type === 'gallery')?.options.botIds, ['last']);
  remove('peer');
  remove('last');
  const result = service.get('a').doc.dashboards[0];
  assert.equal(result.context, undefined);
  assert.equal(result.description, 'Preserve this description');
  assert.deepEqual(result.widgets.map(item => [item.id, item.source?.params]), [['w_00000002', {}]]);
});

test('cleanup works while disabled and leaves corrupt or missing configs intact', t => {
  const { db, service, remove, disable, enable, events } = fixture(t);
  assert.ok(service.replace('a', teamDoc(['lead', 'peer'], [tasks('w_00000001', { botIds: ['lead', 'peer'] })]), 0).ok);
  disable();
  remove('peer');
  enable();
  assert.ok(service.patch('a', [{ op: 'replace', path: '/theme/mode', value: 'dark' }], 2, 'user').ok);

  db.prepare('UPDATE ui_config SET doc=? WHERE user_id=?').run('{', 'a');
  events.length = 0;
  remove('lead');
  service.removeBotReferences('b', 'foreign', () => { db.prepare("DELETE FROM bots WHERE id='foreign'").run(); });
  assert.equal(db.prepare("SELECT 1 FROM bots WHERE id IN ('lead','foreign')").get(), undefined);
  assert.equal(service.store.config('a')?.doc, '{');
  assert.equal(service.get('a').status, 'invalid_stored');
  assert.equal(service.store.config('b'), undefined);
  assert.deepEqual(events, []);
});

test('failed cleanup rolls back agent deletion and publishes no config update', t => {
  const { db, service, remove, events } = fixture(t);
  const saved = service.replace('a', teamDoc(['lead'], [tasks('w_00000001', { botIds: ['lead'] })]), 0);
  assert.ok(saved.ok);
  events.length = 0;
  db.exec("CREATE TRIGGER fail_cleanup BEFORE UPDATE ON ui_config BEGIN SELECT RAISE(ABORT,'Fixture cleanup failure'); END");
  assert.throws(() => remove('lead'), /Fixture cleanup failure/);
  assert.ok(db.prepare("SELECT 1 FROM bots WHERE id='lead'").get());
  assert.equal(service.get('a').revision, 1);
  assert.deepEqual(service.get('a').doc, saved.doc);
  assert.deepEqual(events, []);
});
