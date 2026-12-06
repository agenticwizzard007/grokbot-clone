import XCTest

/// S16 on iPhone (PAR-59, PAR-61; section 16.2 "per-Bot plan choice"), against the "plan" parity scenario
/// (tests/fixtures/parity-scenarios/plan.mts): Scout runs on the account's Claude plan, which is signed out on the
/// demo server. Runs in .github/workflows/ios-ci.yml (job "parity"); skips without its demo server.
///
/// testPerBotPlanChoice
///   1. Bot settings show "Runs on" with Account default (Claude plan), Codex plan and API (OpenRouter), the model
///      line, and the blocked copy with "Sign in" and "Switch AI".
///   2. Switch AI, then API (OpenRouter): the choice is selected and the blocked copy goes away.
///   3. Account default (Claude plan) again: the blocked copy comes back.
final class PerBotPlanParityUITests: ParityUITestCase {
    override var scenario: String { "plan" }

    private let blocked = "Scout runs on your Claude plan, which is signed out."

    func testPerBotPlanChoice() throws {
        launchScenario()
        assertVisible()
        XCTAssertTrue(pageButton("Sign in").exists, "Sign in is missing")
        attachScreenshot(named: "plan-blocked")

        tapPage(pageButton("Switch AI"))
        let api = choice("API (OpenRouter)")
        tapPage(api)
        XCTAssertTrue(waitUntilGone(element(blocked, exact: false), timeout: 20), "The blocked copy stayed after choosing API (OpenRouter)")
        XCTAssertEqual(savedBilling(), "api", "The server did not save API (OpenRouter) for Scout")
        assertVisible(["Model:"], timeout: 10)
        attachScreenshot(named: "plan-api-chosen")

        tapPage(choice("Account default (Claude plan)"))
        XCTAssertTrue(element(blocked, exact: false).waitForExistence(timeout: 20), "The blocked copy did not come back on the account default")
        XCTAssertNil(savedBilling(), "Scout did not go back to the account default")
        attachScreenshot(named: "plan-account-default")
    }

    /// The "Runs on" choices are radios (role="radio"); WebKit may expose them as radio buttons or buttons.
    private func choice(_ label: String) -> XCUIElement {
        let radio = element(label, type: .radioButton)
        return radio.waitForExistence(timeout: 5) ? radio : pageButton(label)
    }

    /// Scout's saved choice on the demo server ("plan_claude", "plan_codex", "api", or nil for the account default).
    private func savedBilling() -> String? {
        guard let bots = demoJSON("/api/bots")?["bots"] as? [[String: Any]], let id = bots.first?["id"] as? String,
              let view = demoJSON("/api/bots/\(id)/binding") else { XCTFail("Could not read Scout's binding"); return "unreadable" }
        return view["billing"] as? String
    }
}
