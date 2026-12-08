import XCTest

final class ConnectReturnTests: XCTestCase {
    private let server = try! ServerAddress("https://swarm.example.com")

    private func callback(path: String? = nil, origin: String? = nil) -> URL {
        var parts = URLComponents(string: "so.swarms.app://connected")!
        parts.queryItems = []
        if let origin { parts.queryItems?.append(URLQueryItem(name: "server", value: origin)) }
        if let path { parts.queryItems?.append(URLQueryItem(name: "to", value: path)) }
        return parts.url!
    }

    func testChatPathAndMatchingOrigin() throws {
        let handoff = try XCTUnwrap(ConnectReturn(callback(path: "/#bot/bot_123", origin: "https://SWARM.example.com:443"), server: server))
        XCTAssertEqual(handoff.path, "/#bot/bot_123")
        XCTAssertEqual(ConnectReturn.validPath("/chat/a%20b?view=messages#latest", server: server), "/chat/a%20b?view=messages#latest")
    }

    func testUntrustedPathsOnlyResume() throws {
        for path in ["https://evil.example/chat", "//evil.example", "/chat//evil", "javascript:alert(1)", "chat/bot", "/\\evil", "/chat\nnext", "/chat\u{0000}", "/%2f%2fevil", "/%5cevil", "/%0aevil", "/%252fevil"] {
            XCTAssertNil(try XCTUnwrap(ConnectReturn(callback(path: path), server: server)).path, path)
        }
    }

    func testOtherServerIsIgnoredAndCannotRouteTheSavedServer() throws {
        for origin in ["https://other.example", "http://swarm.example.com", "https://swarm.example.com:444", "https://user@swarm.example.com", "https://swarm.example.com/path", ""] {
            XCTAssertNil(try XCTUnwrap(ConnectReturn(callback(path: "/#bot/private", origin: origin), server: server)).path)
        }
        XCTAssertEqual(server.url.absoluteString, "https://swarm.example.com/")
    }

    func testMissingParametersSupportLegacyCallbacks() throws {
        XCTAssertNil(try XCTUnwrap(ConnectReturn(callback(), server: server)).path)
        XCTAssertNil(try XCTUnwrap(ConnectReturn(callback(origin: server.url.absoluteString), server: server)).path)
        XCTAssertEqual(try XCTUnwrap(ConnectReturn(callback(path: "/#bot/bot_1"), server: server)).path, "/#bot/bot_1")
    }

    func testUnrelatedAndAmbiguousLinksCannotNavigate() throws {
        for value in ["so.swarms.app://auth?code=abc", "https://connected", "so.swarms.app://connected/path", "so.swarms.app://user@connected", "so.swarms.app://connected#bot/other"] {
            XCTAssertNil(ConnectReturn(URL(string: value)!, server: server))
        }
        for query in ["to=%2F%23bot%2Fa&to=%2F%23bot%2Fb", "server=https%3A%2F%2Fswarm.example.com&server=https%3A%2F%2Fevil.example&to=%2F"] {
            XCTAssertNil(try XCTUnwrap(ConnectReturn(URL(string: "so.swarms.app://connected?\(query)")!, server: server)).path)
        }
    }

