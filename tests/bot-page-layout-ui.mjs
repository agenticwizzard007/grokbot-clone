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
  check(required('[data-bot-status]').textContent === (bot.profile === 'working' ? 'Working' : bot.profile === 'needs-you' ? 'Needs you' : bot.profile === 'room' ? 'Room' : bot.profile === 'setup' ? 'Setup' : 'Ready'), 'Real bot status');
  check([...header.querySelectorAll('.pb-pill')].some(el => el.textContent === 'Primary') === bot.isPrimary, 'Separate Primary pill');
  check(required('[data-bot-status]').classList.contains('pb-pill--warn') === (bot.profile === 'needs-you'), 'Needs you status uses the attention pill');
  {
    // Flow lanes that sit side by side start their first line of content at the same top.
    const lanes=[...document.querySelectorAll('.flow-tab .flow-lane')].map(lane=>({box:lane.getBoundingClientRect(),first:lane.querySelector('.layout-section__content > :not(:empty)')?.getBoundingClientRect()})).filter(l=>l.first);
    for(let i=0;i+1<lanes.length;i+=2)if(close(lanes[i].box.top,lanes[i+1].box.top))check(close(lanes[i].first.top,lanes[i+1].first.top),'Flow lanes in one row align their first content');
  }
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
    const row=required('.pb-bot-tabs .priority-nav__row');
    check(close(row.getBoundingClientRect().height,44), 'Main tab row is 44 px');
    check(close(required('.pb-bot-tabs .priority-nav__row > button svg').getBoundingClientRect().left,h.left), 'First tab icon starts on shared left edge');
    const expected = bot.profile === 'room' ? ['Chat','Activity','Tasks','Artifacts','Settings'] : ['Chat','Flow','Activity','Tasks','Artifacts','Setup','Settings'];
    check(JSON.stringify([...tabs.querySelectorAll('.priority-nav__measure > [data-nav-index]')].map(el => el.textContent)) === JSON.stringify(expected), 'Every expected destination exists');
    if(innerWidth>=1024) check(!tabs.querySelector('.priority-nav__more'), 'All main tabs fit at 1024 and wider');
    check([...document.querySelectorAll('h1')].filter(visible).length===1, 'Exactly one page h1, including rendered setup files');
    if(innerWidth<=760){
      check(header.querySelector('.bot-page-header__actions').children.length===1, 'Phone action row contains only Open chat');
      check(header.querySelector('.bot-page-header__back .shell-menu'), 'Global navigation is beside Back');
    }
    if (bot.kind !== 'room') required('.shell-header .bot-model-label');
    const setupTabs = document.querySelector('[role=tablist][aria-label="Bot configuration sections"]');
    if (setupTabs && visible(setupTabs.closest('.priority-nav'))) {
      const secondary = setupTabs.closest('.priority-nav').getBoundingClientRect();
      check(close(secondary.top,t.bottom+24),'Setup subtabs directly follow main tabs');
      for (const selector of ['.flow-compact','[aria-label="Apps this bot uses"]','.pb-setup-status']) {
        const below = required(selector).getBoundingClientRect();
        check(secondary.bottom <= below.top,'Setup navigation precedes flow, apps and status');
      }
    }
    const typeFilter = document.querySelector('select[aria-label="Artifact type"]');
    if (typeFilter && visible(typeFilter)) {
      const style=getComputedStyle(typeFilter), canvas=document.createElement('canvas'), ctx=canvas.getContext('2d');
      ctx.font=style.font;
      const textWidth=Math.max(...[...typeFilter.options].map(option=>ctx.measureText(option.textContent).width));
      check(typeFilter.clientWidth>=textWidth+parseFloat(style.paddingLeft)+parseFloat(style.paddingRight)+20,'Every type filter option fits with its arrow');
    }
    const summary = document.querySelector('.bot-artifact-summary');
    if (summary?.children.length === 1) check(close(summary.firstElementChild.getBoundingClientRect().width,c.width), 'Single summary fills the row');
    const runs = document.querySelector('.bot-runs-section'), feed = document.querySelector('.activity-feed');
    if (runs && feed) check(close(feed.getBoundingClientRect().top-runs.getBoundingClientRect().bottom,24), 'Runs and Tool activity are 24 px apart');
  }
  check(document.documentElement.scrollWidth<=innerWidth,'No horizontal page overflow');
  for(const root of [header,content,tabs].filter(Boolean)) for(const el of root.querySelectorAll('button,input,select,textarea,label,h1,h2,h3,p,span,strong,small,summary,a,[role=button],[role=switch]')){
    if(!visible(el)||el.closest('svg, pre, .md, [role=img]')) continue;
    const label=(el.textContent||el.getAttribute('aria-label')||'').trim().slice(0,70);
    if(label && el.clientWidth && !el.matches('input,select,textarea')) check(el.scrollWidth<=el.clientWidth,`Label fits: ${label} (${el.scrollWidth}/${el.clientWidth})`);
    if(el.matches('button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=switch]')) check(el.getBoundingClientRect().height>=44,`Control >=44: ${el.getAttribute('aria-label') || label} (${el.getBoundingClientRect().height})`);
    for(const node of el.childNodes){
      if(node.nodeType!==Node.TEXT_NODE)continue;
      for(const match of node.textContent.matchAll(/\S+/g)){
        const range=document.createRange();range.setStart(node,match.index);range.setEnd(node,match.index+match[0].length);
        check(new Set([...range.getClientRects()].filter(r=>r.width&&r.height).map(r=>Math.round(r.top))).size<=1,`Word is intact: ${match[0]}`);
      }
    }
  }
  for(const button of [...document.querySelectorAll('.bot-artifact-view .priority-nav__row > button')].filter(visible))check(button.getBoundingClientRect().width>=44,'Library view toggle width is at least 44 px');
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
  for(const nav of document.querySelectorAll('.priority-nav')) {
    if(!visible(nav))continue;
    const row=nav.querySelector('.priority-nav__row'), buttons=[...row.querySelectorAll('button')], r=row.getBoundingClientRect();
    check(buttons.length>0, 'Navigation has visible controls');
    for(const tab of buttons){
      const b=tab.getBoundingClientRect();
      check(close(b.top,r.top)&&close(b.height,44),'Navigation stays in one 44 px row');
      check(b.left>=r.left-1&&b.right<=r.right+1,'Every visible tab fits inside row');
      const natural=tab.dataset.navIndex===undefined?nav.querySelector('.priority-nav__measure > button:last-child'):nav.querySelector(`.priority-nav__measure > [data-nav-index="${tab.dataset.navIndex}"]`);
      check(!!natural && close(b.width,parseFloat(getComputedStyle(natural).width)-(nav.classList.contains('priority-nav--primary')&&tab===buttons[0]?6:0)),'Tab width equals its intrinsic content and padding');
      for(const label of tab.querySelectorAll('span'))check(label.scrollWidth<=label.clientWidth&&getComputedStyle(label).whiteSpace==='nowrap',`Whole tab label: ${label.textContent}`);
    }
    const all=[...nav.querySelectorAll('.priority-nav__measure > button')],more=all.pop(),gap=parseFloat(getComputedStyle(row).gap);
    const full=all.reduce((w,el)=>w+parseFloat(getComputedStyle(el).width),0)+gap*(all.length-1)-(nav.classList.contains('priority-nav--primary')?6:0);
    check(!!nav.querySelector('.priority-nav__more')===(full>nav.clientWidth), 'More appears exactly when needed');
    check(!nav.querySelector('.priority-nav__measure [aria-current="true"],.priority-nav__measure [aria-selected="true"],.priority-nav__measure [aria-pressed="true"],.priority-nav__measure [aria-checked="true"]') || !!row.querySelector('[aria-current="true"],[aria-selected="true"],[aria-pressed="true"],[aria-checked="true"]'), 'Active item stays in the row');
  }
  return [...new Set(issues)];
}
const server=await botPageServer();
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'/usr/bin/google-chrome',args:['--no-sandbox']});
const results=[], styles=new Map();
async function auditMenus(page){
 const originalURL=page.url();
 for(const nav of await page.locator('.priority-nav:visible').all()){
  const more=nav.locator('.priority-nav__more');if(!await more.count())continue;
  const expected=await nav.evaluate(el=>{const shown=[...el.querySelectorAll('.priority-nav__row [data-nav-index]')].map(e=>e.dataset.navIndex);return [...el.querySelectorAll('.priority-nav__measure [data-nav-index]')].filter(e=>!shown.includes(e.dataset.navIndex)).map(e=>({label:e.textContent, name:e.getAttribute('aria-label'),icons:e.querySelectorAll('svg').length}));});
  await more.click();assert.equal(await more.getAttribute('aria-expanded'),'true');
  const items=nav.getByRole('menuitem');assert.equal(await items.count(),expected.length);
  assert.deepEqual(await items.evaluateAll(els=>els.map(e=>({label:e.textContent,name:e.getAttribute('aria-label'),icons:e.querySelectorAll('svg').length}))),expected);
  assert.ok(await items.evaluateAll(els=>els.every(e=>{const r=e.getBoundingClientRect();return r.height>=44&&r.left>=0&&r.right<=innerWidth&&e.scrollWidth<=e.clientWidth&&[...e.querySelectorAll('span')].every(s=>s.scrollWidth<=s.clientWidth);})), 'Every menu item and label fits');
  await page.keyboard.press('End');assert.ok(await items.last().evaluate(e=>e===document.activeElement));
  await page.keyboard.press('ArrowDown');assert.ok(await items.first().evaluate(e=>e===document.activeElement));
  await page.keyboard.press('Escape');assert.ok(await more.evaluate(e=>e===document.activeElement));assert.equal(await more.getAttribute('aria-expanded'),'false');assert.equal(page.url(),originalURL,'Escape closes only the menu');
 }
}
async function chooseTab(page,name){
 assert.equal(await page.locator('.bot-page-header').count(),1,'Missing shared bot page header for navigation checks');
 const nav=page.getByRole('navigation',{name:'Conversation details sections',exact:true});
 const button=nav.getByRole('button',{name,exact:true});
 if(await button.isVisible())await button.click();else{await nav.getByRole('button',{name:'More',exact:true}).click();await nav.getByRole('menuitem',{name,exact:true}).click();}
}
async function auditStyles(page,width,theme){
 if(![390,1024].includes(width))return;
 const entries=await page.locator('.bot-secondary-nav .priority-nav__row button:visible').evaluateAll(buttons=>buttons.map(el=>{const s=getComputedStyle(el);return {selected:el.matches('[aria-current="true"],[aria-selected="true"],[aria-pressed="true"],[aria-checked="true"]'),style:[s.border,s.borderRadius,s.backgroundColor,s.height,s.fontSize,s.fontWeight]};}));
 for(const {selected,style}of entries){assert.equal(style[3],'44px');const key=`${width}/${theme}/${selected}`;if(styles.has(key))assert.deepEqual(style,styles.get(key),`Consistent secondary navigation: ${key}`);else styles.set(key,style);}
}
try{
 const cases=(process.env.BOT_PAGE_WIDTHS||'320,390,768,900,979,1024,1280').split(',').map(Number).flatMap(width=>['light','dark'].flatMap(theme=>server.profiles.filter(bot=>!process.env.BOT_PAGE_PROFILES||process.env.BOT_PAGE_PROFILES.split(',').includes(bot.profile)).map(bot=>({width,theme,bot}))));
 async function auditCase({width,theme,bot}){
  const context=await botPageContext(browser,server,width,theme,bot),page=await context.newPage();page.setDefaultTimeout(10000);
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  for(const [tab,suffix]of botPageRoutes.filter(([,suffix])=>suffix && (bot.profile !== 'room' || !/flow|setup/.test(suffix)))){
   let issues=[];
   try{await openBotPage(page,server,suffix,bot);
    assert.equal(await page.locator('.bot-page-header').count(),1,'Missing required bot page header');
    if(tab==='activity' && bot.kind!=='room')await page.getByRole('group',{name:'Handoff direction',exact:true}).waitFor();
    if(tab==='tasks')await page.getByRole('radiogroup',{name:'Task filter',exact:true}).waitFor();
    if(tab==='artifact-library')for(const name of ['Artifact collection','Artifact view'])await page.getByRole('group',{name,exact:true}).waitFor();
    if(tab.startsWith('setup'))await page.getByRole('tablist',{name:'Bot configuration sections',exact:true}).waitFor();
    if(suffix.startsWith('/settings'))await page.getByRole('navigation',{name:'Bot settings sections',exact:true}).waitFor();
    if(suffix.startsWith('/settings')){await page.locator('.bot-page-content details').evaluateAll(els=>els.forEach(e=>e.open=true));await page.waitForTimeout(100);}
    issues=await page.evaluate(inspectBotPage,bot);await auditMenus(page);await auditStyles(page,width,theme);
    if(tab==='artifact-library'){
      const collections=page.getByRole('group',{name:'Artifact collection',exact:true});
      const shared=collections.getByRole('button',{name:/Shared with me/});
      if(await shared.isVisible())await shared.click();else{await collections.getByRole('button',{name:'More',exact:true}).click();await collections.getByRole('menuitem',{name:/Shared with me/}).click();}
      await page.waitForTimeout(50);issues.push(...await page.evaluate(inspectBotPage,bot));await auditMenus(page);await auditStyles(page,width,theme);
      await page.getByRole('button',{name:'List view',exact:true}).click();await auditStyles(page,width,theme);
    }
    issues.push(...errors.splice(0));}
   catch(error){issues.push(error.message)}
   results.push({tab,profile:bot.profile,width,theme,issues});console.log(`${issues.length?'FAIL':'PASS'} ${bot.profile}/${tab} ${width} ${theme}${issues.length?': '+issues.join('; '):''}`);
  }
  if (bot.profile === 'primary') {
  // Chat remains a working destination. Back and the primary action return there too.
  try{
   await openBotPage(page,server,'/details/activity');
   await chooseTab(page,'Chat');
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
   await chooseTab(page,'Bot settings');
   const name=page.getByRole('textbox',{name:'Name',exact:true});await name.fill('Unsaved fixture title');
   await chooseTab(page,'Setup');
   const guard=page.getByRole('alertdialog',{name:'Discard unsaved changes?'});await guard.waitFor();
   await guard.getByRole('button',{name:'Keep editing',exact:true}).click();assert.equal(await name.inputValue(),'Unsaved fixture title');
   await chooseTab(page,'Setup');await guard.getByRole('button',{name:'Discard',exact:true}).click();
   await page.getByRole('tablist',{name:'Bot configuration sections'}).waitFor();
   results.push({tab:'settings-navigation',width,theme,issues:[]});console.log(`PASS settings-navigation ${width} ${theme}`);
  } catch(error) { results.push({tab:'settings-navigation',width,theme,issues:[error.message]});console.log(`FAIL settings-navigation ${width} ${theme}: ${error.message}`); }
  }
  await context.close();
 }
 await Promise.all(Array.from({length:Number(process.env.BOT_PAGE_WORKERS||2)},async()=>{while(cases.length)await auditCase(cases.shift());}));
 for(const theme of ['light','dark']){
  const context=await botPageContext(browser,server,768,theme),page=await context.newPage();
  try{
   await openBotPage(page,server,'/settings/general');
   for(const width of [761,768,900,979,1024,1280,390,320]){
    await page.setViewportSize({width,height:900});await page.waitForTimeout(150);
    assert.deepEqual(await page.evaluate(inspectBotPage,server.profiles[0]),[]);await auditMenus(page);
    if(width>760){await page.getByRole('button',{name:'Collapse sidebar',exact:true}).click();await page.waitForTimeout(200);await auditMenus(page);await page.getByRole('button',{name:'Expand sidebar',exact:true}).click();await page.waitForTimeout(200);assert.deepEqual(await page.evaluate(inspectBotPage,server.profiles[0]),[]);}
   }
   results.push({tab:'resize-sidebar',profile:'primary',width:768,theme,issues:[]});console.log(`PASS resize-sidebar ${theme}`);
  }catch(error){results.push({tab:'resize-sidebar',profile:'primary',width:768,theme,issues:[error.message]});console.log(`FAIL resize-sidebar ${theme}: ${error.message}`);}
  await context.close();
 }
}finally{await browser.close();await server.close();}
const out=process.env.BOT_PAGE_REPORT||'.context/bpl/layout-head.json';fs.mkdirSync(new URL('.',`file://${process.cwd()}/${out}`),{recursive:true});fs.writeFileSync(out,JSON.stringify(results,null,2)+'\n');
const failed=results.filter(r=>r.issues.length);console.log(`${results.length-failed.length}/${results.length} cases passed; ${failed.length} failed`);
assert.equal(failed.length,0,`${failed.length} bot page cases failed. See ${out}`);
