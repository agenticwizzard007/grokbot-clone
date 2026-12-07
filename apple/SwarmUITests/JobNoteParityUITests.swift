import XCTest

/// S15 on iPhone (PAR-55, PAR-61; section 16.2 "background job notes"), against the "jobs" parity scenario
/// (tests/fixtures/parity-scenarios/jobs.mts): a running background job posted a note and another job finished,
/// each followed by the Bot's reply. Runs in .github/workflows/ios-ci.yml (job "parity"); skips without its demo server.
///
/// testJobNoteAppears
///   The chat shows "Background job started: price-watch", the note "Background job "price-watch" says: Price
///   dropped to $412.", the wake on exit "Background job "build" finished (exit 0)." and the replies after them.
final class JobNoteParityUITests: ParityUITestCase {
    override var scenario: String { "jobs" }

    func testJobNoteAppears() throws {
        let app = launchScenario()
        assertVisible()
        // The reply belongs to an older row. Bring it into the viewport before asking WebKit's
        // accessibility tree for it; content-visibility may retire offscreen message text.
        app.webViews.firstMatch.swipeDown()
        assertVisible(["Background job started: price-watch", "Good news: the fare dropped to 412 dollars."], timeout: 20)
        attachScreenshot(named: "job-note")
    }
}
