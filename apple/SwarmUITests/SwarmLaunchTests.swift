import XCTest

/// Smoke tests for the iPhone shell. They never contact the hosted Swarm service:
/// the launch test points the Debug app at a closed localhost port (reconnect screen)
/// or at the local demo server from scripts/apple-screenshot-server.mjs (sign-in screen).
final class SwarmLaunchTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    private var environment: [String: String] { ProcessInfo.processInfo.environment }

    func testLaunchShowsSignInOrReconnectWithoutCrashing() throws {
        let app = XCUIApplication()
        // Set from CI with TEST_RUNNER_SWARM_UITEST_SERVER. Nothing listens on 59999 on the runner
        // (WebKit refuses well known ports such as 9 before connecting).
        let server = environment["SWARM_UITEST_SERVER"] ?? "http://127.0.0.1:59999"
        app.launchArguments += ["-serverAddress", server, "-SwarmUITestSignedOut", "YES"]
        app.launch()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30), "Swarm did not reach the foreground")

        let reconnect = app.staticTexts.matching(NSPredicate(format: "label CONTAINS[c] %@", "reconnect")).firstMatch
        let signIn = app.webViews.descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS[c] %@ OR label CONTAINS[c] %@ OR label CONTAINS[c] %@", "Continue with", "Sign in", "Welcome")).firstMatch
        let deadline = Date().addingTimeInterval(45)
        while Date() < deadline && !reconnect.exists && !signIn.exists { Thread.sleep(forTimeInterval: 0.5) }
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "launch"
        shot.lifetime = .keepAlways
        add(shot)
        XCTAssertTrue(reconnect.exists || signIn.exists, "Neither the sign-in screen nor the reconnect screen appeared")
        if reconnect.exists {
            XCTAssertTrue(app.buttons["Try again"].exists)
        }

        // The native controls open and the settings sheet shows the version and build.
        let controls = app.buttons["App controls"]
        XCTAssertTrue(controls.waitForExistence(timeout: 10), "App controls menu is missing")
        // SwiftUI toolbar items can fail XCUITest's scroll to visible step on iOS 18, so tap by position.
        tapCenter(of: controls)
        let settings = app.buttons["Server settings"].firstMatch
        XCTAssertTrue(settings.waitForExistence(timeout: 10))
        tapCenter(of: settings)
        XCTAssertTrue(app.navigationBars["Server settings"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Version"].waitForExistence(timeout: 5) || app.otherElements["app-version"].exists)
        tapCenter(of: app.buttons["Cancel"].firstMatch)
        XCTAssertEqual(app.state, .runningForeground, "Swarm stopped running")
    }

    private func tapCenter(of element: XCUIElement) {
        element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    }

    /// App Store screenshots of the main screens, signed in to the seeded demo account on
    /// the local demo server. Runs only when CI provides the demo server, otherwise skips.
    func testCaptureScreenshots() throws {
        guard let server = environment["SWARM_SCREENSHOT_SERVER"], let session = environment["SWARM_SCREENSHOT_SESSION"] else {
            throw XCTSkip("Set TEST_RUNNER_SWARM_SCREENSHOT_SERVER and TEST_RUNNER_SWARM_SCREENSHOT_SESSION to capture screenshots")
        }
        let chat = environment["SWARM_SCREENSHOT_CHAT"] ?? "bot/coordinator"
        let folder = environment["SWARM_SCREENSHOT_DIR"].map { URL(fileURLWithPath: $0, isDirectory: true) }
        let device = environment["SWARM_SCREENSHOT_DEVICE"] ?? "iphone"
        if let folder { try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true) }

        // (file name, hash route, signed out, text expected on the page)
        let screens: [(String, String?, Bool, String)] = [
            ("01-sign-in", nil, true, "Continue with"),
            ("02-chat-home", "", false, "Coordinator"),
            ("03-chat-tool-call", chat, false, "Thursday"),
            ("04-bots", "bots", false, "Research"),
            ("05-jobs", "tasks", false, "Tasks"),
            ("06-computer", "settings/computer", false, "Computer"),
            ("07-connected-apps", "settings/apps", false, "Connected apps"),
            ("08-settings", "settings", false, "Alex Demo"),
            ("09-usage", "settings/usage", false, "Usage"),
        ]
        var missing: [String] = []
        for (name, route, signedOut, expected) in screens {
            let app = XCUIApplication()
            app.launchArguments += ["-serverAddress", server]
            if signedOut { app.launchArguments += ["-SwarmUITestSignedOut", "YES"] } else { app.launchArguments += ["-SwarmUITestSession", session] }
            if let route { app.launchArguments += ["-SwarmUITestFragment", route] }
            app.launch()
            XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30))
            let text = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@", expected)).firstMatch
            if !text.waitForExistence(timeout: 40) { missing.append("\(name): \(expected)") }
            // Let fonts, images and entrance transitions settle.
            let spinner = app.activityIndicators.firstMatch
            let settle = Date().addingTimeInterval(15)
            while spinner.exists && Date() < settle { Thread.sleep(forTimeInterval: 0.5) }
            Thread.sleep(forTimeInterval: 3)
            let screenshot = XCUIScreen.main.screenshot()
            let attachment = XCTAttachment(screenshot: screenshot)
            attachment.name = "\(device)-\(name)"
            attachment.lifetime = .keepAlways
            add(attachment)
            if let folder { try screenshot.pngRepresentation.write(to: folder.appendingPathComponent("\(device)-\(name).png")) }
            app.terminate()
        }
        XCTAssertTrue(missing.isEmpty, "Screens without their expected text: \(missing.joined(separator: ", "))")
    }
}
