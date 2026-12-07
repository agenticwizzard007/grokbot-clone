#if os(macOS)
import XCTest

final class MacControlPolicyTests: XCTestCase {
    func testEveryCapabilityRequiresConsent() {
        let none = MacControlConsent()
        XCTAssertFalse(none.complete)
        let approved = MacControlConsent(terminal: true, files: true, browsers: true, desktop: true)
        XCTAssertTrue(approved.complete)
        for field in [\MacControlConsent.terminal, \.files, \.browsers, \.desktop] {
            var missing = approved
            missing[keyPath: field] = false
            XCTAssertFalse(missing.complete)
        }
    }

    func testBindingRejectsOtherOriginsAccountsAndSessions() throws {
        let first = try ServerAddress("https://swarm.example.com")
        let equivalent = try ServerAddress("https://SWARM.example.com:443/")
        let account = try MacControlScope(address: first, accountID: "account-a")
        XCTAssertEqual(account, try MacControlScope(address: equivalent, accountID: "account-a"))
        let binding = MacControlBinding(scope: account, sessionFingerprint: "session-a")
        let approved = MacControlConsent(terminal: true, files: true, browsers: true, desktop: true)
        XCTAssertTrue(binding.permits(binding, consent: approved))
        XCTAssertFalse(binding.permits(binding, consent: MacControlConsent()))
        let alternatives = [
            try MacControlScope(address: first, accountID: "account-b"),
            try MacControlScope(address: ServerAddress("https://swarm.example.com:444"), accountID: "account-a"),
            try MacControlScope(address: ServerAddress("https://other.example.com"), accountID: "account-a")
        ]
        for scope in alternatives {
            XCTAssertNotEqual(account.storageKey, scope.storageKey)
            XCTAssertFalse(binding.permits(MacControlBinding(scope: scope, sessionFingerprint: "session-a"), consent: approved))
        }
        XCTAssertFalse(binding.permits(MacControlBinding(scope: account, sessionFingerprint: "session-b"), consent: approved))
        XCTAssertFalse(account.storageKey.contains("account-a"))
        XCTAssertThrowsError(try MacControlScope(address: first, accountID: ""))
    }

    func testPairingCannotRedirectTheChildToAnotherServer() throws {
        let address = try ServerAddress("https://swarm.example.com")
        XCTAssertNoThrow(try MacControlPolicy.validatePairServer("https://swarm.example.com:443", address: address))
        for value in ["https://evil.test", "https://swarm.example.com.evil.test", "https://swarm.example.com:444", "https://swarm.example.com/path", "https://user@swarm.example.com", "http://swarm.example.com"] {
            XCTAssertThrowsError(try MacControlPolicy.validatePairServer(value, address: address))
        }
    }

    func testProcessArgumentsUseLocalTransportAndAFileInsteadOfTheToken() throws {
        let args = MacControlPolicy.arguments(companion: URL(fileURLWithPath: "/App Resources/swarm-companion.mjs"),
            tokenFile: URL(fileURLWithPath: "/private/random/token"), address: try ServerAddress("https://swarm.example.com"),
            parentPID: 123, playwright: URL(fileURLWithPath: "/App Resources/playwright/cli.js"))
        XCTAssertEqual(args, ["/App Resources/swarm-companion.mjs", "--desktop", "--local-device", "--token-file", "/private/random/token",
                              "--server", "https://swarm.example.com/", "--parent-pid", "123", "--playwright-mcp", "/App Resources/playwright/cli.js"])
        XCTAssertFalse(args.contains("--token"))
        XCTAssertFalse(args.contains("--run-as"))
        XCTAssertFalse(args.contains("sudo"))
    }

