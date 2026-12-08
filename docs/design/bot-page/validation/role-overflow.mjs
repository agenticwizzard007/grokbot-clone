import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {botPageServer,botPageContext,openBotPage} from '../../../../tests/bot-page-fixture.mjs';
const server=await botPageServer(),browser=await chromium.launch({executablePath:'/usr/bin/google-chrome',args:['--no-sandbox']});
server.profiles[0].label='W'.repeat(40);
try{for(const width of [320,390,768,900,979,1024,1280])for(const theme of ['light','dark']){
 const context=await botPageContext(browser,server,width,theme),page=await context.newPage();
 await openBotPage(page,server,'/details/files');
 assert.ok(await page.locator('.bot-page-header__role').evaluate(el=>{
  const range=document.createRange();range.selectNodeContents(el);const parent=el.parentElement.getBoundingClientRect();
  return el.textContent==='W'.repeat(40)&&el.scrollWidth<=el.clientWidth&&[...range.getClientRects()].every(r=>r.left>=parent.left-1&&r.right<=parent.right+1);
 }),`${width} ${theme}: full role stays inside the identity lane`);
 console.log(`PASS role ${width} ${theme}`);await context.close();
}}finally{await browser.close();await server.close();}
