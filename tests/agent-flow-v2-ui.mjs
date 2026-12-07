import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { chromium } from 'playwright';
import { layoutServer } from './layout-fixture.mjs';
const evidence=path.resolve('.context/agent-flow'), published=path.resolve('docs/screenshots/agent-flow');
fs.mkdirSync(evidence,{recursive:true});fs.mkdirSync(published,{recursive:true});
const server=await layoutServer({seed:'tests/fixtures/agent-flow.seed.mts'});
const browser=await chromium.launch({executablePath:'/usr/bin/google-chrome',args:['--no-sandbox']});
try {
  for(const width of [1280,390]) {
    const context=await browser.newContext({viewport:{width,height:1000},reducedMotion:'reduce',locale:'en-US',timezoneId:'UTC'});
    await context.addCookies([{name:'swarm_session',value:'layout-test-token',url:server.base}]);
    await context.addInitScript(()=>localStorage.setItem('swarm.theme','light'));
    const page=await context.newPage();page.setDefaultTimeout(20000);
    const errors=[];page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',route=>new URL(route.request().url()).origin===server.base?route.continue():route.abort());
    for(const [name,bot] of [['quinn',server.fixture.quinn],['trading',server.fixture.trading]]) {
      const flowRequests=[];const count=request=>{if(new URL(request.url()).pathname===`/api/bots/${bot.id}/flow`&&request.method()==="GET")flowRequests.push(request.url());};
      page.on('request',count);
      await page.goto(`${server.base}/#bot/${bot.id}/details/flow`);
      const chart=page.locator('.flow-chart');await chart.waitFor();
      await page.waitForTimeout(1500);page.off('request',count);
      assert.equal(flowRequests.length,1,`one shared flow fetch for ${name}, got ${flowRequests.length}`);
      assert.equal(await chart.locator('.flow-lane').count(),7);
      assert.doesNotMatch(await chart.innerText(),/Gmail/i);
      if(name==='quinn') {assert.match(await chart.innerText(),/No connected apps used yet/);assert.match(await chart.innerText(),/No schedules/);}
      else {
        assert.match(await chart.innerText(),/GitHub/);assert.match(await chart.innerText(),/Market data request failed/);
        const routine=chart.locator('button[data-kind="routine"]').first();await routine.focus();await page.keyboard.press('Enter');
        const dialog=page.getByRole('dialog',{name:'Review market signals'});await dialog.waitFor();
        assert.match(await dialog.innerText(),/Last run/);assert.match(await dialog.innerText(),/Next run/);assert.match(await dialog.innerText(),/America\/New_York/);
        await page.keyboard.press('Tab');assert.ok(await dialog.evaluate(el=>el.contains(document.activeElement)));
        await page.keyboard.press('Escape');await dialog.waitFor({state:'detached'});
        assert.equal(await routine.evaluate(el=>el===document.activeElement),true);
        for(const button of await chart.getByRole('button',{name:/^Show \d+ more$/}).all())await button.click();
        assert.match(await chart.innerText(),/Strategy validation/);
      }
      const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1);assert.equal(overflow,false,`${name} overflow at ${width}`);
      const box=await chart.boundingBox();await page.setViewportSize({width,height:Math.ceil(box.height)+500});
      const file=`${name}-${width}.png`;await chart.screenshot({path:path.join(evidence,file)});fs.copyFileSync(path.join(evidence,file),path.join(published,file));await page.setViewportSize({width,height:1000});
    }
    const trading=server.fixture.trading,quinn=server.fixture.quinn;
    await page.goto(`${server.base}/#bot/${trading.id}/details/setup/responsibilities`);
    const apps=page.getByRole('region',{name:'Apps this bot uses'});await apps.waitFor();await apps.getByText('GitHub',{exact:true}).waitFor();assert.doesNotMatch(await apps.innerText(),/Gmail/);
    await page.goto(`${server.base}/#bot/${quinn.id}/details/setup/responsibilities`);
    await page.getByRole('region',{name:'Apps this bot uses'}).getByText('No connected apps used yet.').waitFor();
    await page.goto(`${server.base}/#bot/${trading.id}/details/activity`);
    await page.locator('.bot-runs').getByText('Review market signals',{exact:true}).waitFor();
    await page.goto(`${server.base}/#bot/${trading.id}/details/files/reports`);
    await page.getByRole('button',{name:'Preview strategy-report.md'}).waitFor();
    await page.evaluate(id=>{location.hash=`#bot/${id}/details/files/reports`;},quinn.id);
    await page.locator('.artifact-library').waitFor();await page.waitForFunction(()=>!document.querySelector('.artifact-library')?.textContent?.includes('Loading your library'));
    assert.equal(await page.getByRole('button',{name:'Preview strategy-report.md'}).count(),0);
    assert.equal((await page.request.get(`${server.base}/api/checkins`)).status(),200);
    const db=new Database(server.dbPath);
    db.prepare("INSERT INTO proactivity(user_id,enabled,times,timezone,updated_at) VALUES(?,1,'[\"09:00\"]','UTC',?) ON CONFLICT(user_id) DO UPDATE SET enabled=1").run(server.fixture.userId,Date.now());
    await page.goto(`${server.base}/#bot/${quinn.id}/details/flow`);
    await page.locator('.flow-chart button[data-kind="watch"]').click();
    await page.getByRole('dialog',{name:'Proactive check-ins'}).getByRole('button',{name:'Open related settings or activity'}).click();
    await page.locator('.synopsis-panel').waitFor();
    db.prepare('DELETE FROM proactivity WHERE user_id=?').run(server.fixture.userId);db.close();
    assert.deepEqual(errors,[]);console.log(`PASS flows, details keyboard, Setup, Activity and Artifacts at ${width}`);await context.close();
  }
} finally {await browser.close();await server.close();}
