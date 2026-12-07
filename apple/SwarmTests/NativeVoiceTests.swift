import XCTest

final class NativeVoiceTests: XCTestCase {
    @MainActor
    func testAudioNotificationsPostedFromBackgroundReachMainActor() async {
        let center = NotificationCenter()
        let name = Notification.Name("native-voice-test-interruption")
        let received = expectation(description: "Notification on main actor")
        let observer = NativeVoiceNotifications(center: center, names: [name]) { notification in
            XCTAssertTrue(Thread.isMainThread)
            XCTAssertEqual(notification.name, name)
            received.fulfill()
        }
        DispatchQueue.global().async { center.post(name: name, object: nil) }
        await fulfillment(of: [received], timeout: 2)
        observer.invalidate()
    }

    @MainActor
    func testInvalidatedAudioNotificationsDoNotCallRetiredBridge() async {
        let center = NotificationCenter()
        let name = Notification.Name("native-voice-test-reset")
        let received = expectation(description: "No callback after invalidation")
        received.isInverted = true
        let observer = NativeVoiceNotifications(center: center, names: [name]) { _ in received.fulfill() }
        center.post(name: name, object: nil)
        observer.invalidate()
        center.post(name: name, object: nil)
        await fulfillment(of: [received], timeout: 0.1)
    }

    func testParakeetReadinessNeverAdvertisesTalkWithoutApple() throws {
        for loaded in [false, true] {
            let detail = NativeVoiceCapabilities.detail(appleSTT: false, parakeetLoaded: loaded,
                                                        locale: Locale(identifier: "en-US"), appleTTS: false)
            XCTAssertTrue(detail["stt"] is NSNull)
            XCTAssertEqual(detail["sttReady"] as? Bool, false)
            if loaded { XCTAssertEqual(detail["dictation"] as? String, "parakeet") }
            else { XCTAssertTrue(detail["dictation"] is NSNull) }
            XCTAssertTrue(detail["tts"] is NSNull)
            XCTAssertEqual(detail["ttsReady"] as? Bool, false)
            let roundtrip = try JSONSerialization.jsonObject(with: JSONSerialization.data(withJSONObject: detail)) as? [String: Any]
            XCTAssertTrue(roundtrip?["stt"] is NSNull)
            XCTAssertNotNil(NativeVoiceJavaScript.event(detail))
        }
    }

    func testDictationCapabilitiesRequireLoadedModelsAndSupportedLocale() {
        for loaded in [false, true] {
            for locale in ["en-US", "ja-JP"] {
                for apple in [false, true] {
                    let detail = NativeVoiceCapabilities.detail(appleSTT: apple, parakeetLoaded: loaded,
                                                                locale: Locale(identifier: locale), appleTTS: true)
                    XCTAssertEqual(detail["stt"] as? String, apple ? "apple" : nil)
                    XCTAssertEqual(detail["sttReady"] as? Bool, apple)
                    let expected = loaded && locale == "en-US" ? "parakeet" : (apple ? "apple" : nil)
                    XCTAssertEqual(detail["dictation"] as? String, expected)
                    XCTAssertEqual(detail["tts"] as? String, "apple")
                    XCTAssertEqual(detail["ttsReady"] as? Bool, true)
                }
            }
        }
    }

    func testOnlyParakeetInstallationIsAccepted() {
        XCTAssertEqual(NativeVoiceCommand(body: ["op": "installModels", "engine": "parakeet"]), .installParakeet)
        let invalid: [[String: Any]] = [["op": "installModels"], ["op": "installModels", "engine": "kokoro"], ["op": "installModels", "engine": true]]
        for body in invalid {
            XCTAssertNil(NativeVoiceCommand(body: body))
        }
    }

    func testModelProgressCannotRegressOrClaimReadinessBeforeLoading() {
        var progress = NativeVoiceModelProgress()
        let first = progress.update(fraction: 0.5)
        XCTAssertGreaterThan(first, 0)
        XCTAssertEqual(progress.update(fraction: 0.1), first)
        XCTAssertEqual(progress.update(fraction: .nan), first)
        let compiled = progress.update(fraction: 1, compiling: "Preprocessor")
        XCTAssertGreaterThan(compiled, first)
        XCTAssertEqual(progress.update(fraction: 1, compiling: "Preprocessor"), compiled)
        for name in ["Encoder", "Decoder", "Joint"] { _ = progress.update(fraction: 1, compiling: name) }
        XCTAssertEqual(progress.value, 0.95)
        XCTAssertLessThan(progress.update(fraction: 99), 1)
    }

