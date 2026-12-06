import XCTest

/// Base class for parity scenario UI tests (PAR-60, tests/fixtures/parity-scenarios/README.md).
///
/// CI starts `scripts/apple-screenshot-server.mjs --scenario <name>` and passes its info file to the
/// test runner as TEST_RUNNER_ variables, which reach the test as:
///   SWARM_UITEST_SERVER    http://127.0.0.1:8787
///   SWARM_UITEST_SESSION   seeded session token
///   SWARM_UITEST_SCENARIO  scenario the server was seeded with
///   SWARM_UITEST_FRAGMENT  hash route to open
///   SWARM_UITEST_EXPECT    JSON array of texts that must be visible
///
/// A feature slice subclasses this, overrides `scenario` with its scenario name and calls
/// `launchScenario()` and `assertVisible()`. Tests skip when no server is configured or when the
/// server runs a different scenario, so one CI loop over every scenario runs every subclass.
class ParityUITestCase: XCTestCase {
    /// The scenario (file name in tests/fixtures/parity-scenarios without .mts) this class needs.
    var scenario: String { "" }

    private(set) var server = ""
    private(set) var session = ""
    private(set) var fragment = ""
    private(set) var expectedTexts: [String] = []
    private(set) var app: XCUIApplication?

    override func setUpWithError() throws {
        continueAfterFailure = false
        let environment = ProcessInfo.processInfo.environment
        XCTAssertFalse(scenario.isEmpty, "\(type(of: self)) must override `scenario`")
        guard let server = environment["SWARM_UITEST_SERVER"], let session = environment["SWARM_UITEST_SESSION"], !session.isEmpty else {
            throw XCTSkip("Start scripts/apple-screenshot-server.mjs --scenario \(scenario) and set TEST_RUNNER_SWARM_UITEST_SERVER, _SESSION, _SCENARIO, _FRAGMENT and _EXPECT")
        }
        if let running = environment["SWARM_UITEST_SCENARIO"], running != scenario {
            throw XCTSkip("The demo server runs scenario \(running); \(type(of: self)) needs \(scenario)")
        }
        self.server = server
        self.session = session
        fragment = environment["SWARM_UITEST_FRAGMENT"] ?? ""
        expectedTexts = Self.texts(from: environment["SWARM_UITEST_EXPECT"] ?? "")
    }

    override func tearDown() {
        app?.terminate()
        app = nil
        super.tearDown()
    }

    /// SWARM_UITEST_EXPECT is a JSON array of strings; one text per line is accepted too.
    static func texts(from value: String) -> [String] {
        if let data = value.data(using: .utf8), let list = try? JSONSerialization.jsonObject(with: data) as? [String] { return list }
        return value.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    }

    /// Launches the Debug app signed in to the seeded demo account, on the scenario's route
    /// (or `route` when given).
    @discardableResult
    func launchScenario(route: String? = nil, arguments: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments += ["-serverAddress", server, "-SwarmUITestSession", session, "-SwarmParityScenario", scenario]
        let target = route ?? fragment
        if !target.isEmpty { app.launchArguments += ["-SwarmUITestFragment", target] }
        app.launchArguments += arguments
        self.app = app
        XCTAssertTrue(launchWithRetry(app), "Swarm did not reach the foreground after \(Self.launchAttempts) launch attempts")
        return app
    }

    /// Launch attempts per test. On a CI simulator that is still settling, XCTest can time out while
    /// launching the app ("Failed to launch ... Timed out while launching application via Xcode")
    /// before any test step runs; a later attempt then starts normally.
    static let launchAttempts = 3

    /// Launches `app`, and when a launch fails (or the app never reaches the foreground) terminates it,
    /// waits 3 seconds and tries again, up to `launchAttempts` times. A failed attempt is logged and,
    /// when a later attempt succeeds, recorded as an expected failure, so only a launch that never
    /// works fails the test.
    private func launchWithRetry(_ app: XCUIApplication) -> Bool {
        let stopOnFailure = continueAfterFailure
        continueAfterFailure = true
        defer { continueAfterFailure = stopOnFailure }
        for attempt in 1...Self.launchAttempts {
            var launched = false
            let options = XCTExpectedFailure.Options()
            options.isStrict = false
            options.issueMatcher = { $0.compactDescription.localizedCaseInsensitiveContains("launch") }
            XCTExpectFailure("Launch attempt \(attempt) of \(Self.launchAttempts) for scenario \(scenario)", options: options) {
                app.launch()
                launched = app.wait(for: .runningForeground, timeout: 30)
            }
            if launched {
                if attempt > 1 { print("ParityUITestCase: Swarm launched on attempt \(attempt) of \(Self.launchAttempts) (scenario \(scenario))") }
                return true
            }
            print("ParityUITestCase: launch attempt \(attempt) of \(Self.launchAttempts) failed (scenario \(scenario), state \(app.state.rawValue))")
            if attempt < Self.launchAttempts {
                app.terminate()
                Thread.sleep(forTimeInterval: 3)
            }
        }
        return false
    }

    /// Waits until every text (the scenario's expected texts by default) is on screen, attaches a
    /// screenshot either way, and fails listing the texts that never appeared. The first launch on a
    /// fresh simulator can take about 30 seconds to start WebKit, hence the long default.
    func assertVisible(_ texts: [String]? = nil, timeout: TimeInterval = 90, file: StaticString = #filePath, line: UInt = #line) {
        guard let app else { XCTFail("Call launchScenario() first", file: file, line: line); return }
        let wanted = texts ?? expectedTexts
        XCTAssertFalse(wanted.isEmpty, "No expected texts: set SWARM_UITEST_EXPECT or pass texts", file: file, line: line)
        let deadline = Date().addingTimeInterval(timeout)
        var missing: [String] = []
        for text in wanted {
            let element = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@", text)).firstMatch
            if !element.waitForExistence(timeout: max(2, deadline.timeIntervalSinceNow)) { missing.append(text) }
        }
        attachScreenshot(named: missing.isEmpty ? "\(scenario)-visible" : "\(scenario)-missing")
        XCTAssertTrue(missing.isEmpty, "Scenario \(scenario): not visible: \(missing.joined(separator: ", "))", file: file, line: line)
    }

    func attachScreenshot(named name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
