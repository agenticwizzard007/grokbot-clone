import XCTest

/// Small helpers shared by the S26 capability tests (PAR-61). They only add to ParityUITestCase
/// (apple/SwarmUITests/ParityUITestCase.swift, the S23 harness); nothing there changes.
///
/// The app shows the web app in a WKWebView, so page buttons are found by their accessible name
/// (aria-label or text) and page text by its label, the way `assertVisible` finds it.
extension ParityUITestCase {
    /// The running app (fails the test when `launchScenario()` has not run).
    var runningApp: XCUIApplication {
        guard let app else { XCTFail("Call launchScenario() first"); return XCUIApplication() }
        return app
    }

    /// The first element of `type` whose label equals `label` (or contains it, with `exact: false`).
    func element(_ label: String, type: XCUIElement.ElementType = .any, exact: Bool = true) -> XCUIElement {
        let format = exact ? "label ==[c] %@" : "label CONTAINS[c] %@"
        return runningApp.descendants(matching: type).matching(NSPredicate(format: format, label)).firstMatch
    }

    /// A page button by its accessible name. Falls back to any element with that label, because
    /// WebKit exposes some controls (a `<summary>`, a styled radio) with other element types.
    func pageButton(_ label: String) -> XCUIElement {
        let button = element(label, type: .button)
        return button.exists ? button : element(label)
    }

    /// True once `element` is gone (within `timeout`).
    func waitUntilGone(_ element: XCUIElement, timeout: TimeInterval) -> Bool {
        let gone = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: element)
        return XCTWaiter().wait(for: [gone], timeout: timeout) == .completed
    }

    /// Polls `condition` until it is true or `timeout` passes.
    func eventually(timeout: TimeInterval, _ condition: () -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        repeat {
            if condition() { return true }
            RunLoop.current.run(until: Date().addingTimeInterval(0.5))
        } while Date() < deadline
        return condition()
    }

    /// Scrolls the page until `element` can be tapped (at most `swipes` swipes up), then taps its
    /// centre. A coordinate tap works for web controls whose frame XCTest reports but that it does
    /// not consider hittable (for example a control under the keyboard's accessory bar).
    func reveal(_ element: XCUIElement, swipes: Int = 6, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(element.waitForExistence(timeout: 20), "\(element) is not on the page", file: file, line: line)
        var left = swipes
        while !element.isHittable && left > 0 {
            runningApp.swipeUp()
            left -= 1
        }
    }

    func tapPage(_ element: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
        reveal(element, file: file, line: line)
        if element.isHittable { element.tap() } else { element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap() }
    }

    /// Reads the signed-in demo account's JSON from the local demo server (never a real account).
    func demoJSON(_ path: String, timeout: TimeInterval = 10) -> [String: Any]? {
        guard let url = URL(string: server + path) else { return nil }
        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.setValue("swarm_session=\(session)", forHTTPHeaderField: "Cookie")
        var result: [String: Any]?
        let done = expectation(description: "GET \(path)")
        URLSession.shared.dataTask(with: request) { data, _, _ in
            if let data { result = try? JSONSerialization.jsonObject(with: data) as? [String: Any] }
            done.fulfill()
        }.resume()
        wait(for: [done], timeout: timeout + 2)
        return result
    }
}
