import assert from 'node:assert/strict';
import { test, after, type TestContext } from 'node:test';
import { build } from 'esbuild';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// The real call controller, engines, chat HTTP client, and streaming text splitter.
// Only the app store, session validation and browser speech devices are simulated.
const bundle = await build({ entryPoints: ['web/src/voice/call.ts'], bundle: true, platform: 'node', format: 'esm', write: false,
  plugins: [{ name: 'boundaries', setup(b) {
    b.onResolve({ filter: /^\.\.\/store$/ }, () => ({ path: 'store', namespace: 'fixture' }));
    b.onResolve({ filter: /^\.\/session$/ }, () => ({ path: 'session', namespace: 'fixture' }));
    b.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: args.path === 'store'
      ? 'export const useStore = { getState: () => globalThis.h.state, subscribe: listener => { globalThis.h.listeners.add(listener); return () => globalThis.h.listeners.delete(listener); } };'
      : 'export const requireActiveSession = () => {}; export const revalidateSession = async () => {};'
    }));
  } }],
});
const tmp = mkdtempSync(path.join(os.tmpdir(), 'free-call-'));
const file = path.join(tmp, 'call.mjs'); writeFileSync(file, bundle.outputFiles[0].text);
after(() => rmSync(tmp, { recursive: true, force: true }));
const voice: typeof import('../web/src/voice/call.js') = await import(pathToFileURL(file).href);
const settle = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
function fixture(t: TestContext, native = false, preferFree = false) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const operations: any[] = [], requests: any[] = [], spoken: any[] = [], listeners = new Set<() => void>();
  let cancels = 0, mic = 0, recognition: any, seq = 0;
  const state: any = { user: { id: 'test' }, bots: [{ id: 'bot', generation: 1, voiceLanguage: 'en', voiceSpeed: 1 }],
    live: {}, drafts: {}, transcripts: { bot: { generation: 1, bySeq: {} } },
    upsertRows(_id: string, _generation: number, rows: any[]) { for (const row of rows) state.transcripts.bot.bySeq[row.seq] = row; emit(); },
    async loadRows() {},
  };
  function emit() { for (const listener of listeners) listener(); }
  const window = new EventTarget() as any;
  const nativeEvent = (event: any) => window.dispatchEvent(new CustomEvent('swarm-voice', { detail: event }));
  class Recognition {
    constructor() { recognition = this; }
    start() { (this as any).onstart?.(); } stop() { (this as any).onend?.(); } abort() {}
  }
  window.SpeechRecognition = Recognition;
  window.speechSynthesis = { getVoices: () => [], speak: (u: any) => { spoken.push(u); u.onstart?.(); }, cancel: () => cancels++ };
  if (native) {
    window.__swarmNativeVoice = { version: 1 };
    window.webkit = { messageHandlers: { swarmVoice: { postMessage(message: any) {
      operations.push(message);
      if (message.op === 'capabilities') nativeEvent({ type: 'capabilities', stt: 'apple', tts: 'apple', sttReady: true, ttsReady: true });
    } } } };
  }
  t.after(() => voice.endCall());
  for (const [key, value] of Object.entries({ window, h: { state, listeners }, localStorage: { getItem: () => preferFree ? 'free' : null },
    navigator: { language: 'en-US', mediaDevices: { getUserMedia() { mic++; throw new Error('Must not request a MediaStream'); } } },
    SpeechSynthesisUtterance: class { constructor(readonly text: string) {} },
  })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => { if (old) Object.defineProperty(globalThis, key, old); else Reflect.deleteProperty(globalThis, key); });
  }
  t.mock.method(globalThis, 'fetch', async (url: any, init: any) => {
    if (url === '/api/voice/capabilities') return Response.json({ realtime: preferFree, serverSpeech: false });
    requests.push({ url, body: JSON.parse(init.body ?? '{}') });
    assert.equal(url, '/api/bots/bot/messages', 'free Talk only uses the ordinary composer endpoint');
    const row = { botId: 'bot', generation: 1, seq: ++seq, body: { type: 'message', role: 'user', text: requests.at(-1).body.text } };
    return Response.json({ row, jobIds: [`job-${seq}`], submissionId: requests.at(-1).body.submissionId });
  });
  const event = (type: string, text = '') => {
    if (native) nativeEvent({ type, id: operations.findLast(o => o.op === 'listenStart')?.id, text });
    else if (type === 'speechStart') recognition.onspeechstart?.();
    else if (type === 'endOfTurn') recognition.onend?.();
    else recognition.onresult?.({ resultIndex: 0, results: [{ isFinal: type === 'final', 0: { transcript: text } }] });
  };
  const final = async (text: string) => { if (native) { event('partial', text); event('endOfTurn'); } event('final', text); t.mock.timers.tick(701); await settle(); };
  const draft = (text: string, job = `job-${seq}`) => { state.drafts.bot = { text, runId: job }; state.live.bot = { isRunning: true, runId: job }; emit(); };
  return { state, requests, operations, spoken, event, final, draft, emit, nativeEvent, mic: () => mic, cancels: () => cancels };
}

