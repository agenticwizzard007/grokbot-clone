import XCTest

/// S7 on iPhone (PAR-54, PAR-61; section 16.2 "run strip and run view"), against the "strip" parity scenario
/// (tests/fixtures/parity-scenarios/strip.mts): the Morning brief routine has a week of outcomes and a run in
/// progress. Runs in .github/workflows/ios-ci.yml (job "parity"); skips without its demo server.
///
/// testRunStripAndRunView
///   1. The Routines tab shows Morning brief with 7 outcome dots, "3 of 7 ran this week" and "Next: <day> <time>".
///   2. Tapping the undelivered run's dot reveals "Failed: couldn't deliver the report" (touch has no hover); a
///      second tap hides it.
///   3. History (the run view) lists the running run as "Running for <n> min, last step <age> ago: Reading Gmail:
///      unread from this week" and the undelivered run.
final class RunStripParityUITests: ParityUITestCase {
    override var scenario: String { "strip" }

    private let step = "Reading Gmail: unread from this week"
    private let undelivered = "Failed: couldn't deliver the report"

    func testRunStripAndRunView() throws {
        let app = launchScenario()
        assertVisible()

        // The dots are toggle buttons (aria-pressed), which WebKit exposes as switches, named by their outcome,
        // oldest first, inside the strip's list.
        let strip = element("Last 7 outcomes for Morning brief, oldest first")
        XCTAssertTrue(strip.waitForExistence(timeout: 20), "The run strip is missing")
        let outcomes = ["Ran", "Quiet: nothing new", undelivered, "Missed: Swarm was offline", "Failed: gmail returned 503",
                        "Skipped: its previous run is still going", "Ran"]
        let dots = { strip.switches.count > 0 ? strip.switches : strip.buttons }
        XCTAssertTrue(eventually(timeout: 10) { dots().count == outcomes.count }, "The strip has \(dots().count) dots, expected 7")
        XCTAssertEqual((0..<dots().count).map { dots().element(boundBy: $0).label }, outcomes, "The dots do not read the week's outcomes, oldest first")
        attachScreenshot(named: "run-strip")

        // Touch: a tap reveals the outcome as text beside the dots; a second tap hides it.
        let failed = dots().element(boundBy: 2)
        tapPage(failed)
        XCTAssertTrue(element(undelivered, type: .staticText).waitForExistence(timeout: 10), "Tapping a dot did not reveal its outcome")
        XCTAssertEqual(failed.value as? String ?? (failed.value as? NSNumber)?.stringValue, "1", "The tapped dot is not pressed")
        attachScreenshot(named: "run-strip-dot-revealed")
        tapPage(failed)
        XCTAssertTrue(waitUntilGone(element(undelivered, type: .staticText), timeout: 10), "A second tap did not hide the outcome")

        // The run view.
        tapPage(pageButton("History"))
        let running = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label MATCHES %@", ".*Running for [0-9]+ min, last step [0-9]+ (sec|min|hr) ago: \(step).*")).firstMatch
        if !running.waitForExistence(timeout: 20) {
            // Some WebKit versions split the line at the colon; the parts must still be there.
            XCTAssertTrue(element("Running for", exact: false).exists && element(step, exact: false).exists,
                          "History has no \"Running for <n> min, last step <age> ago: \(step)\" row")
        }
        reveal(element(step, exact: false))
        attachScreenshot(named: "run-view-running")
        let rows = app.descendants(matching: .staticText).matching(NSPredicate(format: "label CONTAINS[c] %@", undelivered))
        XCTAssertTrue(eventually(timeout: 10) { rows.count >= 1 }, "History does not list the undelivered run")
        XCTAssertTrue(element("Skipped: its previous run is still going", type: .staticText, exact: false).exists, "History does not list the skipped occurrence")
    }
}