    func testParakeetOnlySelectsPublishedModelLanguages() {
        XCTAssertEqual(NativeParakeetPolicy.languages.count, 25)
        XCTAssertEqual(NativeParakeetPolicy.language(for: Locale(identifier: "en_US")), "en")
        XCTAssertEqual(NativeParakeetPolicy.language(for: Locale(identifier: "fr-CA")), "fr")
        XCTAssertNil(NativeParakeetPolicy.language(for: Locale(identifier: "ja-JP")))
        XCTAssertNil(NativeParakeetPolicy.language(for: Locale(identifier: "ar-SA")))
    }

    func testParsesEveryVersionOneCommand() {
        XCTAssertEqual(NativeVoiceCommand(body: ["op": "capabilities"]), .capabilities)
        XCTAssertEqual(NativeVoiceCommand(body: ["op": "speakStop"]), .speakStop)
        XCTAssertEqual(NativeVoiceCommand(body: ["op": "listenStart", "id": "a", "mode": "talk", "locale": "en-GB"]),
                       .listenStart(id: "a", mode: .talk, locale: "en-GB"))
        XCTAssertEqual(NativeVoiceCommand(body: ["op": "listenStart", "id": "b", "mode": "dictation"]),
                       .listenStart(id: "b", mode: .dictation, locale: nil))
        XCTAssertEqual(NativeVoiceCommand(body: ["op": "listenStop", "id": "a"]), .listenStop(id: "a"))
        XCTAssertEqual(NativeVoiceCommand(body: ["op": "listenCancel", "id": "b"]), .listenCancel(id: "b"))
        XCTAssertEqual(NativeVoiceCommand(body: ["op": "speak", "id": "c", "text": "Hello"]),
                       .speak(id: "c", text: "Hello", voice: nil, rate: 1))
        XCTAssertEqual(NativeVoiceCommand(body: ["op": "speak", "id": "d", "text": "Hi", "voice": "en-GB", "rate": 1.5]),
                       .speak(id: "d", text: "Hi", voice: "en-GB", rate: 1.5))
    }

    func testRejectsMalformedCommandsWithoutStartingAudio() {
        let invalid: [Any] = [NSNull(), "listenStart", [], [:], ["op": "installModels"],
                              ["op": "listenStart", "mode": "talk"], ["op": "listenStart", "id": "a", "mode": "other"],
                              ["op": "listenStart", "id": "a", "mode": "talk", "locale": 42],
                              ["op": "listenStop", "id": ""], ["op": "listenCancel", "id": 7],
                              ["op": "speak", "id": "a", "text": "  \n"],
                              ["op": "speak", "id": "a", "text": "Hi", "voice": false],
                              ["op": "speak", "id": "a", "text": String(repeating: "x", count: 32_769)],
                              ["op": "listenStop", "id": String(repeating: "x", count: 129)]]
        for value in invalid { XCTAssertNil(NativeVoiceCommand(body: value), "\(value)") }
    }

    func testRateRejectsBooleansNonfiniteAndOutOfRangeNumbers() {
        let invalid: [Any] = [true, "1", Double.nan, Double.infinity, -1.0, 0, 3.1]
        for value in invalid {
            XCTAssertNil(NativeVoiceCommand(body: ["op": "speak", "id": "a", "text": "Hi", "rate": value]))
        }
        for value in [0.1, 1, 3] {
            XCTAssertNotNil(NativeVoiceCommand(body: ["op": "speak", "id": "a", "text": "Hi", "rate": value]))
        }
    }

    func testSilenceBeforeSpeechDoesNotEndATurn() {
        var activity = NativeVoiceActivity()
        for time in [0.0, 1, 30, 90] { XCTAssertNil(activity.update(rms: 0, at: time)) }
        XCTAssertFalse(activity.speaking)
    }

    func testOnsetAndSevenHundredMillisecondsOfSilenceEndExactlyOneTurn() {
        var activity = NativeVoiceActivity()
        XCTAssertEqual(activity.update(rms: 0.1, at: 0), .speechStart)
        XCTAssertNil(activity.update(rms: 0.1, at: 0.2))
        XCTAssertNil(activity.update(rms: 0, at: 0.89))
        XCTAssertEqual(activity.update(rms: 0, at: 0.91), .endOfTurn)
        XCTAssertNil(activity.update(rms: 0, at: 2))
        XCTAssertNil(activity.update(rms: 0.1, at: 3))
    }

