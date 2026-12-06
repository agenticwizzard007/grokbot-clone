import XCTest

/// S18 on iPhone (PAR-52, PAR-61; section 16.2 "steer and queue"), against the "steer-touch" parity scenario
/// (tests/fixtures/parity-scenarios/steer-touch.mts): the "steer" chat (one message Steered, one Sent as a new
/// message) on an account whose Claude plan runs through a computer bridge. Runs in .github/workflows/ios-ci.yml
/// (job "parity"); skips without its demo server.
///
/// The demo server is offline, so a turn would end at once. This test plays the linked computer: it connects to the
/// demo server's /api/cli-bridge with the scenario's fixed demo pairing token, answers the status and model list
/// checks, and holds the generation open, so the turn keeps running while the composer is used. Nothing leaves the
/// machine and no real account is involved.
///
/// testSteerAndQueueOnTouch
///   1. The seeded bubbles read "Steered" and "Sent as a new message".
///   2. Sending a message starts a turn (the bridge receives the generation); the composer shows Stop.
///   3. With text typed during the turn the composer offers Queue and Steer; Return adds a new line (touch), it
///      does not send.
///   4. Steer adds the text to the running turn (a steer on the server, bubble "Queued" until the turn takes it);
///      Queue keeps the next text for after the turn (bubble "Queued"). The turn is still running.
final class SteerTouchParityUITests: ParityUITestCase {
    override var scenario: String { "steer-touch" }

    /// tests/fixtures/parity-scenarios/steer-touch.mts BRIDGE_TOKEN (demo server only).
    private let bridgeToken = "parity-steer-touch-bridge"
    private var bridge: DemoComputerBridge?

    override func tearDown() {
        bridge?.close()
        bridge = nil
        super.tearDown()
    }

    func testSteerAndQueueOnTouch() throws {
        let bridge = DemoComputerBridge(server: server, token: bridgeToken)
        self.bridge = bridge
        bridge.connect()
        XCTAssertTrue(eventually(timeout: 20) { bridge.statusAnswered }, "The demo computer bridge did not connect: \(bridge.lastError ?? "no answer")")

        let app = launchScenario()
        assertVisible(["Research", "Also compare the free tiers.", "Steered", "Sent as a new message"])

        let input = composer(in: app)
        tapPage(input)
        input.typeText("Find more pricing pages.")
        tapPage(pageButton("Send"))
        XCTAssertTrue(eventually(timeout: 60) { bridge.heldGenerations > 0 }, "The turn did not reach the computer: \(bridge.lastError ?? "no generation")")
        XCTAssertTrue(element("Stop", type: .button).waitForExistence(timeout: 30), "The composer does not offer Stop while the turn runs")
        attachScreenshot(named: "steer-running")

        // Touch: Return is a new line, and the draft stays.
        tapPage(input)
        input.typeText("Also check the docs.")
        input.typeText("\n")
        XCTAssertTrue(element("Steer", type: .button).waitForExistence(timeout: 10), "The composer does not offer Steer with text during a turn")
        XCTAssertTrue(element("Queue", type: .button).exists, "The composer does not offer Queue on touch during a turn")
        if let value = input.value as? String, !value.isEmpty {
            XCTAssertTrue(value.contains("Also check the docs."), "The draft went away after Return: \(value)")
        }
        XCTAssertEqual(newSteers(), 0, "Return sent the draft on touch")
        attachScreenshot(named: "steer-queue-offered")

        tapPage(element("Steer", type: .button))
        XCTAssertTrue(eventually(timeout: 20) { self.newSteers() == 1 }, "Steer did not reach the running turn")
        XCTAssertTrue(element("Stop", type: .button).waitForExistence(timeout: 10), "The composer was not cleared after Steer")

        tapPage(input)
        input.typeText("Then the changelog.")
        XCTAssertTrue(element("Queue", type: .button).waitForExistence(timeout: 10))
        tapPage(element("Queue", type: .button))
        XCTAssertTrue(element("Stop", type: .button).waitForExistence(timeout: 10), "The composer was not cleared after Queue")
        // B12.2: the queued message reads Queued; the steer reads Queued until the turn takes it, then Steered.
        // With the keyboard up the thread can scroll away from the newest message (the page then offers "Jump to
        // latest"), and WebKit leaves bubbles that are off screen out of the accessibility tree. So every poll first
        // closes the keyboard and returns to the newest message.
        let tag = { (label: String) in app.descendants(matching: .staticText).matching(NSPredicate(format: "label ==[c] %@", label)).count }
        let tagged = eventually(timeout: 30) {
            self.showLatest(in: app)
            return tag("Queued") >= 2 || (tag("Queued") >= 1 && tag("Steered") >= 2)
        }
        attachScreenshot(named: "steer-tags")
        XCTAssertTrue(tagged, "The steered and queued bubbles are not tagged (Queued \(tag("Queued")), Steered \(tag("Steered")))")
        assertVisible(["Also check the docs.", "Then the changelog."], timeout: 10)
        XCTAssertTrue(isRunning(), "The turn stopped")
        attachScreenshot(named: "steer-and-queue-sent")
    }

