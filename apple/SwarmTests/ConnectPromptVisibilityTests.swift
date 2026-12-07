import XCTest

/// PAR-56: when the native "Connect a plan to start" prompt is visible, and its exact copy.
final class ConnectPromptVisibilityTests: XCTestCase {
    func testWebOwnershipNeverBecomesNativeReadinessOrAnOverlay() {
        let web = ConnectPromptStatus(json: #"{"show":true,"owner":"web"}"#)
        XCTAssertEqual(web?.owner, .web)
        XCTAssertEqual(web?.show, false)
        XCTAssertNil(ConnectPromptStatus(json: #"{"show":true,"owner":"unknown"}"#))
        XCTAssertEqual(ConnectPromptStatus(json: #"{"show":true}"#)?.owner, .native)
    }

    private let server = try! ServerAddress("https://swarm.example.com")
    private let chat = URL(string: "https://swarm.example.com/#bot/planner")!

    func testShownOnlyWhenTheServerSaysThereIsNoPlan() {
        let noPlan = ConnectPromptStatus(show: true)
        let plan = ConnectPromptStatus(show: false)
        XCTAssertTrue(ConnectPromptVisibility.visible(status: noPlan, page: chat, server: server))
        XCTAssertFalse(ConnectPromptVisibility.visible(status: plan, page: chat, server: server))
        // No answer yet, an older server without the route, or a signed out page: hidden.
        XCTAssertFalse(ConnectPromptVisibility.visible(status: nil, page: chat, server: server))
    }

    func testHiddenOffTheServerOnTheReconnectScreenAndWithoutAPage() {
        let noPlan = ConnectPromptStatus(show: true)
        XCTAssertFalse(ConnectPromptVisibility.visible(status: noPlan, page: URL(string: "https://other.example.com/#bot/planner")!, server: server))
        XCTAssertFalse(ConnectPromptVisibility.visible(status: noPlan, page: chat, server: server, failure: true))
        XCTAssertFalse(ConnectPromptVisibility.visible(status: noPlan, page: nil, server: server))
        XCTAssertFalse(ConnectPromptVisibility.visible(status: noPlan, page: chat, server: nil))
    }

    func testHiddenWhereTheWayToConnectIsAlreadyOpen() {
        let noPlan = ConnectPromptStatus(show: true)
        for page in ["https://swarm.example.com/#settings/subscriptions", "https://swarm.example.com/#settings", "https://swarm.example.com/#settings/keys",
                     "https://swarm.example.com/link", "https://swarm.example.com/link#enter", "https://swarm.example.com/#first-run",
                     "https://swarm.example.com/settings"] {
            XCTAssertFalse(ConnectPromptVisibility.visible(status: noPlan, page: URL(string: page)!, server: server), page)
        }
        for page in ["https://swarm.example.com/", "https://swarm.example.com/#bots", "https://swarm.example.com/#bot/planner/settings/general"] {
            XCTAssertTrue(ConnectPromptVisibility.visible(status: noPlan, page: URL(string: page)!, server: server), page)
        }
    }

    func testTheServerAnswerIsParsedStrictly() {
        XCTAssertEqual(ConnectPromptStatus(json: #"{"show":true,"mode":"on","access":"none","recheckSeconds":30}"#), ConnectPromptStatus(show: true, recheck: 30))
        XCTAssertEqual(ConnectPromptStatus(json: #"{"show":false,"mode":"off","recheckSeconds":30}"#), ConnectPromptStatus(show: false))
        XCTAssertEqual(ConnectPromptStatus(json: #"{"show":true}"#)?.recheck, 30)
        XCTAssertEqual(ConnectPromptStatus(json: #"{"show":true,"recheckSeconds":1}"#)?.recheck, 10)
        XCTAssertEqual(ConnectPromptStatus(json: #"{"show":true,"recheckSeconds":99999}"#)?.recheck, 300)
        for text in [nil, "", "null", "[]", #"{"show":"yes"}"#, #"{"error":"unauthenticated"}"#, "<html>"] {
            XCTAssertNil(ConnectPromptStatus(json: text), text ?? "nil")
        }
    }

    func testRechecksOnLoadForegroundLeavingSettingsAndEveryThirtySecondsWhileVisible() {
        XCTAssertEqual(ConnectPromptVisibility.defaultRecheck, 30)
        XCTAssertTrue(ConnectPromptVisibility.shouldCheck(.pageLoaded))
        XCTAssertTrue(ConnectPromptVisibility.shouldCheck(.foreground))
        XCTAssertTrue(ConnectPromptVisibility.shouldCheck(.timer(visible: true)))
        XCTAssertFalse(ConnectPromptVisibility.shouldCheck(.timer(visible: false)))
        let settings = URL(string: "https://swarm.example.com/#settings/subscriptions")!
        XCTAssertTrue(ConnectPromptVisibility.shouldCheck(.leftConnectRoute(from: settings, to: chat)))
        XCTAssertFalse(ConnectPromptVisibility.shouldCheck(.leftConnectRoute(from: chat, to: settings)))
        XCTAssertFalse(ConnectPromptVisibility.shouldCheck(.leftConnectRoute(from: chat, to: URL(string: "https://swarm.example.com/#bots")!)))
        XCTAssertFalse(ConnectPromptVisibility.shouldCheck(.leftConnectRoute(from: nil, to: chat)))
    }

    func testLogInToCloudOpensModelsAndAccessOnThisServer() {
        XCTAssertEqual(ConnectPromptVisibility.settingsTarget(server: server)?.absoluteString, "https://swarm.example.com/#settings/subscriptions")
        XCTAssertEqual(ConnectPromptVisibility.provider("claude"), "claude")
        XCTAssertEqual(ConnectPromptVisibility.provider("codex"), "codex")
        XCTAssertNil(ConnectPromptVisibility.provider("openrouter"))
    }

    func testCopyIsExact() {
        XCTAssertEqual(ConnectPromptCopy.title, "Connect a plan to start")
        XCTAssertEqual(ConnectPromptCopy.Phone.body, "Swarm runs on your Claude or Codex plan. Link a Mac that has it, or sign in with Swarm cloud.")
        XCTAssertEqual(ConnectPromptCopy.Phone.primary, "Link a Mac")
        XCTAssertEqual(ConnectPromptCopy.Phone.secondary, "Log in to cloud")
        XCTAssertEqual(ConnectPromptCopy.Mac.body, "Sign in to Claude or Codex on this Mac to use your plan.")
        XCTAssertEqual(ConnectPromptCopy.Mac.primary, "Sign in to Claude")
        XCTAssertEqual(ConnectPromptCopy.Mac.secondary, "Sign in to Codex")
        for text in [ConnectPromptCopy.title, ConnectPromptCopy.Phone.body, ConnectPromptCopy.Mac.body] {
            XCTAssertNil(text.rangeOfCharacter(from: CharacterSet(charactersIn: "\u{2013}\u{2014}")), text)
        }
    }
}
