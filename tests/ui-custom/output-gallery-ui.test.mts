import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { chromium } from 'playwright';
import { dashboardLaunchServer } from './fixtures/dashboard-launch.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWZkAAAAASUVORK5CYII=', 'base64');

test('scheduled gallery refresh resets paging and removes deleted or expired images', async () => {
  const server = await dashboardLaunchServer();
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  try {
    const account = await server.context(browser, 1280);
    const botId = 'gallery-refresh-agent', now = Date.now();
    const db = new Database(server.dbPath);
    try {
      db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES(?,?,?,?,?)').run(botId, account.user.id, 'Gallery agent', now, now);
      const insert = db.prepare(`INSERT INTO output_artifacts(id,user_id,bot_id,filename,mime_type,size,sha256,source_key,created_at)
        VALUES(?,?,?,?,'image/png',?,?,?,?)`);
      const sha = createHash('sha256').update(png).digest('hex');
      for (let index = 0; index < 15; index++) {
        const id = `refresh-image-${index}`;
        const filename = index === 0 ? 'Deleted banner.png' : index === 14 ? 'Expired banner.png' : `Recent banner ${index}.png`;
        const dir = path.join(path.dirname(server.dbPath), 'files', botId, 'Deliverables', id);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, filename), png);
        insert.run(id, account.user.id, botId, filename, png.length, sha, id, now - index);
      }
    } finally { db.close(); }

    const config = await account.request('GET', '/ui/config');
    const saved = await account.request('PATCH', '/ui/config', [{ op: 'add', path: '/dashboards/-', value: {
      id: '$new1', name: 'Recent work', icon: 'layout-dashboard', widgets: [
        { id: '$new2', type: 'gallery', title: 'Recent artwork', span: 12, rows: 4, refreshSec: 30, options: { botIds: [botId], range: '7d' } },
      ],
    } }], config.body.revision);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));

    const page = await account.context.newPage();
    const cursors: (string | undefined)[] = [];
    page.on('request', request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/ui/gallery') cursors.push(request.postDataJSON().after);
    });
    await page.clock.install();
    await page.goto(`${server.base}/#dash/${saved.body.doc.dashboards[0].id}`);
    const gallery = page.getByRole('region', { name: 'Recent artwork', exact: true });
    const more = gallery.getByRole('button', { name: 'Load more', exact: true });
    await more.click();
    await gallery.getByText('Expired banner', { exact: true }).waitFor();
    assert.equal(await gallery.locator('figure').count(), 15);
    const oldCursor = cursors.at(-1);
    assert.ok(oldCursor);

    const changed = new Database(server.dbPath);
    try {
      changed.prepare('DELETE FROM output_artifacts WHERE id=?').run('refresh-image-0');
      changed.prepare('UPDATE output_artifacts SET created_at=? WHERE id=?').run(now - 8 * 86_400_000, 'refresh-image-14');
    } finally { changed.close(); }

    await page.clock.fastForward(30_001);
    await gallery.getByText('Gallery refreshed and returned to the first page.', { exact: true }).waitFor();
    assert.equal(cursors.at(-1), undefined);
    assert.equal(await gallery.locator('figure').count(), 12);
    assert.equal(await gallery.getByText('Deleted banner', { exact: true }).count(), 0);
    await more.click();
    await gallery.getByText('Recent banner 13', { exact: true }).waitFor();
    await more.waitFor({ state: 'hidden' });
    assert.ok(cursors.at(-1));
    assert.notEqual(cursors.at(-1), oldCursor, 'Load more uses the refreshed continuation.');
    assert.equal(await gallery.locator('figure').count(), 13);
    assert.equal(await gallery.getByText('Expired banner', { exact: true }).count(), 0);
  } finally {
    await browser.close();
    await server.close();
  }
});
