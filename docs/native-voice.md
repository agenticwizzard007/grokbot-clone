# Native voice bridge v1

The main Swarm WKWebView exposes `window.__swarmNativeVoice = { version: 1 }`
at document start on the configured server origin. The shared implementation
serves iOS, the direct Mac app and the sandboxed Mac App Store app.

Send messages to `window.webkit.messageHandlers.swarmVoice.postMessage(...)`.
Listen for `window.addEventListener('swarm-voice', event => ...)`. Event data is
in `event.detail`. Frames and other origins cannot use the bridge.

| Operation | Fields | Behavior |
| --- | --- | --- |
| `capabilities` | none | Reports Apple availability for Talk in `stt` and `sttReady`. Separately reports `dictation: 'parakeet'`, `'apple'` or `null`. No permission prompt. |
| `installModels` | `engine: 'parakeet'` | Explicitly installs and loads Parakeet for dictation in this app session. Reports `models` events with `state` and `progress`. |
| `listenStart` | `id`, `mode`, optional `locale` | Modes are `dictation` and `talk`. Replaces the previous listen request. Prompts for mic and speech access only here. |
| `listenStop` | `id` | Stops the mic immediately, drains recognition, sends one `final`. Unmatched IDs do nothing. |
| `listenCancel` | `id` | Cancels only that listen request, with no transcript final. Queued speech continues. |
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
the current locale has no Apple on-device engine for Talk. `sttReady` describes
only that Apple availability. `dictation` independently reports `parakeet` when
its models are loaded and the current locale is supported, otherwise the Apple
availability (`apple` or `null`). The web client decides its fallback.
Speech synthesis uses installed Apple voices, with premium preferred over
enhanced and default voices for the selected locale.

The iOS audio session uses play-and-record, voice-chat mode, the speaker and
Bluetooth routing. Voice processing is enabled before capture for echo
cancellation. Session settings are restored after capture and speech finish.
Navigation, web process termination, view teardown, iOS backgrounding, audio
interruption and audio-device removal cancel native audio. Pending permissions
cannot restart a canceled request.
Audio-session notifications are delivered on the main actor. A failed
provisional navigation or attachment download restores the bridge for a retained
page only when that page is still on the configured server origin. Canceled
audio stays stopped; a new listen request is required.

## Validation

`NativeVoiceTests` covers parsing, VAD, voice ranking, capability selection,
notification delivery and JSON event encoding.
`NativePolicyTests` and `IOSReadinessTests` check all three permission plists and
the existing App Store audio-input sandbox entitlement. The app stays in Swift
5 language mode, with compiler and OS availability guards around SpeechAnalyzer.

Device validation is still needed for permission denial, installed and missing
language models, speaker echo during simultaneous playback and capture,
Bluetooth route changes, stop during permission prompts, backgrounding,
navigation, dictation finalization and immediate TTS interruption. Test both an
OS 26 device and the iOS 17 / macOS 14 fallback, including the sandboxed Mac app.

## Optional Parakeet dictation

Apple Speech remains the default. Sending `{ op: 'installModels', engine: 'parakeet' }`
opts in for the current native app session. No model loads or downloads at app
launch or during a capabilities query. Later opt ins reuse the local files.
Talk mode and unsupported languages continue to use Apple Speech; TTS always
uses Apple's installed voices.

Installation emits `{ type: 'models', state, progress }`, where state is
`downloading`, `ready` or `failed` and progress is a monotonic estimate from 0
to 1. The final five percent covers loading and validating the models. Duplicate
install requests share the running installation. Navigation, teardown and iOS
backgrounding cancel an unfinished installation. An interrupted download can
be retried. Only a fully loaded model changes the advertised `dictation` engine
to `parakeet` for a supported locale. Talk capabilities stay tied to Apple.
Failed installation leaves Apple available.

Parakeet TDT v3 supports the 25 languages listed in its model card. Dictation
uses the existing microphone, VAD and JSON event path, with cumulative partials
and one final. Stop closes the microphone immediately and allows up to 30
seconds to drain decoding. A decoding failure or deadline produces an error,
not an incomplete final. Each dictation request is bounded to five minutes.
Parakeet needs microphone permission but does not request Apple speech access.

The roughly 600 MB model download and its supporting files live under the
app's Application Support directory at `Swarm/Voice/parakeet-tdt-0.6b-v3`.
The directory is excluded from backups. Models are never bundled. FluidAudio's
local loader is used after the complete download, so subsequent opt ins can work
offline. Model size, memory use and decoding speed depend on the device.

FluidAudio is pinned to 0.18.5 with `traits: []` in the shared XcodeGen package
declaration. The App Store spec inherits it. Xcode 26.4 or later is required to
honor project package traits, and the build fails on older Xcode versions.
The [current tools manifest](https://github.com/FluidInference/FluidAudio/blob/v0.18.5/Package@swift-6.2.swift)
then selects FluidAudio, FastClusterWrapper and MachTaskSelfWrapper. TTS and
diarization source are conditionally excluded; LuxTtsG2pResources and the NeMo
binary have no active dependency edge. All 170 TTS Swift files in this release
are wrapped in `#if TTS`. The old default graph is not safe to use.

Each built app contains `SwarmVoicePackages.json`, recording its actual resolved
pins, Xcode version, empty traits and generated project hash. After extracting
an unsigned archive, run `python3 scripts/apple-native-voice-inspect.py PATH_TO_APP`.
The inspector checks the pins, resource names, bundled models and native binary
markers. Review the resolved target graph and pinned source licenses alongside
that result; a filename or string scan alone cannot establish licensing.

Attribution and complete SDK notices are in `THIRD_PARTY_NOTICES.md` and the
bundled `NativeVoice-NOTICES.txt`. No TTS model engine is added.
