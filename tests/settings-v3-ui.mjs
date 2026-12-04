// Local seeded Settings geometry, copy and navigation matrix.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright';
import { layoutServer } from './layout-fixture.mjs';
import { inspectAlignment } from './layout-alignment-ui.mjs';
import { readableWords } from './paper-label-geometry.mjs';
import { boxFullyVisible } from './ui-box-assertions.mjs';
const sections = (process.env.SETTINGS_SECTIONS || 'general,subscriptions,keys,usage,permissions,apps,account,computer,messaging,mcp,learning').split(',');
const layoutEnabled = sections.includes('appearance/dashboards');
const server = await layoutServer({ customization: layoutEnabled, dist: process.env.SETTINGS_DIST });
const browser = await chromium.launch({executablePath:'/usr/bin/google-chrome',args:['--no-sandbox']});
const out = process.env.SETTINGS_EVIDENCE || 'docs/design/paper/build/pb-c'; fs.mkdirSync(out,{recursive:true});fs.mkdirSync('.context/settings-v3',{recursive:true});
const reportPath = process.env.SETTINGS_REPORT || '.context/settings-v3/report.json';
const report=[];

async function checkPortal(page, dialog, width) {
  const geometry = await dialog.evaluate(el => {
    const box = el.getBoundingClientRect();
    const title = el.querySelector('h1');
    const close = el.querySelector('.settings-connect-sheet__close')?.getBoundingClientRect();
    const buttons = [...el.querySelectorAll('.cfg-btn')].filter(button => button.checkVisibility());
    return {
      portaled: el.closest('.modal-root')?.parentElement === document.body,
      left: box.left, right: box.right, width: box.width,
      title: title ? getComputedStyle(title).fontSize : null,
      close: close ? { width: close.width, height: close.height } : null,
      controls: buttons.map(button => ({ height: button.getBoundingClientRect().height, border: getComputedStyle(button).borderTopWidth })),
    };
  });
  assert.ok(geometry.portaled, 'Settings dialog is a body portal');
  assert.ok(geometry.left >= -1 && geometry.right <= width + 1, 'Settings dialog fits the viewport');
  if (width > 760) assert.ok(Math.abs(geometry.width - 640) <= 1, `Desktop Settings dialog is 640px, got ${geometry.width}px`);
  assert.equal(geometry.title, geometry.close ? (width <= 760 ? '22px' : '24px') : '28px', 'Settings portal uses its expected title typography');
  assert.ok(geometry.controls.length && geometry.controls.every(control => control.height >= 44 && control.border === '1px'), 'Settings portal actions keep 44px targets and 1px borders');
  const action = geometry.close
    ? dialog.getByRole('button', { name: 'Close connection', exact: true })
    : dialog.locator('.cfg-btn:visible:enabled').first();
  if (geometry.close) {
    const target = width <= 760 ? 44 : 36;
    assert.ok(geometry.close.width >= target && geometry.close.height >= target, `Connection Close has a ${target}px target`);
  }
  await page.keyboard.press('Tab');
  await action.focus();
  assert.ok(await action.evaluate(el => el.matches(':focus-visible') && getComputedStyle(el).outlineWidth === '2px'), 'Portal action shows a keyboard focus ring');
}

