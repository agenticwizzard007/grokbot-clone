// Local geometry and navigation contract. BOT_PAGE_ROOT runs this same audit on base.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright';
import { botPageServer, botPageContext, botPageRoutes, openBotPage } from './bot-page-fixture.mjs';

function inspectBotPage(bot) {
  const issues = [], close = (a,b) => Math.abs(a-b)<=1;
  const check = (ok, message) => { if (!ok) issues.push(message); };
  const visible = el => el.checkVisibility() && !el.closest('.sr-only, [inert], [hidden]') && el.getBoundingClientRect().width>0;
  const required = selector => {
    const el = [...document.querySelectorAll(selector)].find(visible);
    if (!el) throw new Error(`Missing visible required bot page element: ${selector}`);
    return el;
  };
  const header = required('.bot-page-header > .layout-page__content');
  const tabs = required('.pb-bot-tabs'), content = required('.bot-page-content');
  const back = required('.shell-back'), avatar = required('.shell-header .bot-avatar');
  const heading = required('.shell-header h1');
  check(heading.textContent === bot.name, 'Bot name is the page heading');
  check(back.getBoundingClientRect().height>=44, 'Back has a 44 px hit area');
  if (innerWidth<=760) check(back.getAttribute('aria-label')==='Back', 'Phone Back accessible name');
  check(required('[data-bot-status]').textContent === (bot.profile === 'room' ? 'Room' : bot.profile === 'setup' ? 'Setup' : 'Ready'), 'Real bot status');
  check([...header.querySelectorAll('.pb-pill')].some(el => el.textContent === 'Primary') === bot.isPrimary, 'Separate Primary pill');
  check(required('.bot-page-header__role').textContent === bot.label, 'Bot role stays visible');
  if (innerWidth > 760) check(required('.sidebar').getBoundingClientRect().width > 200, 'Desktop sidebar is open');
  const size=innerWidth<=760?40:48;
  check(!!avatar && close(avatar.getBoundingClientRect().width,size) && close(avatar.getBoundingClientRect().height,size), `Avatar is ${size} px`);
  {
    const h=header.getBoundingClientRect(),t=tabs.getBoundingClientRect(),c=content.getBoundingClientRect(),p=document.querySelector('.shell-content').getBoundingClientRect();
    check(close(h.left,t.left)&&close(t.left,c.left),`Shared left edge: ${h.left}/${t.left}/${c.left}`);
    check(close(h.width,c.width)&&close(h.width,t.width),`Shared widths: ${h.width}/${t.width}/${c.width}`);
    check(close(h.left-p.left,p.right-h.right),'Symmetric pane gutters');
    check(close(h.width,Math.min(960,p.width-(innerWidth<=760?32:64))),'960 px content max width and designed gutters');
    check(close(back.getBoundingClientRect().left,h.left)&&close(avatar.getBoundingClientRect().left,h.left),'Back and avatar start on the page grid');
    check(close(heading.getBoundingClientRect().left,avatar.getBoundingClientRect().right+16),'Name aligns to the identity lane');
    for(const tab of tabs.querySelectorAll('button')){
      const r=tab.getBoundingClientRect(), label=required('.pb-bot-tabs span');
      check(close(r.width,112), `Tab uses a compact 112 px cell: ${tab.textContent} ${r.width}`);
      check(r.left >= t.left-1 && r.right <= t.right+1 && r.top >= t.top-1 && r.bottom <= t.bottom+1, `Tab fully visible inside strip: ${tab.textContent}`);
      check(r.left >= 0 && r.right <= innerWidth, `Tab fully inside viewport: ${tab.textContent}`);
      check(getComputedStyle(label).whiteSpace==='nowrap', `Tab label stays whole: ${tab.textContent}`);
    }
    check(tabs.scrollWidth <= tabs.clientWidth && tabs.scrollLeft === 0, 'All tabs visible without scrolling');
    const expected = bot.profile === 'room' ? ['Chat','Activity','Tasks','Artifacts','Settings'] : ['Chat','Flow','Activity','Tasks','Artifacts','Setup','Settings'];
    check(JSON.stringify([...tabs.querySelectorAll('button')].map(el => el.textContent)) === JSON.stringify(expected), 'Every expected tab is visible');
    if (bot.kind !== 'room') required('.shell-header .bot-model-label');
    const summary = document.querySelector('.bot-artifact-summary');
    if (summary?.children.length === 1) check(close(summary.firstElementChild.getBoundingClientRect().width,c.width), 'Single summary fills the row');
    const runs = document.querySelector('.bot-runs-section'), feed = document.querySelector('.activity-feed');
    if (runs && feed) check(close(feed.getBoundingClientRect().top-runs.getBoundingClientRect().bottom,24), 'Runs and Tool activity are 24 px apart');
  }
  check(document.documentElement.scrollWidth<=innerWidth,'No horizontal page overflow');
  for(const root of [header,content,tabs].filter(Boolean)) for(const el of root.querySelectorAll('button,input,select,textarea,label,h1,h2,h3,p,span,strong,small,summary,a,[role=button],[role=switch]')){
    if(!visible(el)||el.closest('svg, pre, .md, [role=img]')) continue;
    const label=(el.textContent||el.getAttribute('aria-label')||'').trim().slice(0,70);
    if(el.clientWidth && !el.matches('input,select,textarea')) check(el.scrollWidth<=el.clientWidth,`Label fits: ${label} (${el.scrollWidth}/${el.clientWidth})`);
    if(el.matches('button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=switch]')) check(el.getBoundingClientRect().height>=44,`Control >=44: ${el.getAttribute('aria-label') || label} (${el.getBoundingClientRect().height})`);
    for(const node of el.childNodes){
      if(node.nodeType!==Node.TEXT_NODE)continue;
      for(const match of node.textContent.matchAll(/\S+/g)){
        const range=document.createRange();range.setStart(node,match.index);range.setEnd(node,match.index+match[0].length);
        check(new Set([...range.getClientRects()].filter(r=>r.width&&r.height).map(r=>Math.round(r.top))).size<=1,`Word is intact: ${match[0]}`);
      }
    }
  }
  for(const page of document.querySelectorAll('.bot-page-header, .bot-page-body')){
    const style=getComputedStyle(page); check(close(parseFloat(style.paddingLeft),parseFloat(style.paddingRight)),'Page padding is symmetric');
  }
  const cards=[...document.querySelectorAll('.bot-page-content [data-layout="card"]')].filter(visible);
  for(const card of cards){
    const s=getComputedStyle(card);check(s.borderRadius==='12px'&&s.borderTopWidth==='1px','Shared card radius and border');
    check(s.paddingLeft==='16px'&&s.paddingRight==='16px','Shared card horizontal padding');
    for(const other of cards){
      if(card===other||card.contains(other)||other.contains(card)||card.parentElement!==other.parentElement)continue;
      const a=card.getBoundingClientRect(),b=other.getBoundingClientRect();
      check(close(a.width,b.width),'Sibling cards have equal widths');
      if(Math.min(a.right,b.right)>Math.max(a.left,b.left)+1)check(close(a.left,b.left)&&close(a.right,b.right),'Column cards have shared edges');
    }
  }
  return [...new Set(issues)];
}
const server=await botPageServer();
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'/usr/bin/google-chrome',args:['--no-sandbox']});
const results=[];
try{
 for(const width of (process.env.BOT_PAGE_WIDTHS||'320,390,768,900,979,1024,1280').split(',').map(Number))for(const theme of ['light','dark'])for(const bot of server.profiles){
  const context=await botPageContext(browser,server,width,theme,bot),page=await context.newPage();page.setDefaultTimeout(10000);
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  for(const [tab,suffix]of botPageRoutes.filter(([,suffix])=>suffix && (bot.profile !== 'room' || !/flow|setup/.test(suffix)))){
   let issues=[];
   try{await openBotPage(page,server,suffix,bot);issues=await page.evaluate(inspectBotPage,bot);issues.push(...errors.splice(0));}
   catch(error){issues.push(error.message)}
   results.push({tab,profile:bot.profile,width,theme,issues});console.log(`${issues.length?'FAIL':'PASS'} ${bot.profile}/${tab} ${width} ${theme}${issues.length?': '+issues.join('; '):''}`);
  }
  if (bot.profile === 'primary') {
  // Chat remains a working destination. Back and the primary action return there too.
  try{
   await openBotPage(page,server,'/details/activity');
   await page.getByRole('navigation',{name:'Conversation details sections'}).getByRole('button',{name:'Chat',exact:true}).click();
   await page.locator('.composer__input').waitFor();
   const chatModel=await page.locator('#shell-chat-header .bot-model-label').textContent();
   await openBotPage(page,server,'/details/activity');
   assert.equal(await page.locator('.bot-page-header .bot-model-label').textContent(),chatModel);
   await page.locator('.shell-header__open-chat').click();await page.locator('.composer__input').waitFor();
   await openBotPage(page,server,'/details/tasks');await page.locator('.shell-back').click();await page.locator('.composer__input').waitFor();
   results.push({tab:'chat-links',width,theme,issues:[]});console.log(`PASS chat-links ${width} ${theme}`);
  }catch(error){results.push({tab:'chat-links',width,theme,issues:[error.message]});console.log(`FAIL chat-links ${width} ${theme}: ${error.message}`)}
  try {
   await openBotPage(page,server,'/details/activity');
   const tabs=page.getByRole('navigation',{name:'Conversation details sections'});
   await tabs.getByRole('button',{name:'Bot settings',exact:true}).click();
   const name=page.getByRole('textbox',{name:'Name',exact:true});await name.fill('Unsaved fixture title');
   await tabs.getByRole('button',{name:'Setup',exact:true}).click();
   const guard=page.getByRole('alertdialog',{name:'Discard unsaved changes?'});await guard.waitFor();
   await guard.getByRole('button',{name:'Keep editing',exact:true}).click();assert.equal(await name.inputValue(),'Unsaved fixture title');
   await tabs.getByRole('button',{name:'Setup',exact:true}).click();await guard.getByRole('button',{name:'Discard',exact:true}).click();
   await page.getByRole('tablist',{name:'Bot configuration sections'}).waitFor();
   results.push({tab:'settings-navigation',width,theme,issues:[]});console.log(`PASS settings-navigation ${width} ${theme}`);
  } catch(error) { results.push({tab:'settings-navigation',width,theme,issues:[error.message]});console.log(`FAIL settings-navigation ${width} ${theme}: ${error.message}`); }
  }
  await context.close();
 }
}finally{await browser.close();await server.close();}
const out=process.env.BOT_PAGE_REPORT||'.context/bpl/layout-head.json';fs.mkdirSync(new URL('.',`file://${process.cwd()}/${out}`),{recursive:true});fs.writeFileSync(out,JSON.stringify(results,null,2)+'\n');
const failed=results.filter(r=>r.issues.length);console.log(`${results.length-failed.length}/${results.length} cases passed; ${failed.length} failed`);
assert.equal(failed.length,0,`${failed.length} bot page cases failed. See ${out}`);
