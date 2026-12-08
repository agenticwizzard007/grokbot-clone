// Shared workflow headings retain their original level outside the bot page.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright';
import { botPageServer,botPageContext,openBotPage } from './bot-page-fixture.mjs';
const server=await botPageServer(),browser=await chromium.launch({executablePath:'/usr/bin/google-chrome',args:['--no-sandbox']});
const results=[];
try {
 const setup=await fetch(`${server.api}/api/bots/${server.profiles[0].id}/setup`,{headers:{Cookie:'swarm_session=layout-test-token'}}).then(r=>r.json());
 setup.manifest.brief.workflows=[{name:'Review project progress',trigger:'A new update arrives',steps:['Read the update','List the next steps'],output:'A progress summary'}];
 for(const width of [390,1024])for(const theme of ['light','dark']){
  const context=await botPageContext(browser,server,width,theme),page=await context.newPage();let status=200;
  await context.route('**/api/bots/*/setup',route=>route.fulfill({status,json:status===200?setup:{error:'Configuration unavailable.'}}));
  async function check(name,run){try{await run();results.push({name,width,theme,issues:[]});console.log(`PASS ${name} ${width} ${theme}`);}catch(error){results.push({name,width,theme,issues:[error.message]});console.log(`FAIL ${name} ${width} ${theme}: ${error.message}`);}}
  await check('bot workflow headings',async()=>{
   await openBotPage(page,server,'/details/tasks');await page.locator('.workflow-plans__name:visible').waitFor();
   assert.equal(await page.locator('.workflow-plans__heading :is(h2,h3):visible').evaluate(el=>el.tagName),'H2');
   assert.equal(await page.locator('.workflow-plans__name:visible').evaluate(el=>el.tagName),'H3');
   assert.equal(await page.locator('.workflow-plan__detail :is(h3,h4):visible').evaluate(el=>el.tagName),'H3');
  });
  await check('global workflow headings unchanged',async()=>{
   await page.goto(server.base+'/#tasks');await page.locator('.workflow-plans__name:visible').waitFor();
   assert.equal(await page.locator('.workflow-plans__heading :is(h2,h3):visible').evaluate(el=>el.tagName),'H3');
   assert.equal(await page.locator('.workflow-plans__name:visible').evaluate(el=>el.tagName),'H4');
  });
  for(const code of [404,500])await check(`setup ${code} fallback`,async()=>{
   status=code;await page.goto('about:blank');await openBotPage(page,server,'/details/setup');
   await page.getByText(code===404?'Current instructions':'Configuration unavailable.',{exact:true}).waitFor();
   assert.equal(await page.getByRole('tablist',{name:'Bot configuration sections'}).count(),0,'Unavailable setup retains its original fallback, without inactive section tabs');
  });
  await context.close();
 }
}finally{await browser.close();await server.close();}
if(process.env.HEADING_REPORT)fs.writeFileSync(process.env.HEADING_REPORT,JSON.stringify(results,null,2)+'\n');
console.log(`${results.filter(r=>!r.issues.length).length}/${results.length} heading and fallback cases passed`);
assert.equal(results.filter(r=>r.issues.length).length,0);
