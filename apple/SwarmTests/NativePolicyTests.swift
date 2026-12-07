import XCTest

final class NativePolicyTests: XCTestCase {
    func testVoiceShortcutExpiresRatherThanStartingUnexpectedlyLater() {
        let now = Date()
        let request = VoiceShortcutRequest(createdAt: now)
        XCTAssertTrue(request.isValid(at: now))
        XCTAssertTrue(request.isValid(at: now.addingTimeInterval(299)))
        XCTAssertFalse(request.isValid(at: now.addingTimeInterval(300)))
        XCTAssertFalse(request.isValid(at: now.addingTimeInterval(-1)))
        XCTAssertNotEqual(request.id, VoiceShortcutRequest(createdAt: now).id)
    }

    @MainActor
    func testVoiceShortcutSurvivesColdLaunchAndCoalescesRepeatedRequests() {
        let center = VoiceShortcutCenter()
        center.request()
        let first = center.pending!
        center.request()
        let second = center.pending!
        center.consume(first)
        XCTAssertEqual(center.pending, second)
        center.consume(second)
        XCTAssertNil(center.pending)
    }

    #if os(iOS)
    @MainActor
    func testActionButtonIntentQueuesTheMainAgentVoiceRequest() async throws {
        _ = try await TalkToSwarmIntent().perform()
        let request = try XCTUnwrap(VoiceShortcutCenter.shared.pending)
        XCTAssertTrue(request.isValid())
        VoiceShortcutCenter.shared.consume(request)
        XCTAssertTrue(TalkToSwarmIntent.openAppWhenRun)
    }
    #endif

    func testServerValidationAndOriginBoundary() throws {
        let address = try ServerAddress(" https://SWARM.example.com ")
        XCTAssertEqual(address.url.absoluteString, "https://swarm.example.com/")
        XCTAssertTrue(address.contains(URL(string: "https://swarm.example.com:443/api/events")!))
        for value in ["https://swarm.example.com.evil.test/", "https://swarm.example.com:444/", "http://swarm.example.com/", "https://user@swarm.example.com/"] {
            XCTAssertFalse(address.contains(URL(string: value)!))
        }
        for value in ["javascript:alert(1)", "file:///etc/passwd", "http://example.com", "https://user:password@example.com", "https://example.com/path", "https://example.com?token=a", "https://example.com/#fragment", "https://example.com:0"] {
            XCTAssertThrowsError(try ServerAddress(value))
        }
        XCTAssertThrowsError(try ServerAddress("http://localhost:8787"))
        XCTAssertNoThrow(try ServerAddress("http://localhost:8787", allowLocalHTTP: true))
        XCTAssertThrowsError(try ServerAddress("http://localhost.evil.test:8787", allowLocalHTTP: true))
    }

    func testReleaseDefaultServerOrigin() {
        XCTAssertEqual(ServerAddress.defaultURL(configuration: ["SwarmDefaultServerOrigin": "https://PLATFORM.example.com"]).absoluteString,
                       "https://platform.example.com/")
        for value in ["http://localhost:8787", "https://user@example.com", "https://example.com/path", "https://example.com?token=secret", "not a URL"] {
            XCTAssertEqual(ServerAddress.defaultURL(configuration: ["SwarmDefaultServerOrigin": value]).absoluteString,
                           "https://swarm-team-app.fly.dev")
        }
        XCTAssertEqual(ServerAddress.defaultURL(configuration: [:]).absoluteString, "https://swarm-team-app.fly.dev")
    }

    func testNativeInvitePreservesPKCEAndDefaultSignInURL() throws {
        let attempt = try SignInAttempt()
        let server = URL(string: "https://platform.example.test")!
        for provider in ["google", "openrouter"] {
            let ordinary = URLComponents(url: attempt.startURL(server: server, provider: provider), resolvingAgainstBaseURL: false)!
            XCTAssertFalse(ordinary.queryItems!.contains(where: { $0.name == "invite" }))
            let invited = URLComponents(url: attempt.startURL(server: server, provider: provider, invite: "ABC123"), resolvingAgainstBaseURL: false)!
            XCTAssertEqual(invited.queryItems!.first(where: { $0.name == "invite" })?.value, "ABC123")
            XCTAssertEqual(invited.queryItems!.filter { $0.name != "invite" }, ordinary.queryItems!)
            XCTAssertFalse(invited.queryItems!.contains(where: { $0.value == attempt.verifier }))
        }
    }

    func testSignInRejectsUnsolicitedAndAmbiguousCallbacks() throws {
        let attempt = try SignInAttempt()
        let other = try SignInAttempt()
        XCTAssertEqual(attempt.verifier.count, 43)
        XCTAssertEqual(attempt.challenge.count, 43)
        XCTAssertNotEqual(attempt.verifier, other.verifier)
        let code = String(repeating: "a", count: 43)
        XCTAssertEqual(try attempt.code(from: URL(string: "so.swarms.app://auth?code=\(code)&state=\(attempt.state)")!), code)
        for callback in [
            "so.swarms.app://auth?code=\(code)&state=\(other.state)",
            "so.swarms.app://connected?code=\(code)&state=\(attempt.state)",
            "https://auth?code=\(code)&state=\(attempt.state)",
            "so.swarms.app://auth?code=\(code)&state=\(attempt.state)&state=\(attempt.state)",
            "so.swarms.app://auth?code=\(code)&state=\(attempt.state)&error=failed",
            "so.swarms.app://auth?code=short&state=\(attempt.state)"
        ] { XCTAssertThrowsError(try attempt.code(from: URL(string: callback)!)) }
    }