try {
for(const width of (process.env.SETTINGS_WIDTHS || '320,390,500,768,1280').split(',').map(Number)) for(const theme of ['light','dark']) {
 const context=await browser.newContext({viewport:{width,height:width<=760?844:900},colorScheme:theme,reducedMotion:'reduce'});
 await context.addCookies([{name:'swarm_session',value:'layout-test-token',url:server.base}]);
 if (layoutEnabled) await context.route('**/api/ui/config', async route => {
  if (route.request().method() !== 'GET') return route.continue();
  const response = await route.fetch();
  if (!response.ok()) return route.fulfill({ response });
  const config = await response.json();
  config.doc.theme.mode = theme;
  await route.fulfill({ response, json: config });
 });
 await context.addInitScript(theme=>{if(location.origin==='null') return;localStorage.setItem('swarm.theme',theme); localStorage.setItem('swarm.sidebarCollapsed','0');},theme);
 const page=await context.newPage(); page.setDefaultTimeout(15000);
 for(const section of sections) {
  const slug = section.replaceAll('/', '-');
  const issues=[]; const errors=[]; const onError=e=>errors.push(e.message); page.on('pageerror',onError);
  let counts;
  try {
   await page.goto('about:blank');await page.goto(server.base+'/#settings/'+section);
   const surface=page.locator('.app-settings__page'); await surface.waitFor(); await page.waitForTimeout(700);
   if(['subscriptions','usage'].includes(section)) await page.waitForFunction(() => ![...document.querySelectorAll('.app-settings__page .cfg-chip')].some(el => el.textContent.trim() === 'Checking'));
   issues.push(...await page.evaluate(inspectAlignment,{selector:'.app-settings'}));
   try { await readableWords(surface); } catch(e) {issues.push(e.message);}
   for(const logo of await surface.locator('.provider-icon').all()) if(await logo.isVisible()) { try {await boxFullyVisible(logo,{width:16,height:16});}catch(e){issues.push(e.message);}}
   if(width<=760) assert.equal(await page.locator('button[aria-label="Back"]:not([inert] *)').count(),1,'one phone Back');
   else {
    assert.equal(await page.locator('.sidebar').count(),0,'Settings hides the chat sidebar');
    assert.equal(await page.locator('.shell-header').isVisible(),false,'Desktop Settings hides the shared shell header');
    assert.equal(await page.locator('.app-settings__nav').evaluate(el=>el.getBoundingClientRect().width),288,'Desktop Settings navigation is 288px');
    const shell=await page.locator('.shell-content').boundingBox();
    assert.equal(shell.x,0,'Settings begins at the viewport edge');
    assert.equal(shell.width,width,'Settings fills the viewport');
    assert.equal(await page.locator('.settings-search').evaluate(el=>el.getBoundingClientRect().height),44,'Settings search keeps the shared control height');
   }
   counts=await page.evaluate(()=>{
    const words=t=>t.trim().split(/\s+/).filter(Boolean).length;
    const main=document.querySelector('.shell-content').cloneNode(true);
    main.querySelectorAll('.phone-tabs,.sr-only').forEach(e=>e.remove());
    const visibleText=root=>{let text='';const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);for(let n=walker.nextNode();n;n=walker.nextNode()){if(n.parentElement.checkVisibility()&&!n.parentElement.closest('.sr-only,.phone-tabs'))text+=' '+n.textContent;}return text;};
    return {page:words(visibleText(document.querySelector('.app-settings__page'))),main:words(visibleText(document.querySelector('.shell-content')))};
   });
   await page.locator('.app-settings__main').evaluate(el=>el.scrollTop=0);
   if([320,390,1280].includes(width)) await page.screenshot({path:`${out}/after-${slug}-${width}-${theme}.png`});
   const checkState = async (name, scope=surface) => {
    // The connection header's compact desktop Close is measured by checkPortal.
    issues.push(...(await page.evaluate(inspectAlignment,{selector:'.app-settings, .settings-connect-sheet__heading, .settings-connect-sheet__scroll, .appearance-dialog'})).map(issue=>`${name}: ${issue}`));
    try {await readableWords(scope);}catch(e){issues.push(`${name}: ${e.message}`);}
    for(const logo of await scope.locator('.provider-icon').all()) if(await logo.isVisible()) {try{await boxFullyVisible(logo,{width:16,height:16});}catch(e){issues.push(`${name}: ${e.message}`);}}
    if(width<=760) {
     const connectionClose = await scope.getByRole('button',{name:'Close connection',exact:true}).isVisible();
     assert.equal(await page.locator('button[aria-label="Back"]:not([inert] *):visible').count(),connectionClose?0:1,`${name}: visible phone Back controls`);
    }
    await page.screenshot({path:`${out}/${slug}-${name.toLowerCase().replaceAll(' ','-')}-${width}-${theme}.png`});
   };
   for(const info of await surface.locator('.settings-info__button').all()) {
    if(!await info.isVisible()) continue;
    await info.focus(); await surface.getByRole('tooltip').waitFor(); await checkState('Info');
    await info.press('Escape'); assert.equal(await surface.getByRole('tooltip').count(),0);
   }
   // Phones have no Keyboard section, so only wider screens open the shortcuts list.
   if(section==='general') {if(width>760){await surface.getByRole('button',{name:'View',exact:true}).click();await checkState('Shortcuts');} else assert.equal(await surface.getByRole('heading',{name:'Keyboard',exact:true}).count(),0,'Phones omit the Keyboard section');}
   if(section==='subscriptions') {
    await surface.getByRole('button',{name:'Connect OpenRouter',exact:true}).click();await page.getByRole('menuitem',{name:'Paste an API key',exact:true}).click();await checkState('Paste key');
    assert.equal(await surface.getByLabel('OpenRouter API key',{exact:true}).getAttribute('type'),'password');
    await surface.getByRole('button',{name:'Cancel',exact:true}).click();
    const connect=surface.locator('[data-layout="row"][data-provider="claude"]').getByRole('button',{name:'Connect',exact:true});
    await connect.click();
    const sheet=page.getByRole('dialog',{name:'Connect Claude',exact:true});await checkState('Connect sheet',sheet);
    await checkPortal(page,sheet,width);
    await sheet.locator('summary').filter({hasText:/^Connection options$/}).press('Enter');
    await sheet.getByRole('link',{name:'Sign-in instructions',exact:true}).waitFor();
    await checkState('Plan details',sheet);
    await sheet.getByRole('button',{name:'Close connection',exact:true}).click();
    await sheet.waitFor({state:'detached'});
    await page.waitForURL('**/#settings/subscriptions');
    await connect.and(page.locator(':focus')).waitFor();
   }
   if (section === 'appearance/dashboards') {
    await surface.getByRole('button', { name: 'Create new dashboard', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'New dashboard', exact: true });
    await checkState('New dashboard dialog', dialog);
    await checkPortal(page, dialog, width);
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
   }
   if(section==='keys') {await surface.locator('.openrouter-settings').getByRole('button',{name:'Add key',exact:true}).click();await checkState('Add API key');}
   if(section==='account') {
    for(const name of ['Sign-in methods','Sessions']) {
     const summary=surface.locator('summary').filter({hasText:name});await summary.click();
     await checkState(name);
     const inset=await summary.evaluate(el=>el.nextElementSibling.getBoundingClientRect().top-el.getBoundingClientRect().bottom);
     assert.ok(Math.abs(inset-16)<=1,`${name}: 16px between disclosure and content`);
    }
   }
   if(section==='learning') {
    for(const name of ['Review limits','Skill maintenance']) {
     const summary=surface.locator('summary').filter({hasText:name});
     // Desktop: the label follows its disclosure glyph. Phones: a row with the label first and a trailing chevron.
     assert.equal(await summary.evaluate(el=>getComputedStyle(el).justifyContent),width>760?'flex-start':'space-between',`${name}: disclosure label placement`);
     if(width<=760) assert.ok((await summary.boundingBox()).height>=44,`${name}: phone disclosure row is at least 44px`);
     await summary.click();await checkState(name);
    }
    const history=surface.locator('.learning-disclosure--row');
    const actionInset=await history.evaluate(el=>el.getBoundingClientRect().right-el.querySelector('button').getBoundingClientRect().right);
    assert.ok(Math.abs(actionInset)<=1,'History action aligns to the column edge');
   }
   if(section==='mcp') {
    await surface.getByRole('button',{name:'Add MCP server',exact:true}).click();await checkState('Add MCP server');
    await surface.locator('.mcp-advanced > summary').click();await checkState('MCP authentication');
    const labels=await surface.locator('.mcp-editor .layout-row__title:visible').evaluateAll(els=>els.map(el=>el.getBoundingClientRect().left));
    assert.ok(labels.length>1&&labels.every(left=>Math.abs(left-labels[0])<=1),'Advanced and main MCP fields share the label edge');
    const switches = await surface.locator('.mcp-editor [role="switch"]').evaluateAll(controls => controls.map(control => {
      const bounds = control.getBoundingClientRect();
      return { inset: control.closest('.layout-row').getBoundingClientRect().right - bounds.right, width: bounds.width, height: bounds.height };
    }));
    assert.ok(switches.length >= 2 && switches.every(control => Math.abs(control.inset) <= 1 && control.width >= 44 && control.height >= 44), 'MCP switches align right and keep 44px targets');
   }

  } catch(e) {issues.push(e.message);}
  page.off('pageerror',onError);issues.push(...errors);
  report.push({section,width,theme,...counts,issues});fs.writeFileSync(reportPath,JSON.stringify(report,null,2));console.log(`${issues.length?'FAIL':'PASS'} ${section} ${width} ${theme}: ${issues.length}`);
 }
 await context.close();
}
}finally{await browser.close();await server.close();}
fs.writeFileSync(reportPath,JSON.stringify(report,null,2));
const oldCounts = fs.existsSync(`${out}/after-word-counts.json`) ? JSON.parse(fs.readFileSync(`${out}/after-word-counts.json`,'utf8')) : [];
const refreshed = report.map(({issues,...row})=>row);
fs.writeFileSync(`${out}/after-word-counts.json`,JSON.stringify([...oldCounts.filter(old => !refreshed.some(row => row.section===old.section && row.width===old.width && row.theme===old.theme)),...refreshed],null,2));
assert.equal(report.filter(row=>row.issues.length).length,0,JSON.stringify(report.filter(row=>row.issues.length),null,2));
console.log(`${report.length} Settings views passed`);
