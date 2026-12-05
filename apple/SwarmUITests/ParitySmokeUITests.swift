import XCTest

/// The parity harness smoke (PAR-60): the "smoke" scenario's bot name and chat message render in
/// the iPhone app. Runs in .github/workflows/ios-ci.yml (job "parity"); skips without a demo server.
final class ParitySmokeUITests: ParityUITestCase {
    override var scenario: String { "smoke" }

    func testSmokeScenarioRenders() throws {
        launchScenario()
        assertVisible()
    }
}
