import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { readFileSync } from 'node:fs';
import { BargeInState, SentenceSplitter, spokenText } from '../web/src/voice/sentences.js';
import { BrowserEngine, NativeEngine, chooseBrowserVoice, engineSelection, freeEngines } from '../web/src/voice/engine.js';

function global(t: TestContext, key: string, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { value, configurable: true });
  t.after(() => { if (previous) Object.defineProperty(globalThis, key, previous); else Reflect.deleteProperty(globalThis, key); });
}
const native = { type: 'capabilities', stt: 'apple', tts: 'apple', sttReady: true, ttsReady: true } as const;
test('engine priority is native, browser, configured server STT only', () => {
  assert.deepEqual(engineSelection(native, { stt: true, tts: true }, true, true), { stt: 'native', tts: 'native' });
  assert.deepEqual(engineSelection({ ...native, stt: null }, { stt: true, tts: true }, true), { stt: 'browser', tts: 'native' });
  assert.deepEqual(engineSelection({ ...native, tts: null }, { stt: true, tts: true }, true), { stt: 'native', tts: 'browser' });
  assert.deepEqual(engineSelection(null, { stt: true, tts: true }, false, true), { stt: 'browser', tts: 'browser' });
  assert.deepEqual(engineSelection(null, { stt: false, tts: false }, false, true), { stt: 'server', tts: null });
  assert.deepEqual(engineSelection(null, { stt: false, tts: false }, false), { stt: null, tts: null });
  assert.equal(engineSelection(null, { stt: false, tts: true }, true, true).stt, null, 'native never opens a recording fallback');
  assert.equal(engineSelection({ ...native, sttReady: false }, { stt: true, tts: true }, true).stt, null, 'wait for the native model instead of opening another mic');
});
test('markdown, links, code fences and HTML become short spoken copy', () => {
  assert.equal(spokenText('# Hello **Sam**\n- Read [the guide](https://example.test/a).\n```js\nsecret();\n```\nVisit https://example.test/a and `continue`.'), 'Hello Sam Read the guide. Code example. Visit link and continue.');
  assert.equal(spokenText('~~~python\nlong code without closing fence'), 'Code example.');
  assert.equal(spokenText('<b>Hello</b> ![chart](image.png)'), 'Hello chart');
});
test('stream splitter emits completed sentences once and flushes the final remainder', () => {
  const splitter = new SentenceSplitter();
  assert.deepEqual(splitter.push('Hello'), []);
  assert.deepEqual(splitter.push('Hello. '), ['Hello.']);
  assert.deepEqual(splitter.push('Hello. Next'), []);
  assert.deepEqual(splitter.push('Hello. Next sentence! More'), ['Next sentence!']);
  assert.deepEqual(splitter.push('Hello. Next sentence! More', true), ['More']);
  assert.deepEqual(splitter.push('Hello. Next sentence! More', true), []);
});
test('splitter keeps unfinished fences and URLs out of streamed audio', () => {
  const splitter = new SentenceSplitter();
  assert.deepEqual(splitter.push('Here. ```js\nexample.'), ['Here.']);
  assert.deepEqual(splitter.push('Here. ```js\nexample.\n```\nA link https://example.test/a. Next'), ['Code example.', 'A link link']);
  assert.deepEqual(splitter.push('Here. ```js\nexample.\n```\nA link https://example.test/a. Next', true), ['Next']);
});
test('barge-in suppresses both current audio and later sentences until a new reply', () => {
  const state = new BargeInState();
  state.beginReply(); state.startSpeech();
  assert.equal(state.interrupt(), true); assert.equal(state.speaking, false); assert.equal(state.canSpeak, false);
  state.startSpeech(); assert.equal(state.speaking, false);
  state.idle(); assert.equal(state.canSpeak, false);
  state.beginReply(); assert.equal(state.canSpeak, true);
  assert.equal(state.interrupt(), false); assert.equal(state.canSpeak, false, 'queued speech is also suppressed');
});
test('browser voice selection prefers language, local voices and quality, and reuses the choice', () => {
  const voices = [
    { lang: 'en-US', name: 'Google English', localService: false },
    { lang: 'en-US', name: 'Basic', localService: true },
    { lang: 'en-US', name: 'Natural', localService: true },
    { lang: 'fr-FR', name: 'Premium', localService: true },
  ] as SpeechSynthesisVoice[];
  assert.equal(chooseBrowserVoice(voices, 'en-US'), voices[2]);
  assert.equal(chooseBrowserVoice(voices, 'en-US'), voices[2]);
  assert.equal(chooseBrowserVoice(voices, 'fr'), voices[3]);
});