    /// Closes the keyboard (its Done button) and taps "Jump to latest" when the page shows it.
    private func showLatest(in app: XCUIApplication) {
        let done = element("Done", type: .button)
        if done.exists && done.isHittable { done.tap() }
        let jump = element("Jump to latest", type: .button)
        if jump.exists && jump.isHittable { jump.tap() }
    }

    /// The composer's text box ("Message Research").
    private func composer(in app: XCUIApplication) -> XCUIElement {
        let named = app.textViews.matching(NSPredicate(format: "label ==[c] %@ OR placeholderValue CONTAINS[c] %@", "Message Research", "Research")).firstMatch
        if named.waitForExistence(timeout: 20) { return named }
        let any = app.webViews.textViews.firstMatch
        XCTAssertTrue(any.waitForExistence(timeout: 10), "No composer text box")
        return any
    }

    private func live() -> [String: Any]? { (demoJSON("/api/bots")?["live"] as? [[String: Any]])?.first }
    private func isRunning() -> Bool { live()?["isRunning"] as? Bool ?? false }
    /// Steers sent by this test (the scenario's own two are stz_parity_*), pending or already taken by the turn.
    private func newSteers() -> Int {
        ((live()?["steers"] as? [[String: Any]]) ?? []).filter {
            !(($0["id"] as? String) ?? "stz_parity_").hasPrefix("stz_parity_") && ["pending", "applied"].contains(($0["status"] as? String) ?? "")
        }.count
    }
}

/// A stand-in for the linked computer on the local demo server (the "computer bridge" protocol of
/// server/src/cli/bridge.ts): hello with the demo pairing token, the Claude plan signed in, one model, and every
/// generation held open until `close()`. Test-only; it never connects anywhere but the demo server.
final class DemoComputerBridge {
    private let url: URL
    private let token: String
    private let lock = NSLock()
    private var task: URLSessionWebSocketTask?
    private var answered = false
    private var held = 0
    private var error: String?

    init(server: String, token: String) {
        var components = URLComponents(string: server)!
        components.scheme = components.scheme == "https" ? "wss" : "ws"
        components.path = "/api/cli-bridge"
        url = components.url!
        self.token = token
    }

    var statusAnswered: Bool { lock.lock(); defer { lock.unlock() }; return answered }
    var heldGenerations: Int { lock.lock(); defer { lock.unlock() }; return held }
    var lastError: String? { lock.lock(); defer { lock.unlock() }; return error }

    func connect() {
        let task = URLSession.shared.webSocketTask(with: url)
        self.task = task
        task.resume()
        send(["type": "hello", "version": 1, "token": token, "device": "Parity iPhone test", "nativeMcp": true,
              "noGenerationDeadline": true, "claudeLivePreview": true])
        receive()
    }

    func close() {
        task?.cancel(with: .normalClosure, reason: nil)
        task = nil
    }

    private func receive() {
        task?.receive { [weak self] result in
            guard let self else { return }
            switch result {
            case .failure(let failure):
                self.lock.lock(); self.error = failure.localizedDescription; self.lock.unlock()
            case .success(let message):
                if case .string(let text) = message, let data = text.data(using: .utf8),
                   let request = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                    self.handle(request)
                }
                self.receive()
            }
        }
    }

    private func handle(_ request: [String: Any]) {
        guard let id = request["id"] as? String, let method = request["method"] as? String else { return }
        let off: [String: Any] = ["installed": false, "authenticated": false, "subscription": false]
        switch method {
        case "status":
            send(["id": id, "type": "result", "result": ["codex": off, "claude": ["installed": true, "authenticated": true, "subscription": true]]])
            lock.lock(); answered = true; lock.unlock()
        case "catalog":
            let model: [String: Any] = ["id": "claude/default", "name": "Claude Code default", "efforts": ["low", "medium", "high"],
                                        "defaultEffort": "medium", "vision": true]
            send(["id": id, "type": "result", "result": ["models": [model], "defaultModel": "claude/default", "plan": NSNull(),
                                                       "usage": ["available": false, "checkedAt": Date().timeIntervalSince1970 * 1000, "windows": [Any]()]]])
        case "generate":
            lock.lock(); held += 1; lock.unlock()
        case "cancel":
            break
        default:
            send(["id": id, "type": "error", "error": "Not available in this test."])
        }
    }

    private func send(_ object: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: object), let text = String(data: data, encoding: .utf8) else { return }
        task?.send(.string(text)) { [weak self] failure in
            guard let self, let failure else { return }
            self.lock.lock(); self.error = failure.localizedDescription; self.lock.unlock()
        }
    }
}
