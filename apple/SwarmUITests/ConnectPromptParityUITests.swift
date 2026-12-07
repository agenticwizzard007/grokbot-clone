import XCTest

/// Current native web views use the web model-access prompt. The native fallback must stay hidden
/// even when native_connect_prompt is on. The connect-plan demo starts a usable test computer bridge.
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

    /// One web card owns the state and the connect action, including after foreground rechecks.
    func testConnectPromptWithoutPlan() throws {
        let app = launchScenario()
        assertVisible(["Planner", "Connect a plan to start chatting"])
        let card = ConnectPromptElements.card(in: app)
        let title = app.webViews.staticTexts["Connect a plan to start chatting"]
        XCTAssertEqual(app.webViews.staticTexts.matching(identifier: "Connect a plan to start chatting").count, 1)
        XCTAssertTrue(ConnectPromptElements.staysAbsent(card, for: 3), "The native fallback overlaps the web prompt")
        attachScreenshot(named: "connect-single-web-prompt")

        ConnectPromptElements.backgroundAndReturn(app)
        XCTAssertTrue(title.waitForExistence(timeout: 30))
        XCTAssertEqual(app.webViews.staticTexts.matching(identifier: "Connect a plan to start chatting").count, 1)
        XCTAssertFalse(card.exists)
        app.webViews.links["Connect a plan"].tap()
        assertVisible(["Models & access"], timeout: 30)
        XCTAssertFalse(card.exists, "The native prompt appeared over Settings")
        attachScreenshot(named: "connect-model-settings")
    }

}

final class ConnectPromptWithPlanParityUITests: ParityUITestCase {
    override var scenario: String { "connect-plan" }

    /// With a plan: the chat loads and the prompt never appears, before or after a return to the foreground.
    func testConnectPromptAbsentWithPlan() throws {
        let app = launchScenario()
        assertVisible(["Your week is planned on your Claude plan."])
        // Wait for actual catalog readiness, not merely the absence of a card during loading.
        let ready = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "Uses your Claude")).firstMatch
        XCTAssertTrue(ready.waitForExistence(timeout: 60), "The demo plan never became usable")
        let webTitle = app.webViews.staticTexts["Connect a plan to start chatting"]
        XCTAssertFalse(webTitle.exists)
        let card = ConnectPromptElements.card(in: app)
        XCTAssertTrue(ConnectPromptElements.staysAbsent(card, for: 8), "The connect prompt appeared for an account with a plan")
        ConnectPromptElements.backgroundAndReturn(app)
        XCTAssertTrue(ConnectPromptElements.staysAbsent(card, for: 5), "The connect prompt appeared after returning to the foreground with a plan")
        XCTAssertFalse(webTitle.exists)
        attachScreenshot(named: "connect-prompt-absent")
    }
}