for (const native of [false, true]) test(`${native ? 'native' : 'browser'} free Talk sends normal messages, streams speech, and barges in without paid calls`, async t => {
  const f = fixture(t, native); voice.startCall('bot'); await settle();
  assert.equal(voice.useVoice.getState().status, 'live'); assert.equal(f.mic(), 0);
  f.event('partial', 'Hello'); assert.equal(f.requests.length, 0);
  assert.equal(voice.useVoice.getState().captions.at(-1)?.text, 'Hello');
  await f.final('Hello bot');
  assert.equal(voice.useVoice.getState().thinking, true);
  assert.equal(f.requests.length, 1); assert.equal(f.requests[0].body.text, 'Hello bot');
  assert.equal(f.requests[0].body.expectedGeneration, 1); assert.equal(f.requests[0].body.mode, 'queue');
  assert.ok(f.requests[0].body.submissionId);
  f.draft('Hello. A longer reply');
  const speech = () => native ? f.operations.filter(o => o.op === 'speak').map(o => o.text) : f.spoken.map(o => o.text);
  assert.deepEqual(speech(), ['Hello.']);
  f.event('speechStart');
  if (native) assert.equal(f.operations.at(-1).op, 'speakStop'); else assert.ok(f.cancels() > 0);
  assert.equal(voice.useVoice.getState().speaking, false);
  f.draft('Hello. A longer reply. More text'); assert.deepEqual(speech(), ['Hello.'], 'interrupted replies do not resume speaking');
  await f.final('Change the subject'); assert.equal(f.requests.length, 2);
  f.draft('Old reply. ', 'job-1'); assert.deepEqual(speech(), ['Hello.'], 'an old job cannot speak into the new turn');
  f.draft('New reply. '); assert.deepEqual(speech(), ['Hello.', 'New reply.']);
  const row = { botId: 'bot', generation: 1, seq: 10, body: { type: 'message', role: 'assistant', text: 'New reply. Last bit', jobId: 'job-2' } };
  f.state.upsertRows('bot', 1, [row]);
  assert.deepEqual(speech(), ['Hello.', 'New reply.', 'Last bit'], 'final rows do not replay streamed sentences');
  assert.equal(voice.useVoice.getState().captions.filter(c => c.role === 'assistant' && c.text.startsWith('New reply')).length, 1);
  voice.toggleMute(); assert.equal(voice.useVoice.getState().muted, true);
  f.event('final', 'Muted words'); t.mock.timers.tick(701); await settle(); assert.equal(f.requests.length, 2);
  voice.toggleMute(); assert.equal(voice.useVoice.getState().muted, false);
  voice.endCall(); f.emit(); assert.equal(voice.useVoice.getState().status, 'idle'); assert.equal(f.mic(), 0);
  assert.equal(f.requests.length, 2);
});
test('ending, changing account, or clearing a conversation stops free capture and late replies', async t => {
  const f = fixture(t, true); voice.startCall('bot'); await settle(); assert.equal(voice.useVoice.getState().status, 'live'); await f.final('Question');
  f.state.bots[0].generation = 2; f.emit();
  assert.equal(voice.useVoice.getState().status, 'idle');
  f.draft('Late reply. '); assert.equal(f.operations.filter(o => o.op === 'speak').length, 0);
  voice.startCall('bot'); await settle(); f.state.user.id = 'other'; f.emit();
  assert.equal(voice.useVoice.getState().status, 'idle');
});
test('an unsupported browser gives a friendly notice and never tries paid speech or recording', async t => {
  const f = fixture(t); (globalThis as any).window.SpeechRecognition = undefined;
  voice.startCall('bot'); await settle();
  assert.equal(voice.useVoice.getState().status, 'unavailable');
  assert.match(voice.useVoice.getState().error!, /Chrome, Safari, or the Swarm app/);
  assert.equal(f.requests.length, 0); assert.equal(f.mic(), 0);
});

test('plan holds and terminal notices stop thinking and remain visible in captions', async t => {
  const f = fixture(t); voice.startCall('bot'); await settle(); await f.final('Please help');
  f.state.upsertRows('bot', 1, [{ botId: 'bot', generation: 1, seq: 2, body: { type: 'notice', terminal: true, tone: 'warn', text: 'Your plan is paused until it resets.', jobId: 'job-1' } }]);
  assert.equal(voice.useVoice.getState().thinking, false);
  assert.equal(voice.useVoice.getState().captions.at(-1)?.text, 'Your plan is paused until it resets.');
  assert.deepEqual(f.spoken.map(u => u.text), ['Your plan is paused until it resets.']);
});