    func testBriefPausesAndBackgroundNoiseDoNotSplitATurn() {
        var activity = NativeVoiceActivity()
        XCTAssertEqual(activity.update(rms: 0.02, at: 0), .speechStart)
        XCTAssertNil(activity.update(rms: 0.002, at: 0.6))
        XCTAssertNil(activity.update(rms: 0.04, at: 0.65))
        XCTAssertNil(activity.update(rms: 0.002, at: 1.3))
        XCTAssertEqual(activity.update(rms: 0.002, at: 1.36), .endOfTurn)
    }

    func testLevelAlwaysFitsBridgeRange() {
        XCTAssertEqual(NativeVoiceActivity.level(rms: -.infinity), 0)
        XCTAssertEqual(NativeVoiceActivity.level(rms: .nan), 0)
        XCTAssertEqual(NativeVoiceActivity.level(rms: -1), 0)
        XCTAssertEqual(NativeVoiceActivity.level(rms: 0.1), 0.5)
        XCTAssertEqual(NativeVoiceActivity.level(rms: 1), 1)
    }

    private let voices = [NativeVoiceChoice(id: "default", language: "en-US", quality: 1),
                          NativeVoiceChoice(id: "enhanced", language: "en-US", quality: 2),
                          NativeVoiceChoice(id: "premium", language: "en-US", quality: 3),
                          NativeVoiceChoice(id: "british", language: "en-GB", quality: 1),
                          NativeVoiceChoice(id: "french", language: "fr-FR", quality: 3)]

    func testVoiceQualityAndLocaleSelection() {
        XCTAssertEqual(NativeVoiceChoice.best(in: voices, locale: "en_US", requested: nil)?.id, "premium")
        XCTAssertEqual(NativeVoiceChoice.best(in: Array(voices.prefix(2)), locale: "en-US", requested: nil)?.id, "enhanced")
        XCTAssertEqual(NativeVoiceChoice.best(in: voices, locale: "en-GB", requested: nil)?.id, "british")
        XCTAssertEqual(NativeVoiceChoice.best(in: voices, locale: "en-AU", requested: nil)?.id, "premium")
        XCTAssertNil(NativeVoiceChoice.best(in: voices, locale: "ja-JP", requested: nil))
        XCTAssertNil(NativeVoiceChoice.best(in: [], locale: "en-US", requested: nil))
    }

    func testRequestedVoiceOrLocaleAndStableTies() {
        XCTAssertEqual(NativeVoiceChoice.best(in: voices, locale: "en-US", requested: "default")?.id, "default")
        XCTAssertEqual(NativeVoiceChoice.best(in: voices, locale: "en-US", requested: "fr-FR")?.id, "french")
        let tied = [NativeVoiceChoice(id: "z", language: "en-US", quality: 2), NativeVoiceChoice(id: "a", language: "en-US", quality: 2)]
        XCTAssertEqual(NativeVoiceChoice.best(in: tied, locale: "en-US", requested: nil)?.id, "a")
    }

    func testEventEncodingPreservesHostileTextAsJSONData() throws {
        let text = "'); window.pwned = true; //\n\"\\\u{2028}こんにちは </script>"
        let event = try XCTUnwrap(NativeVoiceJavaScript.event(["type": "final", "id": "'\\", "text": text]))
        let prefix = "window.dispatchEvent(new CustomEvent('swarm-voice', { detail: "
        XCTAssertTrue(event.hasPrefix(prefix))
        let json = String(event.dropFirst(prefix.count).dropLast(" }));".count))
        let decoded = try JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: String]
        XCTAssertEqual(decoded?["text"], text)
        XCTAssertEqual(decoded?["id"], "'\\")
        XCTAssertNil(NativeVoiceJavaScript.event(["value": Double.nan]))
    }

    func testBootstrapHasMainFrameAndExactOriginGuards() {
        let script = NativeVoiceJavaScript.bootstrap(server: URL(string: "https://swarm.example:444/")!)
        XCTAssertTrue(script.contains("window === window.top"))
        XCTAssertTrue(script.contains("location.origin === new URL("))
        XCTAssertTrue(script.contains("window.__swarmNativeVoice = { version: 1 }"))
        XCTAssertTrue(script.contains("swarm.example:444"))
    }
}
