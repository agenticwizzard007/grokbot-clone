# Native voice bridge v1

The main Swarm WKWebView exposes `window.__swarmNativeVoice = { version: 1 }`
at document start on the configured server origin. The shared implementation
serves iOS, the direct Mac app and the sandboxed Mac App Store app.

Send messages to `window.webkit.messageHandlers.swarmVoice.postMessage(...)`.
Listen for `window.addEventListener('swarm-voice', event => ...)`. Event data is
in `event.detail`. Frames and other origins cannot use the bridge.

| Operation | Fields | Behavior |
| --- | --- | --- |
| `capabilities` | none | Reports `apple` or `null` for each engine and readiness booleans. No permission prompt. |
| `listenStart` | `id`, `mode`, optional `locale` | Modes are `dictation` and `talk`. Replaces the previous listen request. Prompts for mic and speech access only here. |
| `listenStop` | `id` | Stops the mic immediately, drains recognition, sends one `final`. Unmatched IDs do nothing. |
| `listenCancel` | `id` | Cancels that listen request and queued speech, with no transcript final. |
| `speak` | `id`, `text`, optional `voice`, optional `rate` | Queues speech. Voice is an installed Apple voice identifier or locale. Rate is a multiplier, default 1, range 0.1 to 3, clamped to Apple's speech rate limits. |
| `speakStop` | none | Immediately cancels current and queued speech, then reports `speakIdle`. |

IDs are nonempty strings, up to 128 characters. Each new listen should use a new
ID. Speech text is limited to 32,768 characters and the speech queue to 32 items.
Unknown operations and invalid fields return an error with code `failed`.

Recognition emits `listening`, cumulative `partial` text, `speechStart` and RMS
`level` events at up to 15 Hz. Talk mode emits `endOfTurn` after 700 ms of silence
following speech, closes the mic and drains to a `final`. Wait for `final` before
submitting the transcript. Dictation keeps listening until `listenStop` or an
engine termination. Finalization has a two second deadline, after which the last
available transcript is returned. An engine failure emits an error instead.
Start another request for the next turn. `speakStart` and `speakEnd` carry their
utterance ID; `speakIdle` means the queue is empty.

With an OS 26 SDK, SpeechAnalyzer and SpeechTranscriber are preferred on iOS 26
and macOS 26 when the requested language's system model is already installed.
Otherwise SFSpeechRecognizer is used only with `supportsOnDeviceRecognition`
and `requiresOnDeviceRecognition = true`. No recognition audio is sent to an
Apple server by this bridge, and it does not download models. An unavailable
on-device locale reports `unavailable`; capabilities report `stt: null` when
the current locale has no on-device engine. The web client decides its fallback.
Speech synthesis uses installed Apple voices, with premium preferred over
enhanced and default voices for the selected locale.

The iOS audio session uses play-and-record, voice-chat mode, the speaker and
Bluetooth routing. Voice processing is enabled before capture for echo
cancellation. Session settings are restored after capture and speech finish.
Navigation, web process termination, view teardown, iOS backgrounding, audio
interruption and audio-device removal cancel native audio. Pending permissions
cannot restart a canceled request.

## Validation

`NativeVoiceTests` covers parsing, VAD, voice ranking and JSON event encoding.
`NativePolicyTests` and `IOSReadinessTests` check all three permission plists and
the existing App Store audio-input sandbox entitlement. The app stays in Swift
5 language mode, with compiler and OS availability guards around SpeechAnalyzer.

Device validation is still needed for permission denial, installed and missing
language models, speaker echo during simultaneous playback and capture,
Bluetooth route changes, stop during permission prompts, backgrounding,
navigation, dictation finalization and immediate TTS interruption. Test both an
OS 26 device and the iOS 17 / macOS 14 fallback, including the sandboxed Mac app.

## Optional model engines

FluidAudio is not added by this change. The reviewed release, v0.18.5, supports
iOS 17 and macOS 14, but its default package includes `LuxTtsG2pResources`.
The upstream [resource license notice](https://github.com/FluidInference/FluidAudio/blob/v0.18.5/ThirdPartyLicenses/LuxTtsEnglishG2P-LICENSE.md)
identifies auxiliary tables parsed from eSpeak's GPL-3.0-or-later dictionary.
This is a bundled resource concern even when the selected TTS backend is Kokoro;
it is not evidence that Kokoro itself links an eSpeak library.

The [Swift 6.2 manifest](https://github.com/FluidInference/FluidAudio/blob/v0.18.5/Package@swift-6.2.swift)
can exclude TTS resources using package traits, but the older-tools manifest
includes them unconditionally. A separate Parakeet-only integration needs a
verified package configuration across supported Xcode versions, download and
cancel tests, and device memory and sandbox validation before it is safe to add.
There is no `installModels` operation or third-party model download in v1.
