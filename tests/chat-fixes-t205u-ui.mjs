// Chat fixes (t205u): the takeover card, the MCP approval card and the per-agent provider status, rendered with the
// real transcript components at 390 and 1280 px in light and dark. Local fixtures only; no live app actions.
// Screenshots: docs/design/chat-fixes/.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import http from 'node:http';
import { chromium } from 'playwright';

const out = new URL('../docs/design/chat-fixes/', import.meta.url).pathname;
await mkdir(out, { recursive: true });
const port = await new Promise(resolve => {
  const s = http.createServer().listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); });
});
const origin = `http://127.0.0.1:${port}`;
const vite = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(port)], { cwd: new URL('../web', import.meta.url), stdio: 'pipe' });
let logs = '', browser;
vite.stdout.on('data', data => logs += data); vite.stderr.on('data', data => logs += data);

// The same style sheets as the app (main.tsx and AuthenticatedShell.tsx), in the same order.
const CSS = ['tokens', 'base', 'customization', 'config', 'scrollbars', 'skeletons', 'mobile-readiness', 'inputs', 'shell', 'chat', 'cards', 'details', 'modals', 'viewer', 'voice', 'composer-models', 'status-states', 'mobile', 'paper-core']
  .map(name => `import '/src/styles/${name}.css';`).join('') + "import '/src/components/sidebar-labels.css';";
const harness = ({ computer }) => `
import React from '/node_modules/.vite/deps/react.js';
import ReactDOM from '/node_modules/.vite/deps/react-dom_client.js';
import {Transcript} from '/src/components/Transcript.tsx';
import {ComputerViewer} from '/src/components/ComputerViewer.tsx';
import {useStore} from '/src/store.ts';
${CSS}
// Record the viewer's VNC socket so the test can check the mode and the Bot it connects to.
window.sockets=[];
const Native=window.WebSocket;
window.WebSocket=function(url,...rest){window.sockets.push(String(url));return new Native('ws://127.0.0.1:9/none',...rest);};
const quinn={id:'bot_quinn',name:'Quinn',label:'Operations',model:'codex/gpt-6.1-sol',effort:'medium',avatarShape:'blob',avatarColor:'black',generation:1};
const other={id:'bot_other',name:'Robin',label:'Research',model:'claude/opus',effort:'medium',avatarShape:'blob',avatarColor:'black',generation:1};
useStore.setState({user:{id:'fixture-user'},bots:[other,quinn],botsLoaded:true,selectedBotId:'bot_other',computer:${JSON.stringify(computer)}});
const now=Date.now();
const row=(seq,kind,body)=>({botId:quinn.id,generation:1,seq,updatedSeq:seq,kind,createdAt:now-60000+seq*1000,body});
const rows=[
 row(1,'message',{type:'message',role:'user',text:'Just connect to the Conductor MCP here.'}),
 row(2,'card',{type:'card',card:'mcp',requestId:'a'.repeat(32),name:'Conductor',url:'https://mcp.conductor.example/mcp',transport:'http',assign:'agent',reason:'You asked me to connect the Conductor MCP.',status:'pending'}),
 row(3,'card',{type:'card',card:'mcp',requestId:'b'.repeat(32),name:'Conductor',url:'https://mcp.conductor.example/mcp',transport:'http',assign:'agent',status:'needs_auth',serverId:'mcp_fixture'}),
 row(4,'message',{type:'message',role:'assistant',text:'The reports site wants you to sign in. Take over my screen below.'}),
 row(5,'card',{type:'card',card:'takeover',botId:quinn.id,reason:'Sign in to the reports site on my screen.',status:'waiting'}),
 row(6,'card',{type:'card',card:'question',question:'Could you sign in on my screen? I will continue after.',options:['Done','Skip this site'],status:'pending',takeoverBotId:quinn.id}),
];
function Harness(){
 const viewerOpen=useStore(s=>s.viewerOpen);
 const live={botId:quinn.id,isRunning:true,startedAt:now-8000,activity:{kind:'thinking',detail:'Waiting for Codex (GPT-6.1-Sol)',since:now}};
 return React.createElement(React.Fragment,null,
  React.createElement('div',{className:'app paper-shell',style:{maxWidth:'960px',height:'100dvh',margin:'0 auto',display:'flex',flexDirection:'column'}},React.createElement(Transcript,{bot:quinn,rows,live,loaded:true})),
  viewerOpen?React.createElement(ComputerViewer):null);
}
ReactDOM.createRoot(document.getElementById('root')).render(React.createElement(Harness));
`;

