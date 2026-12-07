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
        XCTAssertTrue(app.buttons["Computers"].waitForExistence(timeout: 10), "Computers menu entry is missing")
        XCTAssertTrue(app.buttons["Your Mac"].exists, "Your Mac entry must remain available")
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
        let toolChat = environment["SWARM_SCREENSHOT_TOOL_CHAT"] ?? "bot/research"
        let folder = environment["SWARM_SCREENSHOT_DIR"].map { URL(fileURLWithPath: $0, isDirectory: true) }
        let device = environment["SWARM_SCREENSHOT_DEVICE"] ?? "iphone"
        // With SWARM_SCREENSHOT_NATIVE=1 the CI job runs a watcher that captures the simulator's
        // framebuffer with `simctl io screenshot` (exact App Store sizes) when asked through a
        // request file in the screenshot folder. Otherwise XCUIScreen is used.
        let native = environment["SWARM_SCREENSHOT_NATIVE"] == "1"
        if let folder { try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true) }

        struct Screen { let name: String; let route: String?; let signedOut: Bool; let expected: String; var openRunLog = false }
        let screens = [
            Screen(name: "01-sign-in", route: nil, signedOut: true, expected: "Continue with"),
            Screen(name: "02-chat-home", route: chat, signedOut: false, expected: "Message Coordinator"),
            Screen(name: "03-chat-tool-call", route: toolChat, signedOut: false, expected: "Run log", openRunLog: true),
            Screen(name: "04-bots", route: "bots", signedOut: false, expected: "Operations"),
            Screen(name: "05-jobs", route: "tasks", signedOut: false, expected: "Tasks"),
            Screen(name: "06-computer", route: "settings/computer", signedOut: false, expected: "Computer"),
            Screen(name: "07-connected-apps", route: "settings/apps", signedOut: false, expected: "Connected apps"),
            Screen(name: "08-settings", route: "settings", signedOut: false, expected: "Alex Demo"),
            Screen(name: "09-usage", route: "settings/usage", signedOut: false, expected: "Usage"),
        ]
        var missing: [String] = []
        // Warm-up, not captured: on a freshly booted simulator WebKit's content and GPU processes can take about
        // 30 seconds to start (seen in CI), which would eat the first screen's wait. Start them once, signed out
        // (this also clears website data), then terminate so every capture below starts from a clean launch.
        let warmUp = XCUIApplication()
        warmUp.launchArguments += ["-serverAddress", server, "-SwarmUITestSignedOut", "YES"]
        warmUp.launch()
        _ = warmUp.webViews.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@", "Continue with")).firstMatch.waitForExistence(timeout: 80)
        warmUp.terminate()
        for screen in screens {
            let name = screen.name
            let app = XCUIApplication()
            app.launchArguments += ["-serverAddress", server]
            if screen.signedOut { app.launchArguments += ["-SwarmUITestSignedOut", "YES"] } else { app.launchArguments += ["-SwarmUITestSession", session] }
            if let route = screen.route { app.launchArguments += ["-SwarmUITestFragment", route] }
            app.launch()
            XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30))
            let web = app.webViews.descendants(matching: .any)
            let text = web.matching(NSPredicate(format: "label CONTAINS[c] %@", screen.expected)).firstMatch
            if !text.waitForExistence(timeout: 40) { missing.append("\(name): \(screen.expected)") }
            if screen.openRunLog {
                // Open the run log so the tool steps (web search, browser, shell) are visible.
                let runLog = app.webViews.buttons.matching(NSPredicate(format: "label CONTAINS[c] %@", "Run log")).firstMatch
                if runLog.waitForExistence(timeout: 10) { tapCenter(of: runLog) }
                if !web.matching(NSPredicate(format: "label CONTAINS[c] %@", "Searching the web")).firstMatch.waitForExistence(timeout: 10) {
                    missing.append("\(name): open run log")
                }
            }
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
            if let folder {
                let file = folder.appendingPathComponent("\(device)-\(name).png")
                if native {
                    let request = folder.appendingPathComponent(".request-\(device)-\(name)")
                    let done = folder.appendingPathComponent(".done-\(device)-\(name)")
                    try Data().write(to: request)
                    let deadline = Date().addingTimeInterval(60)
                    while !FileManager.default.fileExists(atPath: done.path) && Date() < deadline { Thread.sleep(forTimeInterval: 0.25) }
                    if !FileManager.default.fileExists(atPath: file.path) { missing.append("\(name): native capture") }
                } else {
                    try screenshot.pngRepresentation.write(to: file)
                }
            }
            app.terminate()
        }
        missing += try capturePhoneMacControl(server: server, session: session, folder: folder, device: device)
        XCTAssertTrue(missing.isEmpty, "Screens without their expected text: \(missing.joined(separator: ", "))")
    }

    /// Phone control of the Mac (docs/phone-mac-control.md), outside the App Store set: the "Link a Mac" menu item,
    /// the Link another computer page, the camera scanner, an so.swarms.app://link link, and Your Mac.
    /// Saved under phone-mac-control/ so the App Store screenshot count is unchanged.
    private func capturePhoneMacControl(server: String, session: String, folder: URL?, device: String) throws -> [String] {
        var missing: [String] = []
        let out = folder?.appendingPathComponent("phone-mac-control", isDirectory: true)
        if let out { try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true) }
        func launch(route: String? = nil) -> XCUIApplication {
            let app = XCUIApplication()
            app.launchArguments += ["-serverAddress", server, "-SwarmUITestSession", session]
            if let route { app.launchArguments += ["-SwarmUITestFragment", route] }
            app.launch()
            XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30))
            return app
        }
        func expect(_ app: XCUIApplication, _ text: String, _ name: String) {
            let found = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@", text)).firstMatch
            if !found.waitForExistence(timeout: 40) { missing.append("\(name): \(text)") }
            Thread.sleep(forTimeInterval: 2)
            let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            attachment.name = "\(device)-\(name)"
            attachment.lifetime = .keepAlways
            add(attachment)
            if let out { try? XCUIScreen.main.screenshot().pngRepresentation.write(to: out.appendingPathComponent("\(device)-\(name).png")) }
        }

        // The app menu's "Link a Mac" opens Link another computer, with the native scanner offered.
        var app = launch(route: "bots")
        let controls = app.buttons["App controls"]
        if controls.waitForExistence(timeout: 30) {
            tapCenter(of: controls)
            let link = app.buttons["Link a Mac"].firstMatch
            if link.waitForExistence(timeout: 10) { tapCenter(of: link) } else { missing.append("menu: Link a Mac") }
            expect(app, "Link another computer", "link-1-menu")
            if !app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@", "Scan a QR code")).firstMatch.exists {
                missing.append("link page: Scan a QR code (native scanner)")
            }
            // The scanner: title, close, torch (or the camera access prompt on a simulator), and the pills.
            let scan = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@", "Scan a QR code")).firstMatch
            if scan.exists { tapCenter(of: scan) }
            expect(app, "Scan the code on your computer", "link-2-scanner")
            if !app.buttons["Enter a code"].exists || !app.buttons["Paste a link"].exists || !app.buttons["Close"].exists { missing.append("scanner: pills or close") }
            let enter = app.buttons["Enter a code"].firstMatch
            if enter.exists { tapCenter(of: enter) }
            expect(app, "Code from your Mac", "link-3-enter-code")
        } else { missing.append("App controls menu") }
        app.terminate()

        // An app link opens the confirmation on this server (the token itself is never used without a confirm).
        app = launch(route: "bots")
        // Wait for the launch page first, so the app link is not replaced by the test launch's own first load.
        _ = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@", "Coordinator")).firstMatch.waitForExistence(timeout: 40)
        // Opened by the system, as when the Camera app scans the QR code or a link is tapped (XCUIApplication.open
        // relaunches the app through XCTest instead). iOS may ask "Open in Swarm?" first.
        if let url = URL(string: "so.swarms.app://link?t=sml_uitestdemotokenabcdefgh") { XCUIDevice.shared.system.open(url) }
        let confirmOpen = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Open"]
        if confirmOpen.waitForExistence(timeout: 5) { confirmOpen.tap() }
        expect(app, "Link to your Mac?", "link-4-app-link-confirm")
        app.terminate()

        // Your Mac (not linked yet in the demo account).
        app = launch(route: "settings/mac")
        expect(app, "Link this device", "mac-1-your-mac")
        app.terminate()
        return missing
    }
}