test('native contract sends exact operations, routes ids, and ignores cancelled callbacks', async t => {
  const window = new EventTarget() as any, operations: any[] = [], events: any[] = [];
  const dispatch = (detail: object) => window.dispatchEvent(new CustomEvent('swarm-voice', { detail }));
  window.__swarmNativeVoice = { version: 1 };
  window.webkit = { messageHandlers: { swarmVoice: { postMessage(message: any) {
    operations.push(message);
    if (message.op === 'capabilities') dispatch(native);
  } } } };
  global(t, 'window', window);
  const engine = new NativeEngine(event => events.push(event));
  assert.deepEqual(await engine.capabilities(), native);
  engine.listenStart({ mode: 'talk', locale: 'fr-FR' });
  const listen = operations.at(-1);
  assert.deepEqual(listen, { op: 'listenStart', id: listen.id, mode: 'talk', locale: 'fr-FR' });
  dispatch({ type: 'partial', id: 'wrong', text: 'ignore' });
  dispatch({ type: 'partial', id: listen.id, text: 'bonjour' });
  engine.listenStop(); assert.deepEqual(operations.at(-1), { op: 'listenStop', id: listen.id });
  engine.listenCancel(); assert.deepEqual(operations.at(-1), { op: 'listenCancel', id: listen.id });
  dispatch({ type: 'final', id: listen.id, text: 'late' });
  assert.equal(events.length, 1);
  dispatch({ type: 'models', state: 'downloading', progress: 0.5 });
  assert.equal(events.length, 1, 'model progress stays inside NativeEngine');
  engine.speak('Bonjour', { voice: 'apple', rate: 1.2 });
  const speak = operations.at(-1);
  assert.deepEqual(speak, { op: 'speak', id: speak.id, text: 'Bonjour', voice: 'apple', rate: 1.2 });
  engine.speak('Encore', { locale: 'fr-FR' }); assert.equal(operations.at(-1).voice, 'fr-FR');
  engine.speak('Automatic', { locale: 'auto' }); assert.equal(operations.at(-1).voice, undefined);
  engine.speak('Explicit', { locale: 'fr-FR', voice: 'en-US' }); assert.equal(operations.at(-1).voice, 'en-US');
  engine.speakStop(); assert.deepEqual(operations.at(-1), { op: 'speakStop' });
  dispatch({ type: 'speakStart', id: speak.id }); assert.equal(events.length, 1);
  engine.dispose(); dispatch({ type: 'error', code: 'failed', message: 'late' }); assert.equal(events.length, 1);
  const engines = await freeEngines(() => {});
  assert.equal(engines.stt?.label, 'On-device'); assert.equal(engines.tts?.label, 'On-device'); engines.dispose();
});

test('browser recognition requests interim and continuous results, cancels and suppresses stale speech', t => {
  const events: any[] = [], spoken: any[] = []; let recognition: any, cancelled = 0;
  class Recognition {
    constructor() { recognition = this; }
    start() {} stop() {} abort() {}
  }
  global(t, 'window', { SpeechRecognition: Recognition, speechSynthesis: { getVoices: () => [], speak: (u: any) => spoken.push(u), cancel: () => cancelled++ } });
  global(t, 'SpeechSynthesisUtterance', class { constructor(readonly text: string) {} });
  const engine = new BrowserEngine(event => events.push(event));
  engine.listenStart({ mode: 'talk', locale: 'fr' });
  assert.equal(recognition.continuous, true); assert.equal(recognition.interimResults, true); assert.equal(recognition.lang, 'fr');
  recognition.onresult({ resultIndex: 0, results: [{ isFinal: false, 0: { transcript: 'hello' } }] });
  recognition.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'hello there' } }] });
  assert.deepEqual(events.map(e => e.text), ['hello', 'hello there']);
  engine.speak('Hello', { locale: 'en' }); const utterance = spoken[0]; utterance.onstart();
  engine.speakStop(); utterance.onend(); assert.equal(cancelled, 1);
  assert.equal(events.at(-1).type, 'speakStart', 'late speech completion cannot change the current state');
  engine.listenCancel(); assert.equal(recognition.onresult, null); engine.dispose();
});
test('optional key copy does not present a missing voice credential as an error', () => {
  const source = readFileSync('web/src/components/config/AppSettings.tsx', 'utf8');
  assert.ok(source.includes('Optional. Free built-in device or browser speech is used when this is empty.'));
  assert.ok(source.includes("name === 'voice' ? 'Optional'"));
  const privateKeys = readFileSync('web/src/components/config/PrivateKeysSettings.tsx', 'utf8');
  assert.ok(privateKeys.includes('Optional. Free built-in device or browser speech is used when this is empty.'));
  assert.ok(privateKeys.includes("provider === 'voice' ? 'Optional'"));
});

test('a corrected final cannot speak a fragment from an already consumed sentence', () => {
  const splitter = new SentenceSplitter();
  assert.deepEqual(splitter.push('It is Monday. More'), ['It is Monday.']);
  assert.deepEqual(splitter.push('Actually it is Tuesday.', true), []);
});

test('native dictation capability is independent of Talk and is backwards compatible', () => {
  const browser = { stt: true, tts: true };
  const caps = { ...native, stt: null, sttReady: false, dictation: 'parakeet' as const };
  assert.equal(engineSelection(caps, browser, true, false, 'dictation').stt, 'native');
  assert.equal(engineSelection(caps, browser, true, false, 'talk').stt, 'browser');
  assert.equal(engineSelection({ ...native, dictation: null }, browser, true, false, 'dictation').stt, 'browser');
  assert.equal(engineSelection(native, browser, true, false, 'dictation').stt, 'native');
  assert.equal(engineSelection({ ...native, dictation: 'apple', sttReady: false }, browser, true, false, 'dictation').stt, null);
});
