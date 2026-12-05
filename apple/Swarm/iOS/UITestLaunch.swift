#if DEBUG && os(iOS)
import Foundation
import WebKit

/// Debug builds only: launch options used by Swarm-iOSUITests to capture screenshots
/// against a local demo server started in CI. Release builds do not compile this file's
/// contents, and every option is ignored unless the server is a plain HTTP localhost
/// address (which only Debug builds accept).
///
/// Launch arguments (also readable as UserDefaults through the argument domain):
///   -serverAddress http://127.0.0.1:8787      the app's normal saved server key
///   -SwarmUITestSession <token>               seeded demo session for that local server
///   -SwarmUITestFragment settings/usage       hash route to open after launch
///   -SwarmUITestSignedOut YES                 start from the sign-in screen
///   -SwarmParityScenario smoke                parity scenario the local server was seeded with
///                                             (tests/fixtures/parity-scenarios, ParityUITestCase)
enum UITestLaunch {
    /// The parity scenario named at launch, if it is a valid scenario name. Debug builds only.
    static var parityScenario: String? {
        guard let name = UserDefaults.standard.string(forKey: "SwarmParityScenario"),
              name.range(of: "^[a-z0-9][a-z0-9-]{0,62}$", options: .regularExpression) != nil else { return nil }
        return name
    }

    @MainActor
    static func apply(to model: AppModel) async {
        let defaults = UserDefaults.standard
        let session = defaults.string(forKey: "SwarmUITestSession")
        let fragment = defaults.string(forKey: "SwarmUITestFragment")
        let signedOut = defaults.bool(forKey: "SwarmUITestSignedOut")
        let scenario = parityScenario
        guard session != nil || fragment != nil || signedOut || scenario != nil else { return }
        let url = model.server.url
        guard url.scheme == "http", let host = url.host, ["127.0.0.1", "localhost"].contains(host) else { return }
        if let scenario { AppLog.write("Parity scenario \(scenario) on \(AppLog.origin(of: url))") }
        let store = model.webView.configuration.websiteDataStore
        if signedOut {
            await store.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast)
        } else if let session, session.range(of: "^[A-Za-z0-9_-]{1,128}$", options: .regularExpression) != nil,
                  let cookie = HTTPCookie(properties: [.name: "swarm_session", .value: session, .domain: host, .path: "/"]) {
            await store.httpCookieStore.setCookie(cookie)
        }
        // An app link that launched the app has already opened its page; keep it (the cookie is set for later pages).
        if MacLinkCenter.shared.openedLinkPage { return }
        var components = URLComponents(url: url, resolvingAgainstBaseURL: false)!
        if let fragment, !fragment.isEmpty { components.fragment = fragment }
        model.failure = nil
        model.loading = true
        if let target = components.url { model.webView.load(URLRequest(url: target)) }
    }
}
#endif
