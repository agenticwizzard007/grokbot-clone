import XCTest

/// S4 on iPhone (PAR-51, PAR-61; section 16.2 "plan limit notice"), against the "limit" parity scenario
/// (tests/fixtures/parity-scenarios/limit.mts): Scout's Claude plan is at its 5-hour limit, and a second
/// message waits for the reset. Runs in .github/workflows/ios-ci.yml (job "parity"); skips without its demo server.
///
/// testLimitNoticeShowsResetAndContinue
///   1. The notice reads "Your Claude plan has reached its 5-hour usage limit. It resets at <time>." with
///      "Continue when it resets" and "Not now"; the composer shows "Claude is paused until <time>. Your message
///      will be sent then." with "Send anyway".
///   2. Tapping "Continue when it resets" removes both buttons and adds "Scout will carry on at <time>, when your
///      Claude limit resets."
final class LimitNoticeParityUITests: ParityUITestCase {
    override var scenario: String { "limit" }

    /// The reset time as the server writes it ("11:40 AM", or "tomorrow 1:10 AM"); `.?` allows the narrow
    /// no-break space some ICU versions put before AM and PM.
    private let time = "(at |tomorrow )?[0-9]{1,2}:[0-9]{2}.?[AP]M"

    func testLimitNoticeShowsResetAndContinue() throws {
        let app = launchScenario()
        assertVisible()

        let notice = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label MATCHES %@", ".*Your Claude plan has reached its 5-hour usage limit\\. It resets \(time)\\..*")).firstMatch
        XCTAssertTrue(notice.waitForExistence(timeout: 10), "The limit notice does not say when the plan resets")
        let paused = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label MATCHES %@", ".*Claude is paused until \(time)\\..*")).firstMatch
        XCTAssertTrue(paused.waitForExistence(timeout: 10), "The composer does not say when Claude carries on")
        let carryOnButton = pageButton("Continue when it resets")
        XCTAssertTrue(carryOnButton.exists, "Continue when it resets is missing")
        XCTAssertTrue(pageButton("Not now").exists, "Not now is missing")
        XCTAssertTrue(pageButton("Send anyway").exists, "Send anyway is missing")
        attachScreenshot(named: "limit-notice")

        tapPage(carryOnButton)
        let carryOn = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label MATCHES %@", ".*Scout will carry on \(time), when your Claude limit resets\\..*")).firstMatch
        XCTAssertTrue(carryOn.waitForExistence(timeout: 20), "No \"Scout will carry on\" row after Continue when it resets")
        XCTAssertTrue(waitUntilGone(element("Continue when it resets", type: .button), timeout: 10), "Continue when it resets is still shown")
        XCTAssertFalse(element("Not now", type: .button).exists, "Not now is still shown")
        attachScreenshot(named: "limit-continued")
    }
}
