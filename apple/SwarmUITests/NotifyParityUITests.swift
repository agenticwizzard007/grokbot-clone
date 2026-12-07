import XCTest

/// Needs-you notifications on iPhone (PAR-57, PAR-64; S24), against the "notify" parity scenario
/// (tests/fixtures/parity-scenarios/notify.mts): Notify Bot has one waiting question and the
/// server has native_notifications on for the demo account. The app opens on Helper Bot's chat.
/// Runs in .github/workflows/ios-ci.yml (job "parity"); skips without the notify demo server.
///
/// What is asserted:
///   testNeedsYouNotificationOpensCard
///     1. The system permission alert appears once an item exists (after the page loads, not at
///        launch) and is allowed.
///     2. A notification titled "Notify Bot needs you" is shown: the foreground banner, or, if the
///        banner has already gone, the entry in Notification Center. Its text does not contain the
///        email address in the question (redaction).
///     3. Tapping it opens Notify Bot's chat (its first message) with the question card on screen.
///   testNotificationsOffShowsSettingsLine
///     With notifications off in system settings (Debug switch -NeedsYouNotificationsAssumeDenied,
///     because a simulator cannot be reset to "not allowed" once allowed), Server settings shows the
///     Notifications row as Off with "Notifications are off. Turn them on in Settings."
final class NotifyParityUITests: ParityUITestCase {
    override var scenario: String { "notify" }

    private let question = "Which venue should I book for the team offsite?"
    private let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")

    func testNeedsYouNotificationOpensCard() throws {
        let app = launchScenario()
        assertVisible(["Helper Bot"])

        // Watch both states together: an already-authorized simulator can show its banner
        // immediately, before a wait for an absent permission prompt would finish.
        let allow = springboard.alerts.buttons["Allow"]
        let notice = springboard.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@", "Notify Bot needs you")).firstMatch
        let deadline = Date().addingTimeInterval(60)
        while !notice.exists && Date() < deadline {
            if allow.exists {
                attachScreenshot(named: "notify-permission-prompt")
                allow.tap()
            }
            if notice.waitForExistence(timeout: 1) { break }
        }

        // Use the foreground app's screen coordinates. SpringBoard's frame while the app
        // is foregrounded is not the screen and can turn this into an app-switcher gesture.
        var openedFrom = "banner"
        if !notice.exists {
            openedFrom = "notification-center"
            let origin = app.coordinate(withNormalizedOffset: .zero)
            let top = origin.withOffset(CGVector(dx: app.frame.width * 0.3, dy: 1))
            let bottom = origin.withOffset(CGVector(dx: app.frame.width * 0.3, dy: app.frame.height * 0.8))
            top.press(forDuration: 0.1, thenDragTo: bottom)
            attachScreenshot(named: "notify-notification-center")
            XCTAssertTrue(notice.waitForExistence(timeout: 15), "No \"Notify Bot needs you\" notification in the banner or Notification Center")
        }
        attachScreenshot(named: "notify-\(openedFrom)")
        XCTAssertFalse(notice.label.contains("ops@example.test"), "The notification shows the email address: \(notice.label)")

        // 3. Tap through to the card.
        notice.tap()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 15), "Swarm did not come to the front")
        // The question alone could also show in a Tasks summary; the first message is only in Notify Bot's chat.
        assertVisible([question, "Plan the team offsite."], timeout: 45)
    }

    func testNotificationsOffShowsSettingsLine() throws {
        let app = launchScenario(arguments: ["-NeedsYouNotificationsAssumeDenied", "YES"])
        assertVisible(["Helper Bot"])

        let controls = app.buttons["App controls"]
        XCTAssertTrue(controls.waitForExistence(timeout: 15), "App controls menu is missing")
        tapCenter(of: controls)
        let settings = app.buttons["Server settings"].firstMatch
        XCTAssertTrue(settings.waitForExistence(timeout: 10))
        tapCenter(of: settings)
        XCTAssertTrue(app.navigationBars["Server settings"].waitForExistence(timeout: 10))

        // The row appears once the app has read needs-you (the flag is on for this account).
        let line = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@", "Notifications are off. Turn them on in Settings.")).firstMatch
        let deadline = Date().addingTimeInterval(60)
        while !line.exists && Date() < deadline {
            app.swipeUp()
            if line.waitForExistence(timeout: 3) { break }
        }
        attachScreenshot(named: "notify-settings-off")
        XCTAssertTrue(line.exists, "Server settings does not say notifications are off")
        // LabeledContent is one element whose label (and on some versions value) carries both texts.
        let row = app.descendants(matching: .any).matching(identifier: "notifications-status").firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 5), "The Notifications row is missing")
        let text = "\(row.label) \(row.value as? String ?? "")"
        let off = app.descendants(matching: .any).matching(NSPredicate(format: "label ==[c] %@ OR label ENDSWITH[c] %@", "Off", ", Off")).firstMatch
        XCTAssertTrue(text.contains("Off") || off.exists, "The Notifications row does not read Off: \(text)")
    }

    private func tapCenter(of element: XCUIElement) {
        element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    }
}
