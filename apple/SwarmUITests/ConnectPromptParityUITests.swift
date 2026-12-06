import XCTest

/// PAR-56: the native "Connect a plan to start" prompt on iPhone (apple/Swarm/ConnectPromptView.swift).
/// Scenarios tests/fixtures/parity-scenarios/connect.mts (no plan) and connect-plan.mts (with a plan),
/// both with native_connect_prompt on for the demo account. The web page underneath shows its own
/// connect prompt with similar words, so these tests find the native card by its accessibility
/// identifiers, never by text alone. Runs in .github/workflows/ios-ci.yml (job "parity").
enum ConnectPromptElements {
    static func card(in app: XCUIApplication) -> XCUIElement { app.descendants(matching: .any)["connect-prompt"] }

    /// True when the card is not on screen for the whole of `duration` (checked every half second).
    static func staysAbsent(_ element: XCUIElement, for duration: TimeInterval) -> Bool {
        let deadline = Date().addingTimeInterval(duration)
        while Date() < deadline {
            if element.exists { return false }
            RunLoop.current.run(until: Date().addingTimeInterval(0.5))
        }
        return !element.exists
    }

    /// True once the element is gone (within `timeout`).
    static func disappears(_ element: XCUIElement, within timeout: TimeInterval) -> Bool {
        let gone = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: element)
        return XCTWaiter().wait(for: [gone], timeout: timeout) == .completed
    }

    /// Sends the app to the background and back, which makes the prompt check the server again.
    static func backgroundAndReturn(_ app: XCUIApplication) {
        XCUIDevice.shared.press(.home)
        _ = XCUIApplication(bundleIdentifier: "com.apple.springboard").wait(for: .runningForeground, timeout: 10)
        app.activate()
        _ = app.wait(for: .runningForeground, timeout: 20)
    }
}

final class ConnectPromptParityUITests: ParityUITestCase {
    override var scenario: String { "connect" }

    /// No plan: the prompt is present with the exact copy and both buttons, stays after a return to the
    /// foreground, and steps aside on Settings, Models & access ("Log in to cloud").
    func testConnectPromptWithoutPlan() throws {
        let app = launchScenario()
        assertVisible(["Planner"])
        let card = ConnectPromptElements.card(in: app)
        XCTAssertTrue(card.waitForExistence(timeout: 60), "The connect prompt did not appear for an account without a plan")
        XCTAssertEqual(app.staticTexts["connect-prompt-title"].label, "Connect a plan to start")
        XCTAssertEqual(app.staticTexts["connect-prompt-body"].label, "Swarm runs on your Claude or Codex plan. Link a Mac that has it, or sign in with Swarm cloud.")
        let link = app.buttons["connect-prompt-primary"], cloud = app.buttons["connect-prompt-secondary"]
        XCTAssertEqual(link.label, "Link a Mac")
        XCTAssertEqual(cloud.label, "Log in to cloud")
        XCTAssertTrue(link.isHittable && cloud.isHittable)
        attachScreenshot(named: "connect-prompt-visible")

        ConnectPromptElements.backgroundAndReturn(app)
        XCTAssertTrue(card.waitForExistence(timeout: 30), "The connect prompt went away after returning to the foreground without a plan")

        // Link a Mac opens the existing link flow (the scanner, with Enter a code and Paste a link).
        link.tap()
        XCTAssertTrue(app.buttons["Enter a code"].waitForExistence(timeout: 15), "Link a Mac did not open the link flow")
        XCTAssertTrue(app.buttons["Paste a link"].exists)
        attachScreenshot(named: "connect-prompt-link-a-mac")
        app.buttons["Close"].tap()
        XCTAssertTrue(card.waitForExistence(timeout: 15))

        cloud.tap()
        XCTAssertTrue(ConnectPromptElements.disappears(card, within: 15), "The connect prompt stayed over Settings")
        assertVisible(["Models & access"], timeout: 30)
    }
}

final class ConnectPromptWithPlanParityUITests: ParityUITestCase {
    override var scenario: String { "connect-plan" }

    /// With a plan: the chat loads and the prompt never appears, before or after a return to the foreground.
    func testConnectPromptAbsentWithPlan() throws {
        let app = launchScenario()
        assertVisible(["Your week is planned on your Claude plan."])
        let card = ConnectPromptElements.card(in: app)
        XCTAssertTrue(ConnectPromptElements.staysAbsent(card, for: 8), "The connect prompt appeared for an account with a plan")
        ConnectPromptElements.backgroundAndReturn(app)
        XCTAssertTrue(ConnectPromptElements.staysAbsent(card, for: 5), "The connect prompt appeared after returning to the foreground with a plan")
        attachScreenshot(named: "connect-prompt-absent")
    }
}
