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

    private func instance(_ pid: Int32, bundle: String? = "so.swarms.app.macos", time: TimeInterval = 1) -> ConnectReturnInstance {
        ConnectReturnInstance(processID: pid, bundleIdentifier: bundle, launchDate: Date(timeIntervalSince1970: time))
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

    func testGuardIgnoresSelfOtherBundlesAndNewerCopies() {
        let current = instance(200, time: 2)
        XCTAssertNil(ConnectReturnDuplicate.target(for: callback(), isColdStart: true, current: current,
            running: [current, instance(100, bundle: "another.app"), instance(300, time: 3)]))
        XCTAssertNil(ConnectReturnDuplicate.target(for: callback(), isColdStart: true, current: instance(200, bundle: nil), running: [instance(100)]))
    }
}