    func testAttachmentDispositionDownloadsInsteadOfReplacingThePage() {
        for value in ["attachment", "ATTACHMENT", " attachment ", "attachment; filename=\"chart.png\"", "Attachment;filename*=UTF-8''report%20final.pdf"] {
            XCTAssertTrue(DownloadPolicy.isAttachment(value), value)
        }
        for value in [nil, "", "inline", "inline; filename=\"attachment.png\"", "attachments", "form-data; name=\"attachment\""] as [String?] {
            XCTAssertFalse(DownloadPolicy.isAttachment(value), value ?? "nil")
        }
    }

    func testStartupLogShowsOnlyTheServerOrigin() {
        XCTAssertEqual(AppLog.connecting(to: URL(string: "https://swarm-team-app.fly.dev")!), "Connecting to https://swarm-team-app.fly.dev")
        XCTAssertEqual(AppLog.origin(of: URL(string: "https://Example.COM/")!), "https://example.com")
        XCTAssertEqual(AppLog.origin(of: URL(string: "http://localhost:3000/app?token=secret#x")!), "http://localhost:3000")
        XCTAssertEqual(AppLog.origin(of: URL(string: "https://user:pass@example.com/private/path")!), "https://example.com")
        XCTAssertEqual(AppLog.origin(of: URL(string: "file:///tmp/x")!), "unknown server")
        XCTAssertEqual(AppLog.line("a\nb", at: Date(timeIntervalSince1970: 0)), "1970-01-01T00:00:00Z a b\n")
    }

    func testStartupLogFileAppendsAndStartsOverWhenLarge() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("swarm-log-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = folder.appendingPathComponent("Logs/Swarm/Swarm.log")
        AppLog.append("one\n", to: file, limit: 8)
        AppLog.append("two\n", to: file, limit: 8)
        XCTAssertEqual(try String(contentsOf: file, encoding: .utf8), "one\ntwo\n")
        AppLog.append("three\n", to: file, limit: 7)
        XCTAssertEqual(try String(contentsOf: file, encoding: .utf8), "three\n")
    }

    #if os(macOS)
    func testAppStoreVoicePermissionsStayInsideTheSandbox() throws {
        let configuration = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Configuration")
        let info = try XCTUnwrap(NSDictionary(contentsOf: configuration.appendingPathComponent("macOS-AppStore-Info.plist")) as? [String: Any])
        for key in ["NSMicrophoneUsageDescription", "NSSpeechRecognitionUsageDescription"] {
            let text = try XCTUnwrap(info[key] as? String, key)
            XCTAssertTrue(text.contains("Swarm"), key)
            XCTAssertFalse(text.contains("\u{2014}") || text.contains("\u{2013}"), key)
        }
        let entitlements = try XCTUnwrap(NSDictionary(contentsOf: configuration.appendingPathComponent("Swarm-AppStore.entitlements")) as? [String: Any])
        XCTAssertEqual(entitlements["com.apple.security.app-sandbox"] as? Bool, true)
        XCTAssertEqual(entitlements["com.apple.security.device.audio-input"] as? Bool, true)
    }

    func testMacBundleDeclaresEveryPermissionPromptAndNoRestrictedAdHocEntitlement() throws {
        let configuration = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Configuration")
        let info = try XCTUnwrap(NSDictionary(contentsOf: configuration.appendingPathComponent("macOS-Info.plist")) as? [String: Any])
        for key in ["NSScreenCaptureUsageDescription", "NSAppleEventsUsageDescription", "NSMicrophoneUsageDescription", "NSSpeechRecognitionUsageDescription"] {
            let text = try XCTUnwrap(info[key] as? String, key)
            XCTAssertTrue(text.contains("Swarm"), key)
            XCTAssertFalse(text.contains("\u{2014}") || text.contains("\u{2013}"), key)
        }
        let entitlements = try XCTUnwrap(NSDictionary(contentsOf: configuration.appendingPathComponent("Swarm.entitlements")) as? [String: Any])
        XCTAssertEqual(entitlements["com.apple.security.automation.apple-events"] as? Bool, true)
        XCTAssertNil(entitlements["com.apple.security.app-sandbox"])
        let adHoc = try XCTUnwrap(NSDictionary(contentsOf: configuration.appendingPathComponent("Swarm-adhoc.entitlements")) as? [String: Any])
        let libraryValidation = "com.apple.security.cs.disable-library-validation"
        XCTAssertEqual(Set(adHoc.keys), Set(entitlements.keys).subtracting(["com.apple.developer.applesignin"]).union([libraryValidation]))
        XCTAssertEqual(adHoc[libraryValidation] as? Bool, true)
        XCTAssertNil(entitlements[libraryValidation], "Production builds must retain library validation")
        XCTAssertEqual(adHoc["com.apple.security.automation.apple-events"] as? Bool, true)
        XCTAssertFalse(adHoc.keys.contains { $0.hasPrefix("com.apple.developer.") }, "Ad-hoc builds cannot carry restricted entitlements")
    }
    #endif
}
