#if os(iOS)
import XCTest

final class MacLinkTests: XCTestCase {
    private let server = try! ServerAddress("https://swarm.example.com")
    private let token = "sml_AbCdEfGhIjKlMnOpQrStUvWx-_12"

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
}
#endif