try {
  for (let i = 0; i < 100; i++) {
    if (await fetch(origin).then(r => r.ok, () => false)) break;
    if (vite.exitCode !== null) throw new Error(logs);
    await new Promise(r => setTimeout(r, 100));
  }
  browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] });
  // A fake "agent screen": a sign-in page rendered to a PNG, served as the Bot's screenshot.
  const shotPage = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  await shotPage.setContent(`<body style="margin:0;font:16px system-ui;background:#eef1f5"><div style="height:44px;background:#dfe3ea;display:flex;align-items:center;padding:0 16px;color:#555">reports.example.com/login</div>
    <div style="width:380px;margin:90px auto;background:#fff;border-radius:12px;padding:32px;box-shadow:0 6px 24px rgba(0,0,0,.12)"><h2 style="margin:0 0 20px">Sign in to Reports</h2>
    <div style="border:1px solid #ccd;border-radius:8px;padding:12px;margin-bottom:12px;color:#889">Email</div><div style="border:1px solid #ccd;border-radius:8px;padding:12px;margin-bottom:20px;color:#889">Password</div>
    <div style="background:#2f6fed;color:#fff;border-radius:8px;padding:12px;text-align:center">Sign in</div></div></body>`);
  const screenPng = await shotPage.screenshot();
  await shotPage.close();

  for (const width of [390, 1280]) for (const theme of ['light', 'dark']) {
    const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 900 } });
    page.setDefaultTimeout(8000);
    const errors = [], shots = [], decisions = [], oauth = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/api/**', route => {
      const url = new URL(route.request().url());
      if (/\/api\/bots\/[^/]+\/screenshot$/.test(url.pathname)) { shots.push(url.pathname); return route.fulfill({ status: 200, contentType: 'image/png', body: screenPng }); }
      if (/\/api\/bots\/bot_quinn\/cards\/\d+\/mcp$/.test(url.pathname)) { decisions.push(route.request().postDataJSON()); return route.fulfill({ json: { ok: true } }); }
      if (url.pathname === '/api/mcp/servers/mcp_fixture/oauth') { oauth.push(url.pathname); return route.fulfill({ json: { redirectUrl: 'about:blank' } }); }
      return route.fulfill({ json: {} });
    });
    await page.route('**/src/main.tsx', route => route.fulfill({ contentType: 'application/javascript', body: harness({ computer: { status: 'running', orgoId: null, error: null, screens: [{ botId: 'bot_quinn', screenId: 'screen' }], provider: 'cloudvm' } }) }));
    await page.goto(origin);
    if (theme === 'dark') await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
    const card = page.locator('[data-card="takeover"]');
    await card.locator('img').waitFor();
    assert.match(await card.innerText(), /Quinn needs you on its screen/);
    assert.equal(await card.getByRole('button', { name: 'Take over', exact: true }).count(), 1);
    assert.ok(shots.every(p => p === '/api/bots/bot_quinn/screenshot'), 'thumbnails come from that Bot only');
    // The sign-in question carries the same widget.
    await page.locator('.question-card .takeover-panel img').waitFor();
    // The provider status names this agent's own plan and model.
    await page.getByText('Waiting for Codex (GPT-6.1-Sol)', { exact: true }).first().waitFor();
    assert.doesNotMatch(await page.locator('body').innerText(), /\?screen=|Waiting for Claude/);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}: no horizontal overflow`);
    const box = await card.getByRole('button', { name: 'Take over', exact: true }).boundingBox();
    assert.ok(box.height >= 44, `${width}: Take over is at least 44 px tall`);
    await card.scrollIntoViewIfNeeded();
    await card.screenshot({ path: `${out}takeover-${width}-${theme}.png` });
    const mcp = page.locator('[data-card="mcp"]').first();
    await mcp.scrollIntoViewIfNeeded();
    await mcp.screenshot({ path: `${out}mcp-approval-${width}-${theme}.png` });
    await page.locator('[data-card="mcp"]').nth(1).screenshot({ path: `${out}mcp-connect-${width}-${theme}.png` });
    const status = page.locator('.live-step-row, .activity-line').filter({ hasText: 'Waiting for Codex (GPT-6.1-Sol)' }).first();
    if (await status.count()) { await status.scrollIntoViewIfNeeded(); await page.screenshot({ path: `${out}provider-status-codex-${width}-${theme}.png` }); }

    // MCP card: Allow posts the decision for that card; Connect starts the existing MCP OAuth flow.
    await mcp.getByRole('button', { name: 'Allow', exact: true }).click();
    await page.waitForFunction(() => true);
    for (let i = 0; i < 50 && !decisions.length; i++) await page.waitForTimeout(50);
    assert.deepEqual(decisions[0], { requestId: 'a'.repeat(32), decision: 'allow' });
    await page.locator('[data-card="mcp"]').nth(1).getByRole('button', { name: 'Connect', exact: true }).click();
    for (let i = 0; i < 50 && !oauth.length; i++) await page.waitForTimeout(50);
    assert.deepEqual(oauth, ['/api/mcp/servers/mcp_fixture/oauth']);

    // Take over selects that Bot and opens the in-app viewer in control mode on that Bot's screen.
    await card.getByRole('button', { name: 'Take over', exact: true }).click();
    await page.locator('.viewer, [class*="viewer"]').first().waitFor();
    for (let i = 0; i < 60 && !(await page.evaluate(() => window.sockets.length)); i++) await page.waitForTimeout(50);
    const sockets = await page.evaluate(() => window.sockets);
    assert.ok(sockets.some(url => /\/api\/bots\/bot_quinn\/screen\?mode=control$/.test(url)), `viewer connected in control mode for the right Bot: ${sockets.join(', ')}`);
    assert.deepEqual(errors, []);
    await page.close();
    console.log(`PASS ${width}px ${theme}: takeover card thumbnail and Take over (viewer in control mode for bot_quinn), MCP Allow and Connect, provider status`);
  }

  // Asleep: a neutral placeholder and no screenshot request (peeking never wakes the computer anyway).
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const shots = [];
  await page.route('**/api/**', route => { if (route.request().url().includes('/screenshot')) shots.push(route.request().url()); return route.fulfill({ json: {} }); });
  await page.route('**/src/main.tsx', route => route.fulfill({ contentType: 'application/javascript', body: harness({ computer: { status: 'suspended', orgoId: null, error: null, screens: [], provider: 'cloudvm' } }) }));
  await page.goto(origin);
  const card = page.locator('[data-card="takeover"]');
  await card.getByText('Computer asleep').waitFor();
  await page.waitForTimeout(500);
  assert.deepEqual(shots, [], 'no screenshot request while the computer is asleep');
  await card.screenshot({ path: `${out}takeover-390-light-asleep.png` });
  await page.close();
  console.log('PASS asleep placeholder without screenshot requests');
} finally { await browser?.close(); vite.kill(); }
