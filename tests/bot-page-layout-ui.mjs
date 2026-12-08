// Local geometry and navigation contract. BOT_PAGE_ROOT runs this same audit on base.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright';
import { botPageServer, botPageContext, botPageRoutes, openBotPage } from './bot-page-fixture.mjs';

function inspectBotPage() {
  const issues = [], close = (a,b) => Math.abs(a-b)<=1;
  const check = (ok, message) => { if (!ok) issues.push(message); };
  const visible = el => el.checkVisibility() && !el.closest('.sr-only, [inert], [hidden]') && el.getBoundingClientRect().width>0;
  const header = document.querySelector('.bot-page-header > .layout-page__content');
  const tabs = [...document.querySelectorAll('.pb-bot-tabs')].find(visible);
  const content = [...document.querySelectorAll('.bot-page-content')].find(visible);
  const back = document.querySelector('.shell-back'), avatar = [...document.querySelectorAll('.shell-header .bot-avatar')].find(visible);
  const heading = document.querySelector('.shell-header h1');
  check(!!header, 'Shared bot header is present'); check(!!content, 'Shared tab content is present'); check(!!tabs, 'Main tabs are present');
  check(!!heading && heading.textContent === 'Coordinator', 'Bot name is the page heading');
  check(!!back && back.getBoundingClientRect().height>=44, 'Back has a 44 px hit area');
  if (innerWidth<=760) check(back?.getAttribute('aria-label')==='Back', 'Phone Back accessible name');
  const size=innerWidth<=760?40:48;
  check(!!avatar && close(avatar.getBoundingClientRect().width,size) && close(avatar.getBoundingClientRect().height,size), `Avatar is ${size} px`);
  if(header&&content&&tabs){
    const h=header.getBoundingClientRect(),t=tabs.getBoundingClientRect(),c=content.getBoundingClientRect(),p=document.querySelector('.shell-content').getBoundingClientRect();
    check(close(h.left,t.left)&&close(t.left,c.left),`Shared left edge: ${h.left}/${t.left}/${c.left}`);
    check(close(h.width,c.width)&&close(h.width,t.width),`Shared widths: ${h.width}/${t.width}/${c.width}`);
    check(close(h.left-p.left,p.right-h.right),'Symmetric pane gutters');
    check(close(h.width,Math.min(960,p.width-(innerWidth<=760?32:64))),'960 px content max width and designed gutters');
    check(close(back.getBoundingClientRect().left,h.left)&&close(avatar.getBoundingClientRect().left,h.left),'Back and avatar start on the page grid');
    check(close(heading.getBoundingClientRect().left,avatar.getBoundingClientRect().right+16),'Name aligns to the identity lane');
    for(const tab of tabs.querySelectorAll('button')){
      const style=getComputedStyle(tab), r=tab.getBoundingClientRect(), label=tab.querySelector('span'), icon=tab.querySelector('svg');
      const natural=label.getBoundingClientRect().width+icon.getBoundingClientRect().width+parseFloat(style.columnGap)+parseFloat(style.paddingLeft)+parseFloat(style.paddingRight)+parseFloat(style.borderLeftWidth)+parseFloat(style.borderRightWidth);
      check(close(r.width,natural),`Tab is intrinsic width: ${tab.textContent} ${r.width}/${natural}`);
      check(style.flexGrow==='0'&&style.flexShrink==='0',`Tab cannot stretch or shrink: ${tab.textContent}`);
      check(getComputedStyle(label).whiteSpace==='nowrap',`Tab label stays whole: ${tab.textContent}`);
    }
    check(tabs.querySelectorAll('button').length===7,'All seven main tabs are available');
    check(!!document.querySelector('.shell-header .bot-model-label'),'Model uses the shared chat model label');
  }
  check(document.documentElement.scrollWidth<=innerWidth,'No horizontal page overflow');
  for(const root of [header,content,tabs].filter(Boolean)) for(const el of root.querySelectorAll('button,label,h1,h2,h3,p,span,strong,small,summary,a')){
    if(!visible(el)||el.closest('svg, pre, .md')) continue;
    const label=(el.textContent||el.getAttribute('aria-label')||'').trim().slice(0,70);
    if(el.clientWidth) check(el.scrollWidth<=el.clientWidth,`Label fits: ${label} (${el.scrollWidth}/${el.clientWidth})`);
    if(el.matches('button')) check(el.getBoundingClientRect().height>=44,`Button >=44: ${label}`);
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
 for(const width of (process.env.BOT_PAGE_WIDTHS||'320,390,768,1024,1280').split(',').map(Number))for(const theme of ['light','dark']){
  const context=await botPageContext(browser,server,width,theme),page=await context.newPage();page.setDefaultTimeout(10000);
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  for(const [tab,suffix]of botPageRoutes.filter(([,suffix])=>suffix)){
   let issues=[];
   try{await openBotPage(page,server,suffix);issues=await page.evaluate(inspectBotPage);issues.push(...errors.splice(0));}
   catch(error){issues.push(error.message)}
   results.push({tab,width,theme,issues});console.log(`${issues.length?'FAIL':'PASS'} ${tab} ${width} ${theme}${issues.length?': '+issues.join('; '):''}`);
  }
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
  await context.close();
 }
}finally{await browser.close();await server.close();}
const out=process.env.BOT_PAGE_REPORT||'.context/bpl/layout-head.json';fs.mkdirSync(new URL('.',`file://${process.cwd()}/${out}`),{recursive:true});fs.writeFileSync(out,JSON.stringify(results,null,2)+'\n');
const failed=results.filter(r=>r.issues.length);console.log(`${results.length-failed.length}/${results.length} cases passed; ${failed.length} failed`);
assert.equal(failed.length,0,`${failed.length} bot page cases failed. See ${out}`);