    func testAnySameOriginHTTPStatusProvesReachability() throws {
        let url = server.url.appendingPathComponent("api/version")
        for status in [200, 204, 301, 401, 404, 500, 503] {
            let response = try XCTUnwrap(HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil))
            XCTAssertTrue(SwarmLoadState.isReachable(response, server: server), "HTTP \(status)")
        }
        let foreign = try XCTUnwrap(HTTPURLResponse(url: URL(string: "https://other.example/api/version")!, statusCode: 200, httpVersion: nil, headerFields: nil))
        XCTAssertFalse(SwarmLoadState.isReachable(foreign, server: server))
        XCTAssertFalse(SwarmLoadState.isReachable(URLResponse(url: url, mimeType: nil, expectedContentLength: 0, textEncodingName: nil), server: server))
    }

    func testCommitCancelsChecksWithoutDiscardingTheQueuedChat() throws {
        var state = SwarmLoadState()
        state.pendingConnectReturn = try XCTUnwrap(ConnectReturn(callback(path: "/#bot/cold_start"), server: server))
        let attempt = state.begin()
        XCTAssertTrue(state.isChecking(attempt), "A transport failure before commit must still fail the load")
        state.cancelChecks() // didCommit
        XCTAssertFalse(state.isChecking(attempt), "A late health failure cannot cover a committed page")
        XCTAssertEqual(state.pendingConnectReturn?.path, "/#bot/cold_start", "The destination is kept until didFinish")
        state.cancelChecks() // didFinish also cancels safely
        XCTAssertFalse(state.isChecking(attempt))
        XCTAssertEqual(state.pendingConnectReturn?.path, "/#bot/cold_start")
    }

    func testFailedHandoffCannotReappearAfterRetryOrSignIn() throws {
        var state = SwarmLoadState()
        state.pendingConnectReturn = try XCTUnwrap(ConnectReturn(callback(path: "/#bot/failed_attempt"), server: server))
        let failed = state.begin()
        state.fail()
        XCTAssertNil(state.pendingConnectReturn)
        XCTAssertFalse(state.isChecking(failed))
        let retry = state.begin() // Try again and sign-in both load home.
        XCTAssertTrue(state.isChecking(retry))
        XCTAssertFalse(state.isChecking(failed))
        XCTAssertNil(state.pendingConnectReturn)
        state.cancelChecks()
        XCTAssertNil(state.pendingConnectReturn)
    }

    func testNewLoadRejectsAnOlderChecksFailure() {
        var state = SwarmLoadState()
        let old = state.begin(), current = state.begin()
        XCTAssertFalse(state.isChecking(old))
        XCTAssertTrue(state.isChecking(current))
        state.fail()
        XCTAssertFalse(state.isChecking(current))
    }

    private func instance(_ pid: Int32, bundle: String? = "so.swarms.app.macos", time: TimeInterval = 1, build: String? = "106") -> ConnectReturnInstance {
        ConnectReturnInstance(processID: pid, bundleIdentifier: bundle, launchDate: Date(timeIntervalSince1970: time), buildVersion: build)
    }

    func testColdConnectionLaunchYieldsToExistingCopy() {
        let current = instance(200, time: 2)
        XCTAssertEqual(ConnectReturnDuplicate.target(for: callback(), isColdStart: true, current: current,
            running: [current, instance(100)]), 100)
        // PID rollover does not change which process started first.
        XCTAssertEqual(ConnectReturnDuplicate.target(for: callback(), isColdStart: true, current: instance(100, time: 2),
            running: [instance(200)]), 200)
    }

    func testNormalLaunchAndWarmReturnKeepTheirWindow() {
        let current = instance(200, time: 2), running = [instance(100)]
        XCTAssertNil(ConnectReturnDuplicate.target(for: callback(), isColdStart: false, current: current, running: running))
        XCTAssertNil(ConnectReturnDuplicate.target(for: URL(string: "so.swarms.app://auth")!, isColdStart: true, current: current, running: running))
    }

    func testGuardIgnoresSelfOtherBundlesAndLaterLaunchesOfTheSameBuild() {
        let current = instance(200, time: 2)
        XCTAssertNil(ConnectReturnDuplicate.target(for: callback(), isColdStart: true, current: current,
            running: [current, instance(100, bundle: "another.app"), instance(300, time: 3)]))
        XCTAssertNil(ConnectReturnDuplicate.target(for: callback(), isColdStart: true, current: instance(200, bundle: nil), running: [instance(100)]))
    }

    func testCurrentBuildNeverYieldsToStaleBuildOne() {
        let current = instance(200, time: 2, build: "106")
        let stale = instance(100, build: "1")
        XCTAssertNil(ConnectReturnDuplicate.target(for: callback(), isColdStart: true, current: current, running: [stale]))
        XCTAssertEqual(ConnectReturnDuplicate.target(for: callback(), isColdStart: true, current: current,
            running: [stale, instance(150, build: "106")]), 150)
    }

    func testHighestBuildWinsEvenWhenItsProcessStartedLater() {
        let current = instance(200, time: 2)
        XCTAssertEqual(ConnectReturnDuplicate.target(for: callback(), isColdStart: true, current: current,
            running: [instance(100, build: "106"), instance(300, time: 3, build: "107"), instance(400, time: 4, build: "108")]), 400)
        XCTAssertEqual(ConnectReturnDuplicate.target(for: callback(), isColdStart: true, current: instance(100, build: "1"),
            running: [current]), 200)
    }

    func testUnknownOrMalformedBuildsKeepTheCurrentInstance() {
        for build in [nil, "", "unknown", "106beta", "-1", "1.2.3.4", String(repeating: "9", count: 100)] as [String?] {
            XCTAssertNil(ConnectReturnDuplicate.target(for: callback(), isColdStart: true, current: instance(200, time: 2),
                running: [instance(100, build: build)]))
            XCTAssertNil(ConnectReturnDuplicate.target(for: callback(), isColdStart: true, current: instance(200, time: 2, build: build),
                running: [instance(100)]))
        }
    }

    func testBuildComparisonIsNumericAndNormalizesMissingComponents() {
        let current = instance(200, time: 2, build: "106.0")
        XCTAssertEqual(ConnectReturnDuplicate.target(for: callback(), isColdStart: true, current: current,
            running: [instance(100, build: "99"), instance(150, build: "106.0.0")]), 150)
        XCTAssertEqual(ConnectReturnDuplicate.target(for: callback(), isColdStart: true, current: instance(200, time: 2, build: "1.9"),
            running: [instance(100, build: "1.10")]), 100)
    }

    func testOnlyInstanceNeverHandsOff() {
        let current = instance(200)
        XCTAssertNil(ConnectReturnDuplicate.target(for: callback(), isColdStart: true, current: current, running: []))
        XCTAssertNil(ConnectReturnDuplicate.target(for: callback(), isColdStart: true, current: current, running: [current]))
    }

    func testExitRequiresSuccessfulDeliveryToTheStillRunningTarget() {
        XCTAssertTrue(ConnectReturnDuplicate.canTerminate(currentPID: 200, targetPID: 100, openedPID: 100, targetIsRunning: true, errorOccurred: false))
        XCTAssertFalse(ConnectReturnDuplicate.canTerminate(currentPID: 200, targetPID: 100, openedPID: 100, targetIsRunning: false, errorOccurred: false))
        XCTAssertFalse(ConnectReturnDuplicate.canTerminate(currentPID: 200, targetPID: 100, openedPID: 100, targetIsRunning: true, errorOccurred: true))
        XCTAssertFalse(ConnectReturnDuplicate.canTerminate(currentPID: 200, targetPID: 100, openedPID: nil, targetIsRunning: true, errorOccurred: false))
        XCTAssertFalse(ConnectReturnDuplicate.canTerminate(currentPID: 200, targetPID: 100, openedPID: 300, targetIsRunning: true, errorOccurred: false))
        XCTAssertFalse(ConnectReturnDuplicate.canTerminate(currentPID: 200, targetPID: 200, openedPID: 200, targetIsRunning: true, errorOccurred: false))
    }
}