test('an explicit free preference bypasses configured realtime', async t => {
  const f = fixture(t, false, true); voice.startCall('bot'); await settle();
  assert.equal(voice.useVoice.getState().status, 'live');
  assert.equal(voice.useVoice.getState().engine, 'Browser');
  await f.final('Use my plan'); assert.equal(f.requests.length, 1); assert.equal(f.mic(), 0);
});
test('native marker with a missing bridge cannot open a browser recording fallback', async t => {
  const f = fixture(t, true); delete (globalThis as any).window.webkit;
  voice.startCall('bot'); await settle(); t.mock.timers.tick(1501); await settle();
  assert.equal(voice.useVoice.getState().status, 'unavailable'); assert.equal(f.mic(), 0); assert.equal(f.requests.length, 0);
});

test('native Talk waits for Swift final after endOfTurn, sends it once, and restarts even after an empty final', async t => {
  const f = fixture(t, true); voice.startCall('bot'); await settle();
  const session = f.operations.findLast(o => o.op === 'listenStart');
  f.event('partial', 'Please read my calendar'); f.event('endOfTurn');
  t.mock.timers.tick(900); await settle();
  assert.equal(f.requests.length, 0);
  assert.equal(f.operations.filter(o => o.op === 'listenStart').length, 1, 'endOfTurn must not replace the listening id');
  assert.ok(!f.operations.some(o => o.op === 'listenCancel' && o.id === session.id));
  f.nativeEvent({ type: 'final', id: session.id, text: 'Please read my calendar.' }); await settle();
  assert.equal(f.requests.length, 1); assert.equal(f.requests[0].body.text, 'Please read my calendar.');
  assert.equal(f.operations.filter(o => o.op === 'listenStart').length, 2);
  f.nativeEvent({ type: 'final', id: session.id, text: 'Late duplicate' }); await settle();
  assert.equal(f.requests.length, 1);
  await f.final('');
  assert.equal(f.requests.length, 1); assert.equal(f.operations.filter(o => o.op === 'listenStart').length, 3);
  assert.equal(voice.useVoice.getState().status, 'live');
});

test('mic onset while thinking does not interrupt a reply that has no queued speech', async t => {
  const f = fixture(t, true); voice.startCall('bot'); await settle(); await f.final('Help me');
  const id = f.operations.findLast(o => o.op === 'listenStart').id;
  f.nativeEvent({ type: 'level', id, value: 0.2 });
  f.event('speechStart'); f.event('partial', '');
  f.draft('I can help. ');
  assert.deepEqual(f.operations.filter(o => o.op === 'speak').map(o => o.text), ['I can help.']);
  assert.equal(voice.useVoice.getState().status, 'live');
});

test('a 40 sentence native reply keeps at most eight outstanding speech operations and drains in order', async t => {
  const f = fixture(t, true); voice.startCall('bot'); await settle(); await f.final('Tell me more');
  const lines = Array.from({ length: 40 }, (_, i) => `Sentence number ${i + 1}.`);
  f.draft(lines.join('\n') + '\n');
  const speech = () => f.operations.filter(o => o.op === 'speak');
  assert.equal(speech().length, 8);
  for (let i = 0; i < 40; i++) {
    assert.ok(speech().length - i <= 8);
    const current = speech()[i]; assert.equal(current.text, lines[i]);
    f.nativeEvent({ type: 'speakStart', id: current.id });
    f.nativeEvent({ type: 'speakEnd', id: current.id });
    assert.equal(voice.useVoice.getState().status, 'live');
  }
  assert.deepEqual(speech().map(o => o.text), lines);
  assert.equal(voice.useVoice.getState().speaking, false);
});

for (const message of ['The voice queue is full.', 'No installed voice is available.']) test(`native TTS failure is nonfatal: ${message}`, async t => {
  const f = fixture(t, true); voice.startCall('bot'); await settle(); await f.final('A long reply');
  f.draft(Array.from({ length: 40 }, (_, i) => `Line ${i + 1}.`).join('\n') + '\n');
  const ops = f.operations.filter(o => o.op === 'speak');
  f.nativeEvent({ type: 'error', id: ops[0].id, code: 'unavailable', message });
  assert.equal(voice.useVoice.getState().status, 'live'); assert.equal(voice.useVoice.getState().error, null);
  assert.equal(f.operations.at(-1).op, 'speakStop');
  f.nativeEvent({ type: 'speakEnd', id: ops[1].id });
  f.draft('Updated reply. ');
  assert.equal(f.operations.filter(o => o.op === 'speak').length, 8, 'failed playback drops the queued remainder');
  await f.final('Continue in chat'); assert.equal(f.requests.length, 2);
  assert.equal(voice.useVoice.getState().status, 'live');
});

test('browser playback failure does not stop a working conversation', async t => {
  const f = fixture(t); voice.startCall('bot'); await settle(); await f.final('Hello'); f.draft('Hi there. ');
  f.spoken[0].onerror({ error: 'synthesis-unavailable' });
  assert.equal(voice.useVoice.getState().status, 'live');
  await f.final('Another question'); assert.equal(f.requests.length, 2);
});
