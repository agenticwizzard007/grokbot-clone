#if os(iOS)
import XCTest

final class MacLinkTests: XCTestCase {
    private let server = try! ServerAddress("https://swarm.example.com")
    private let token = "sml_AbCdEfGhIjKlMnOpQrStUvWx-_12"

    func testComputersEntryUsesTheConfiguredServerAndSharedRoute() throws {
        XCTAssertEqual(IOSComputerPage.destination(server: server).absoluteString, "https://swarm.example.com/#computers")
        let custom = try ServerAddress("https://other.example.com:8443")
        XCTAssertEqual(IOSComputerPage.destination(server: custom).absoluteString, "https://other.example.com:8443/#computers")
        XCTAssertTrue(IOSComputerPage.accepts(URL(string: "so.swarms.app://computers")!))
        XCTAssertTrue(IOSComputerPage.accepts(URL(string: "SO.SWARMS.APP://computers/")!))
    }

    func testComputerLinksCannotChangeServerOrAcceptOtherNativeRoutes() {
        for value in ["https://swarm.example.com/computers", "so.swarms.app://connected", "so.swarms.app://link",
                      "so.swarms.app://computers/other", "so.swarms.app://computers?server=evil.example",
                      "so.swarms.app://computers#other", "so.swarms.app://user@computers", "so.swarms.app://computers:123"] {
            XCTAssertFalse(IOSComputerPage.accepts(URL(string: value)!), value)
        }
    }

    func testViewerBootstrapIsLimitedToTheMainFrameAndConfiguredOrigin() {
        let source = IOSComputerPage.viewerSource(server: server)
        XCTAssertTrue(source.contains("window !== window.top || location.origin !== origin"))
        XCTAssertTrue(source.contains("swarm.example.com"))
        XCTAssertFalse(source.contains("new WebSocket"))
        XCTAssertFalse(source.contains("fetch("))
    }

    func testNavigationFailureAndOtherOriginsRestoreNativeChrome() {
        let page = IOSComputerPage.destination(server: server)
        XCTAssertTrue(IOSComputerPage.canPresent(page: page, server: server, loading: false, failed: false))
        XCTAssertFalse(IOSComputerPage.canPresent(page: page, server: server, loading: true, failed: false))
        XCTAssertFalse(IOSComputerPage.canPresent(page: page, server: server, loading: false, failed: true))
        XCTAssertFalse(IOSComputerPage.canPresent(page: nil, server: server, loading: false, failed: false))
        XCTAssertFalse(IOSComputerPage.canPresent(page: URL(string: "https://elsewhere.example"), server: server, loading: false, failed: false))
    }

    func testAppLinksAndServerLinksGiveTheToken() {
        XCTAssertEqual(MacLink.token(in: URL(string: "so.swarms.app://link?t=\(token)")!, server: server), token)
        XCTAssertEqual(MacLink.token(in: URL(string: "https://swarm.example.com/link#t=\(token)")!, server: server), token)
        XCTAssertEqual(MacLink.token(scanned: " https://swarm.example.com/link#t=\(token)\n", server: server), token)
        XCTAssertEqual(MacLink.token(scanned: token, server: server), token)
    }

    func testOtherServersSchemesPathsAndMalformedTokensAreRejected() {
        for text in ["https://evil.example/link#t=\(token)", "https://swarm.example.com/other#t=\(token)", "so.swarms.app://connected?t=\(token)",
                     "javascript:alert(1)", "so.swarms.app://link?t=short", "https://swarm.example.com/link#t=sml_bad%20token%20value%20here", "hello"] {
            XCTAssertNil(MacLink.token(scanned: text, server: server), text)
        }
    }

    func testThePageIsAlwaysOnTheServer() {
        XCTAssertEqual(MacLink.page(server: server, token: token)?.absoluteString, "https://swarm.example.com/link#t=\(token)")
        XCTAssertEqual(MacLink.page(server: server, step: "enter")?.absoluteString, "https://swarm.example.com/link#enter")
        XCTAssertEqual(MacLink.page(server: server, step: "paste")?.absoluteString, "https://swarm.example.com/link#paste")
        XCTAssertEqual(MacLink.page(server: server, token: "nope")?.absoluteString, "https://swarm.example.com/link")
        XCTAssertEqual(MacLink.page(server: server, step: "evil")?.absoluteString, "https://swarm.example.com/link")
    }

    func testOpeningTheLinkPageFromItselfIsARealPageLoad() {
        let now = Date(timeIntervalSince1970: 1_700_000_000)
        let target = MacLink.page(server: server, token: token)!
        // From another screen: unchanged (a different path is already a page load).
        XCTAssertEqual(MacLink.freshLoad(target, from: URL(string: "https://swarm.example.com/#bots"), now: now), target)
        XCTAssertEqual(MacLink.freshLoad(target, from: nil, now: now), target)
        // From /link itself: a one-off query, so WebKit loads the page instead of jumping to the fragment.
        XCTAssertEqual(MacLink.freshLoad(target, from: URL(string: "https://swarm.example.com/link"), now: now).absoluteString,
                       "https://swarm.example.com/link?open=1700000000000#t=\(token)")
        let enter = MacLink.page(server: server, step: "enter")!
        XCTAssertEqual(MacLink.freshLoad(enter, from: URL(string: "https://swarm.example.com/link?open=1#enter"), now: now).absoluteString,
                       "https://swarm.example.com/link?open=1700000000000#enter")
    }
}
#endif
