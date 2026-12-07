// Real Composer, VoiceSettings, call controllers and store in Chrome with simulated speech devices.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import { chromium } from 'playwright';
const server = http.createServer().listen(0, '127.0.0.1'); await once(server, 'listening');
const port = server.address().port; await new Promise(resolve => server.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const vite = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], { cwd: new URL('../web', import.meta.url), stdio: 'pipe' });
let browser, lastPage, logs = ''; for (const stream of [vite.stdout, vite.stderr]) stream.on('data', data => { logs += data; });
const shots = new URL('../.context/free-voice/', import.meta.url); await fs.mkdir(shots, { recursive: true });
async function until(fn) { for (let i = 0; i < 150; i++) { if (await fn()) return; await new Promise(resolve => setTimeout(resolve, 50)); } throw Error('Free voice fixture timed out'); }
try {
  await until(() => fetch(origin).then(r => r.ok, () => false));
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  for (const width of [390, 1280]) for (const theme of ['light', 'dark']) for (const native of [false, true]) {
    const page = lastPage = await browser.newPage({ viewport: { width, height: width < 600 ? 844 : 900 }, colorScheme: theme });
    const realtime = !native && width === 1280 && theme === 'dark';
    const errors = [], requests = []; page.on('pageerror', e => errors.push(e.message));
    const bot = { id: 'voice-bot', name: 'Quinn', kind: 'agent', generation: 1, voice: 'ara', voiceLanguage: 'en', voiceSpeed: 1, avatarColor: 'blue', avatarShape: 'bird-flock', model: 'codex/gpt-6.1-sol', effort: 'high' };
    const model = { id: bot.model, name: 'GPT 6.1 Sol', short: 'GPT 6.1 Sol', author: 'openai', billing: 'plan', reasoning: true, vision: true };
    await page.addInitScript(native => {
      window.operations = []; window.spoken = []; window.micRequests = 0; window.cancelSpeech = 0;
      navigator.mediaDevices.getUserMedia = async () => { window.micRequests++; throw Error('Free voice must not open getUserMedia'); };
      class Recognition {
        constructor() { window.recognition = this; }
        start() { this.onstart?.(); } stop() { this.onend?.(); } abort() {}
      }
      window.SpeechRecognition = Recognition;
      window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
      Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: { getVoices: () => [],
        speak(u) { window.spoken.push(u.text); u.onstart?.(); setTimeout(() => u.onend?.(), 40); }, cancel() { window.cancelSpeech++; } } });
      const transcripts = new Map();
      const emit = detail => window.dispatchEvent(new CustomEvent('swarm-voice', { detail }));
      if (native) {
        window.__swarmNativeVoice = { version: 1 };
        window.nativeVoiceCapabilities = { type: 'capabilities', stt: 'apple', dictation: 'parakeet', tts: 'apple', sttReady: true, ttsReady: true };
        window.webkit = { messageHandlers: { swarmVoice: { postMessage(message) {
          window.operations.push(message);
          if (message.op === 'capabilities') emit(window.nativeVoiceCapabilities);
          if (message.op === 'listenStart') emit({ type: 'listening', id: message.id });
          if (message.op === 'listenStop') emit({ type: 'final', id: message.id, text: transcripts.get(message.id) ?? '' });
          if (message.op === 'speak') { window.spoken.push(message.text); emit({ type: 'speakStart', id: message.id }); setTimeout(() => { emit({ type: 'speakEnd', id: message.id }); emit({ type: 'speakIdle' }); }, 40); }
        } } } };
      }
      window.say = (text, final = false) => {
        if (native) {
          const listen = window.operations.findLast(o => o.op === 'listenStart');
          transcripts.set(listen.id, text);
          emit({ type: 'partial', id: listen.id, text });
          if (final && listen.mode === 'talk') {
            emit({ type: 'endOfTurn', id: listen.id });
            emit({ type: 'final', id: listen.id, text });
          }
        }
        else window.recognition.onresult?.({ resultIndex: 0, results: [{ isFinal: final, 0: { transcript: text } }] });
      };
    }, native);
    await page.route('**/api/**', route => {
      const path = new URL(route.request().url()).pathname;
      requests.push({ path, body: route.request().postDataJSON() });
      let json = {};
      if (path === '/api/voice/capabilities') json = { realtime, serverSpeech: false };
      else if (path === '/api/voice/options') json = { realtime, serverSpeech: false, voices: [{ id: 'ara', name: 'Ara' }], speeds: [1], languages: [{ code: 'en', name: 'English' }] };
      else if (path === '/api/models') json = { provider: 'codex-cli', billing: 'plan', plan: 'pro', defaultModel: model.id, models: [model], favourites: [model.id] };
      else if (path.endsWith('/messages')) json = { submissionId: requests.at(-1).body.submissionId, jobIds: ['job-voice'], row: { botId: bot.id, generation: 1, seq: 1, updatedSeq: 1, kind: 'message', body: { type: 'message', role: 'user', text: requests.at(-1).body.text }, createdAt: Date.now() } };
      else if (path.endsWith('/rows')) json = { generation: 1, rows: [] };
      return route.fulfill({ json });
    });
    await page.route('**/src/main.tsx', route => route.fulfill({ contentType: 'application/javascript', body: `
import React from '/node_modules/.vite/deps/react.js';
import ReactDOM from '/node_modules/.vite/deps/react-dom_client.js';
import {Composer} from '/src/components/Composer.tsx';
import {VoiceCallBar} from '/src/components/VoiceCallBar.tsx';
import {VoiceSettings} from '/src/components/VoiceSettings.tsx';
import {useStore} from '/src/store.ts';
import '/src/styles/tokens.css';import '/src/styles/base.css';import '/src/styles/chat.css';import '/src/styles/composer-models.css';import '/src/styles/voice.css';import '/src/styles/mobile.css';import '/src/styles/paper-core.css';
document.documentElement.dataset.theme=${JSON.stringify(theme)};
useStore.setState({user:{id:'test-account',name:'Test'},bots:[${JSON.stringify(bot)}],selectedBotId:${JSON.stringify(bot.id)},mobile:innerWidth<760,mobilePane:'chat',detailsOpen:false});
window.reply = text => {const state=useStore.getState();state.handleEvent({type:'live',state:{botId:'voice-bot',runId:'job-voice',isRunning:true,revision:1}});state.handleEvent({type:'draft',botId:'voice-bot',runId:'job-voice',text});};
function Harness(){return React.createElement('div',{className:'app'},React.createElement('div',{style:{padding:16,maxWidth:500,margin:'auto'}},React.createElement(VoiceSettings,{bot:${JSON.stringify(bot)},compact:true})),React.createElement('div',{style:{position:'fixed',bottom:24,left:16,right:16,maxWidth:752,margin:'auto'}},React.createElement(VoiceCallBar),React.createElement(Composer,{bot:${JSON.stringify(bot)},running:false})));}
ReactDOM.createRoot(document.getElementById('root')).render(React.createElement(React.StrictMode,null,React.createElement(Harness)));
` }));
    await page.goto(origin);
    const input = page.getByRole('textbox', { name: 'Message Quinn', exact: true }); await input.waitFor();
    if (realtime) {
      await page.getByText('Voice engine: xAI realtime', { exact: true }).waitFor();
      await page.getByRole('checkbox', { name: 'Use free browser voice' }).check();
    }
    await page.getByText(`Voice engine: ${native ? 'On-device' : 'Browser'}`, { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Preview', exact: true }).click();
    await until(() => page.evaluate(() => window.spoken.length === 1));
    await page.getByRole('button', { name: 'Preview', exact: true }).waitFor();
    // Parakeet Dictate remains native even when Apple Talk recognition is unavailable.
    if (native) await page.evaluate(() => { window.nativeVoiceCapabilities.stt = null; window.nativeVoiceCapabilities.sttReady = false; });
    await input.fill('Before old after'); await input.evaluate(el => el.setSelectionRange(7, 10));
    const dictate = async () => {
      await page.getByRole('button', { name: 'More actions', exact: true }).click();
      await page.getByRole('menuitem', { name: /Dictate a message/ }).click();
      await page.getByRole('button', { name: 'Use transcript · stop dictation', exact: true }).waitFor();
    };
    await dictate(); await page.evaluate(() => window.say('new words'));
    await until(async () => (await input.inputValue()).includes('new words'));
    await page.evaluate(() => window.say('final words', true));
    await page.getByRole('button', { name: 'Use transcript · stop dictation', exact: true }).click();
    await until(async () => await input.inputValue() === 'Before final words after');
    await dictate(); await page.evaluate(() => window.say('cancel this'));
    await page.getByRole('button', { name: 'Cancel dictation', exact: true }).click();
    assert.equal(await input.inputValue(), 'Before final words after');
    if (native) await page.evaluate(() => { window.nativeVoiceCapabilities.stt = 'apple'; window.nativeVoiceCapabilities.sttReady = true; });
    await page.getByRole('button', { name: 'Start voice chat', exact: true }).click();
    await page.locator('.vcall.is-live').waitFor();
    await page.evaluate(() => window.say('Hello Quinn', true));
    await until(() => requests.some(r => r.path.endsWith('/messages')));
    await page.evaluate(() => window.reply('Hello. **How** can I help? '));
    await until(() => page.evaluate(() => window.spoken.includes('Hello.')));
    assert.equal(await input.inputValue(), 'Before final words after');
    assert.equal(await page.evaluate(() => window.micRequests), 0);
    assert.equal(requests.filter(r => /\/voice\/(session|preview|stt|end)$/.test(r.path)).length, 0);
    await page.screenshot({ path: new URL(`${native ? 'native' : 'browser'}-${width}-${theme}.png`, shots).pathname });
    await page.getByRole('button', { name: 'Mute', exact: true }).click();
    await page.getByRole('button', { name: 'Unmute', exact: true }).click();
    await page.getByRole('button', { name: 'End call', exact: true }).click();
    if (!native && width === 390 && theme === 'light') {
      await page.evaluate(() => { window.SpeechRecognition = window.webkitSpeechRecognition = undefined; });
      await page.getByRole('button', { name: 'More actions', exact: true }).click();
      await page.getByRole('menuitem', { name: /Dictate a message/ }).click();
      await page.getByText('Try dictation in Chrome, Safari, or the Swarm app.', { exact: false }).waitFor();
      assert.equal(await page.locator('.composer__error').count(), 0);
      assert.equal(await page.evaluate(() => window.micRequests), 0);
    }
    assert.deepEqual(errors, []);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.close();
    console.log(`PASS ${native ? 'native' : 'browser'} ${width} ${theme}: partial/final/cancel, free preview, normal chat, speech, mute/end, no paid endpoints or MediaStream`);
  }
} catch (error) {
  if (lastPage && !lastPage.isClosed()) await lastPage.screenshot({ path: new URL('FAIL.png', shots).pathname }).catch(() => {});
  throw error;
} finally { await browser?.close(); vite.kill('SIGTERM'); }
