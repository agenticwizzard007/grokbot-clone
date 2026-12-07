# Free voice

Talk and Dictate prefer native speech in the Swarm shells. On the web, Dictate uses Web Speech recognition first. Talk uses configured realtime voice when available unless the person selects free browser voice in Voice settings. Without realtime voice, Talk uses browser speech. The native shells always own the microphone through the bridge.

Free Talk posts each finalized utterance to the same bot messages API as the composer, with a submission id and conversation generation. The bot uses its normal connected Claude or ChatGPT CLI subscription, tools, approvals, and limits. There is no extra model request or paid call summary. A call reads streamed chat text, speaks complete sentences, and leaves replies in the normal transcript. Interrupting speech flushes playback and suppresses the rest of that spoken reply. The normal chat job continues; the next utterance queues as a normal message.

Dictate previews partial text in the composer. Final text replaces the preview when capture finishes. Cancelling restores the draft. A browser without speech recognition can use recorded server STT only when the server reports that it is configured. Native shells never open getUserMedia for this fallback. Unsupported speech shows a short suggestion to try Chrome, Safari, or the Swarm app.

GET /api/voice/capabilities returns account-scoped, uncached `{ realtime, serverSpeech }` booleans without contacting a speech provider. POST /api/voice/session returns HTTP 200 with `{ available: false, realtime: false, serverSpeech }` when realtime is unavailable. Configured xAI and legacy direct realtime paths retain their existing behavior. No key is required for free voice. Voice notes and replies over messaging remain server features.

Browser speech availability depends on the browser, permissions, language, and device. Web Speech recognition may use the browser vendor's speech service; it is not guaranteed offline. Speech synthesis prefers a local voice matching the language, then names containing Premium, Enhanced, Natural, or Google. Headphones help recognition avoid picking up speaker audio during barge-in. Browser recognition stays active while speech plays so speech onset can interrupt immediately.

## Native bridge contract v1

Native injects at document start:

```js
window.__swarmNativeVoice = { version: 1 }
```

JavaScript sends messages using:

```js
window.webkit.messageHandlers.swarmVoice.postMessage({ op, id, ...fields })
```

| op | Fields | Meaning |
| --- | --- | --- |
| capabilities | none | Request capabilities |
| listenStart | id, mode: 'dictation' or 'talk', locale? | Start recognition |
| listenStop | id | Finish capture and deliver final text |
| listenCancel | id | Cancel capture |
| speak | id, text, voice?, rate? | Queue speech |
| speakStop | none | Flush speech, including for barge-in |

Native dispatches:

```js
window.dispatchEvent(new CustomEvent('swarm-voice', { detail }))
```

The detail union is:

```ts
{ type: 'capabilities', dictation?: 'parakeet' | 'apple' | null, stt: 'parakeet' | 'apple' | null, tts: 'kokoro' | 'apple' | null, sttReady: boolean, ttsReady: boolean }
{ type: 'listening', id }
{ type: 'partial', id, text }
{ type: 'final', id, text }
{ type: 'speechStart', id }
{ type: 'endOfTurn', id }
{ type: 'level', id, value } // 0..1
{ type: 'speakStart', id }
{ type: 'speakEnd', id }
{ type: 'speakIdle' }
{ type: 'error', id?, code: 'permission' | 'unavailable' | 'failed', message }
{ type: 'models', state, progress } // consumed by the engine, not a recognition event
```

Every listening session and spoken sentence gets a unique id. Cancelled ids are ignored. JavaScript holds at most eight outstanding native speak operations and replenishes the queue on speakEnd. Native queues speech and sends speakEnd for each id. Errors belonging to a speech id drop playback without ending Talk. Native speechStart, partial text, or level onset flushes active or queued speech. A reply that is still thinking is not interrupted. Native endOfTurn marks capture as finishing. JavaScript waits for final on that same id before sending the transcript and starting the next listen session, even when final text is empty; browser final results use a 700 ms gap to combine adjacent finalized phrases. Interim results never submit a chat message on their own.

STT and TTS are selected separately. Dictate uses the optional dictation capability, falling back to stt only when that field is absent. Talk uses stt and sttReady. Model progress events are consumed by NativeEngine; the web does not install models. If native reports stt null, browser recognition is used when available. If native reports tts null, browser synthesis is used. A capability timeout or a model that is not ready does not transfer microphone ownership to a recording fallback.

## Models and licenses

See [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md) for current model attribution and licenses, and [Native voice](../native-voice.md) for the Apple implementation, model choices and permissions. Browser recognition and synthesis are built-in browser APIs. No code is copied from FluidVoice (GPLv3).

## Checks

`npm run test:free-voice` covers engine selection, the bridge, browser speech, text processing, barge-in, normal chat submission, and optional server capabilities. Existing voice entry, voice status, server voice, speech routing, and coordinator tests cover the retained realtime path and recording fallback.

## Layout review

Reviewed both 390 px API keys screenshots in light and dark. The revised optional xAI guidance still wraps to two lines in the existing 80 px voice row. Text and controls fit with no overlap. The existing reviewed geometry records still match, so no expectations or comparison tolerances change.