    func testBrowserAttachmentRequiresExplicitLoopbackApproval() throws {
        XCTAssertNil(try MacControlPolicy.browserEndpoint("", approved: false))
        XCTAssertThrowsError(try MacControlPolicy.browserEndpoint("http://localhost:9222", approved: false))
        XCTAssertEqual(try MacControlPolicy.browserEndpoint("http://localhost:9222", approved: true), "http://127.0.0.1:9222/")
        for endpoint in ["https://127.0.0.1:9222", "ws://127.0.0.1:9222/devtools/browser/123", "wss://[::1]:9222/devtools/browser/123"] {
            XCTAssertNotNil(try MacControlPolicy.browserEndpoint(endpoint, approved: true))
        }
        for endpoint in ["https://example.com:9222", "http://localhost.evil.test", "http://127.0.0.2", "http://0.0.0.0", "http://user@localhost:9222",
                         "http://localhost:9222?token=a", "http://localhost:9222#fragment", " http://localhost:9222", "http://localhost:9222/with space",
                         "file:///tmp/browser", "http://localhost:0", "http://localhost:65536", "http://localhost:9222/\\evil"] {
            XCTAssertThrowsError(try MacControlPolicy.browserEndpoint(endpoint, approved: true), endpoint)
        }
        let args = MacControlPolicy.arguments(companion: URL(fileURLWithPath: "/app/companion.mjs"), tokenFile: URL(fileURLWithPath: "/private/token"),
            address: try ServerAddress("https://swarm.example.com"), parentPID: 123, playwright: URL(fileURLWithPath: "/app/mcp.js"), browserCDP: "http://127.0.0.1:9222/")
        XCTAssertEqual(Array(args.suffix(2)), ["--browser-cdp", "http://127.0.0.1:9222/"])
    }

