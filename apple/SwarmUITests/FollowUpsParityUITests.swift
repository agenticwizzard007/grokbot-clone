import XCTest

/// S12 on iPhone (PAR-17, PAR-53, PAR-61; section 16.2 "follow-ups"), against the "waits" parity scenario
/// (tests/fixtures/parity-scenarios/waits.mts): Scout's settings list one waiting page follow-up and one fired
/// time follow-up. Runs in .github/workflows/ios-ci.yml (job "parity"); skips without its demo server.
///
/// testFollowUpsListAndCancel
///   1. Bot settings show "Follow-ups" with the waiting one ("When shop.example shows "In stock"", its reason and
///      Cancel) and the fired one ("Remind them to stretch", no Cancel).
///   2. Tapping Cancel marks it Cancelled and no Cancel is left.
final class FollowUpsParityUITests: ParityUITestCase {
    override var scenario: String { "waits" }

    func testFollowUpsListAndCancel() throws {
        launchScenario()
        assertVisible()
        assertVisible(["Remind them to stretch"], timeout: 20)
        let cancel = pageButton("Cancel follow-up: When shop.example shows \"In stock\"")
        XCTAssertTrue(cancel.waitForExistence(timeout: 10), "The waiting follow-up has no Cancel")
        XCTAssertEqual(runningApp.descendants(matching: .button).matching(NSPredicate(format: "label BEGINSWITH[c] %@", "Cancel follow-up")).count, 1,
                       "Only the waiting follow-up offers Cancel")
        attachScreenshot(named: "follow-ups-list")

        tapPage(cancel)
        XCTAssertTrue(element("Cancelled", exact: false).waitForExistence(timeout: 20), "The follow-up does not read Cancelled")
        XCTAssertTrue(waitUntilGone(element("Cancel follow-up", type: .button, exact: false), timeout: 10), "A Cancel button is still shown")
        attachScreenshot(named: "follow-ups-cancelled")
    }
}