    func testTokenFileIsPrivateAndRemovedAfterUse() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let file = try MacControlTokenFile(token: "swc_secret_for_testing", temporaryDirectory: root)
        let attributes = try FileManager.default.attributesOfItem(atPath: file.url.path)
        let folder = try FileManager.default.attributesOfItem(atPath: file.directory.path)
        XCTAssertEqual((attributes[.posixPermissions] as? NSNumber)?.intValue, 0o600)
        XCTAssertEqual((folder[.posixPermissions] as? NSNumber)?.intValue, 0o700)
        XCTAssertEqual(try String(contentsOf: file.url), "swc_secret_for_testing")
        file.remove()
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.url.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.directory.path))
    }

    func testStatusFileArgumentComesBeforeBrowserAttachment() throws {
        let args = MacControlPolicy.arguments(companion: URL(fileURLWithPath: "/app/companion.mjs"), tokenFile: URL(fileURLWithPath: "/private/token"),
            address: try ServerAddress("https://swarm.example.com"), parentPID: 1, playwright: URL(fileURLWithPath: "/app/mcp.js"),
            statusFile: URL(fileURLWithPath: "/private/status/status.json"), browserCDP: "http://127.0.0.1:9222/")
        XCTAssertEqual(Array(args.suffix(4)), ["--status-file", "/private/status/status.json", "--browser-cdp", "http://127.0.0.1:9222/"])
    }

    func testAgentStatusParsingIsBoundedAndNamesTheActingBots() throws {
        let json = #"{"v":1,"pid":4,"connected":true,"active":[{"botId":"bot-1","name":"Researcher\nTwo","since":1},{"botId":"../x","name":"Bad"},{"botId":"bot-2","name":"   "}],"reason":null,"updatedAt":2}"#
        let status = try XCTUnwrap(MacAgentStatus.parse(Data(json.utf8)))
        XCTAssertTrue(status.connected)
        XCTAssertEqual(status.active, [.init(id: "bot-1", name: "Researcher Two"), .init(id: "bot-2", name: "A Bot")])
        XCTAssertEqual(status.label, "2 Bots are using your Mac")
        XCTAssertEqual(MacAgentStatus(connected: true, active: [.init(id: "b", name: "Writer")], reason: nil).label, "Writer is using your Mac")
        XCTAssertNil(MacAgentStatus.idle.label)
        XCTAssertNil(MacAgentStatus.parse(Data(#"{"v":2,"active":[]}"#.utf8)))
        XCTAssertNil(MacAgentStatus.parse(Data("not json".utf8)))
        XCTAssertEqual(MacAgentStatus.parse(Data(#"{"v":1,"connected":false,"active":[],"reason":"rejected"}"#.utf8))?.reason, "rejected")
        XCTAssertNil(MacAgentStatus.parse(Data(#"{"v":1,"connected":false,"active":[],"reason":"other"}"#.utf8))?.reason)
    }

    func testPhoneControllerShowsOnTheIndicatorAndPhoneStopIsNeverRestarted() throws {
        let json = #"{"v":1,"connected":true,"active":[{"botId":"bot-1","name":"Researcher"}],"controller":"Alex\u0007s iPhone","reason":null}"#
        let status = try XCTUnwrap(MacAgentStatus.parse(Data(json.utf8)))
        XCTAssertEqual(status.controller, "Alex s iPhone")
        XCTAssertEqual(status.label, "Controlled from Alex s iPhone")
        XCTAssertNil(MacAgentStatus.parse(Data(#"{"v":1,"connected":true,"active":[],"controller":"   "}"#.utf8))?.controller)
        let halted = try XCTUnwrap(MacAgentStatus.parse(Data(#"{"v":1,"connected":false,"active":[],"reason":"halted"}"#.utf8)))
        XCTAssertEqual(halted.reason, "halted")
        XCTAssertNil(MacControlRestartPolicy.delay(attempt: 0, sessionApproved: true, consentComplete: true, savedGrant: true, configurationError: false, reason: halted.reason))
    }

    func testAutomaticRestartsTellTheCompanionSoAStopIsNotLifted() throws {
        let address = try ServerAddress("https://swarm.example.com")
        let base = MacControlPolicy.arguments(companion: URL(fileURLWithPath: "/c.mjs"), tokenFile: URL(fileURLWithPath: "/t"), address: address, parentPID: 1, playwright: URL(fileURLWithPath: "/p.js"))
        XCTAssertFalse(base.contains("--restarted"))
        let restarted = MacControlPolicy.arguments(companion: URL(fileURLWithPath: "/c.mjs"), tokenFile: URL(fileURLWithPath: "/t"), address: address, parentPID: 1, playwright: URL(fileURLWithPath: "/p.js"), restarted: true)
        XCTAssertEqual(restarted.last, "--restarted")
    }

    func testStatusFolderIsPrivateAndRemoved() throws {
        let file = try MacControlStatusFile()
        let folder = try FileManager.default.attributesOfItem(atPath: file.directory.path)
        XCTAssertEqual((folder[.posixPermissions] as? NSNumber)?.intValue, 0o700)
        XCTAssertNil(file.read())
        try Data(#"{"v":1,"connected":true,"active":[{"botId":"bot-1","name":"Researcher"}]}"#.utf8).write(to: file.url)
        XCTAssertEqual(file.read()?.active.first?.name, "Researcher")
        file.remove()
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.directory.path))
    }

    func testRestartsOnlyAnExplicitSessionWithBackoffAndALimit() {
        func delay(_ attempt: Int, session: Bool = true, consent: Bool = true, grant: Bool = true, configuration: Bool = false, reason: String? = nil) -> TimeInterval? {
            MacControlRestartPolicy.delay(attempt: attempt, sessionApproved: session, consentComplete: consent, savedGrant: grant, configurationError: configuration, reason: reason)
        }
        XCTAssertEqual([delay(0), delay(1), delay(2)], [2, 5, 15])
        XCTAssertNil(delay(3))
        XCTAssertNil(delay(0, session: false))
        XCTAssertNil(delay(0, consent: false))
        XCTAssertNil(delay(0, grant: false))
        XCTAssertNil(delay(0, configuration: true))
        for reason in ["rejected", "refused", "replaced"] { XCTAssertNil(delay(0, reason: reason)) }
    }

    func testStopShortcutIsControlOptionCommandEscape() {
        XCTAssertEqual(MacStopShortcut.symbols, "⌃⌥⌘⎋")
        XCTAssertEqual(MacStopShortcut.spoken, "Control+Option+Command+Esc")
    }

    func testInvalidTokensNeverReachKeychainOrChildFiles() throws {
        for value in ["", "token\nvalue", " token", "token\0value", String(repeating: "a", count: 4097)] {
            XCTAssertFalse(MacControlPolicy.validToken(value))
            XCTAssertThrowsError(try MacControlTokenFile(token: value))
        }
        XCTAssertTrue(MacControlPolicy.validToken("swc_valid-token_123"))
    }

    #if !SWARM_APP_STORE
    func testConnectionPermissionPrefersGrantAndStillRequiresPairing() {
        let grants: [Bool?] = [nil, false, true]
        for enabled in [false, true] {
            XCTAssertTrue(MacControlPolicy.connectionGranted(granted: true, enabled: enabled, paired: true))
            XCTAssertFalse(MacControlPolicy.connectionGranted(granted: false, enabled: enabled, paired: true), "Explicit revocation overrides the legacy field")
            for granted in grants {
                XCTAssertFalse(MacControlPolicy.connectionGranted(granted: granted, enabled: enabled, paired: false), "Consent alone never replaces pairing")
            }
            XCTAssertEqual(MacControlPolicy.connectionGranted(granted: nil, enabled: enabled, paired: true), enabled, "Old servers retain their existing behavior")
        }
    }

    func testComputerSelectionNeverChangesDecodedConnectionPermission() throws {
        for selected in ["mac", "cloud", "future-computer"] {
            for enabled in [false, true] {
                for granted in [false, true] {
                    let data = try JSONSerialization.data(withJSONObject: ["enabled": enabled, "granted": granted, "selected": selected,
                        "paired": true, "connected": true, "desktop": true, "browser": true] as [String: Any])
                    let status = try JSONDecoder().decode(MacControlStatus.self, from: data)
                    XCTAssertEqual(status.selected, selected)
                    XCTAssertEqual(status.accessGranted, granted)
                    XCTAssertEqual(status.connectionGranted, granted, "Cloud selection cannot stop, re-pair or prevent reconnect; revocation still can")
                }
            }
        }
        for enabled in [false, true] {
            let data = try JSONSerialization.data(withJSONObject: ["enabled": enabled, "paired": true, "connected": false, "desktop": true, "browser": true])
            let old = try JSONDecoder().decode(MacControlStatus.self, from: data)
            XCTAssertNil(old.granted)
            XCTAssertNil(old.selected)
            XCTAssertEqual(old.connectionGranted, enabled)
        }
        XCTAssertEqual(MacControlPolicy.agentComputerLabel(selected: "mac"), "Your Mac")
        XCTAssertEqual(MacControlPolicy.agentComputerLabel(selected: "cloud"), "Cloud computer")
        XCTAssertEqual(MacControlPolicy.agentComputerLabel(selected: nil), "Not reported")
        XCTAssertEqual(MacControlPolicy.agentComputerLabel(selected: "future-computer"), "Not reported")
    }

    func testSavedGrantRelaunchRequiresPriorConnectionAndRespectsStopAndOptOut() throws {
        let scope = try MacControlScope(address: ServerAddress("https://swarm.example.com"), accountID: "account-a")
        var grant = MacControlGrant(scope: scope, token: "swc_synthetic", consent: MacControlConsent(terminal: true, files: true, browsers: true, desktop: true), version: 1)
        XCTAssertFalse(grant.allowsAutomaticReconnect, "Legacy or never-accepted grants do not auto-pair")
        grant.connectedOnce = true
        grant.connectAutomatically = true
        XCTAssertTrue(grant.allowsAutomaticReconnect)
        grant.stoppedByUser = true
        XCTAssertFalse(grant.allowsAutomaticReconnect, "Stop survives process exit and relaunch")
        grant.stoppedByUser = false // Only explicit Connect clears Stop.
        grant.connectAutomatically = false
        XCTAssertFalse(grant.allowsAutomaticReconnect)
        grant.remoteControl = false
        let restored = try JSONDecoder().decode(MacControlGrant.self, from: JSONEncoder().encode(grant))
        XCTAssertEqual(restored.scope, scope)
        XCTAssertEqual(restored.remoteControl, false)
        XCTAssertEqual(restored.connectAutomatically, false)
        XCTAssertFalse(restored.allowsAutomaticReconnect)
        // Older Keychain records with no preferences remain readable and fail closed.
        let old = try JSONSerialization.data(withJSONObject: ["scope": ["origin": scope.origin, "accountID": scope.accountID], "token": "swc_synthetic", "version": 1,
            "consent": ["terminal": true, "files": true, "browsers": true, "desktop": true]])
        XCTAssertFalse(try JSONDecoder().decode(MacControlGrant.self, from: old).allowsAutomaticReconnect)
    }

    func testFDAProbeDistinguishesDenialFromMissingPathsWithoutWriting() {
        var paths: [String] = []
        XCTAssertEqual(MacPermissionPolicy.fullDiskAccess(paths: ["absent", "protected"]) { path in
            paths.append(path); return path == "absent" ? 2 : nil
        }, .granted)
        XCTAssertEqual(paths, ["absent", "protected"])
        for error in [Int32(1), Int32(13)] {
            XCTAssertEqual(MacPermissionPolicy.fullDiskAccess(paths: ["protected"]) { _ in error }, .missing)
        }
        XCTAssertEqual(MacPermissionPolicy.fullDiskAccess(paths: ["missing"]) { _ in 2 }, .unknown)
        XCTAssertEqual(MacPermissionPolicy.fullDiskAccess(paths: ["io error"]) { _ in 5 }, .unknown)
    }

    func testAutomationStatusNeverTurnsUnknownErrorsIntoGrants() {
        XCTAssertEqual(MacPermissionPolicy.automation(0), .granted)
        XCTAssertEqual(MacPermissionPolicy.automation(-1743), .missing)
        XCTAssertEqual(MacPermissionPolicy.automation(-1744), .notAsked)
        XCTAssertEqual(MacPermissionPolicy.automation(-600), .notAsked)
        XCTAssertEqual(MacPermissionPolicy.automation(-1), .unknown)
    }

    func testIdleSleepAssertionTracksConnectionToggleStopAndOwnerLifetime() {
        let power = FakeMacPower()
        var lease: MacAwakeLease? = MacAwakeLease(power: power)
        XCTAssertFalse(lease!.update(connected: false, enabled: true))
        XCTAssertFalse(lease!.update(connected: true, enabled: false))
        XCTAssertEqual(power.created, 0)
        XCTAssertTrue(lease!.update(connected: true, enabled: true))
        XCTAssertTrue(lease!.update(connected: true, enabled: true))
        XCTAssertEqual(power.created, 1, "Repeated status refreshes must not leak assertions")
        XCTAssertFalse(lease!.update(connected: false, enabled: true))
        XCTAssertEqual(power.released, [1], "Stop, Disconnect and lost connection release")
        XCTAssertTrue(lease!.update(connected: true, enabled: true))
        XCTAssertFalse(lease!.update(connected: true, enabled: false))
        XCTAssertEqual(power.released, [1, 2], "Turning the setting off releases")
        XCTAssertTrue(lease!.update(connected: true, enabled: true))
        lease = nil
        XCTAssertEqual(power.released, [1, 2, 3], "Quit releases a held assertion")
        power.fails = true
        let failed = MacAwakeLease(power: power)
        XCTAssertFalse(failed.update(connected: true, enabled: true))
    }

    func testNativePreferencesNeverPlaceSecretsInCompanionArguments() throws {
        let args = MacControlPolicy.arguments(companion: URL(fileURLWithPath: "/app/companion.mjs"), tokenFile: URL(fileURLWithPath: "/private/token"),
            address: try ServerAddress("https://swarm.example.com"), parentPID: 1, playwright: URL(fileURLWithPath: "/app/mcp.js"), restarted: true, nativeCommands: true, remoteControl: false)
        XCTAssertTrue(args.contains("--native-commands"))
        XCTAssertTrue(args.contains("--no-remote-control"))
        XCTAssertTrue(args.contains("--restarted"), "Saved-grant relaunch never lifts the server's Stop latch")
        XCTAssertFalse(args.contains("--token"))
    }
    #endif

}
#endif

#if os(macOS) && !SWARM_APP_STORE
private final class FakeMacPower: MacPowerAPI {
    var created: UInt32 = 0
    var released: [UInt32] = []
    var fails = false
    func preventIdleSleep() -> UInt32? { if fails { return nil }; created += 1; return created }
    func release(_ assertion: UInt32) { released.append(assertion) }
}
#endif
