#if os(iOS)
import Foundation

/// Links that open "Link another computer" for linking this phone to a Mac: the QR code and the copied link
/// (`https://<server>/link#t=<token>`) and the app link (`so.swarms.app://link?t=<token>`). The token is only
/// ever handed to the Swarm server's own /link page, which asks the user to confirm before linking.
enum MacLink {
    static let appScheme = "so.swarms.app"

    static func isToken(_ value: String) -> Bool {
        value.range(of: "^sml_[A-Za-z0-9_-]{16,200}$", options: .regularExpression) != nil
    }

    /// The token in a scanned or opened link. A web link must point at this Swarm server.
    static func token(in url: URL, server: ServerAddress) -> String? {
        let parts = URLComponents(url: url, resolvingAgainstBaseURL: false)
        if url.scheme?.lowercased() == appScheme {
            guard url.host?.lowercased() == "link" || url.path.trimmingCharacters(in: CharacterSet(charactersIn: "/")) == "link" else { return nil }
            let token = parts?.queryItems?.first(where: { $0.name == "t" })?.value ?? ""
            return isToken(token) ? token : nil
        }
        guard ["https", "http"].contains(url.scheme?.lowercased() ?? ""), server.contains(url),
              url.path.trimmingCharacters(in: CharacterSet(charactersIn: "/")) == "link" else { return nil }
        let fragment = URLComponents(string: "?\(url.fragment ?? "")")?.queryItems?.first(where: { $0.name == "t" })?.value
        let token = fragment ?? parts?.queryItems?.first(where: { $0.name == "t" })?.value ?? ""
        return isToken(token) ? token : nil
    }

    /// Text from the camera: a link, or the bare token.
    static func token(scanned text: String, server: ServerAddress) -> String? {
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if isToken(value) { return value }
        guard let url = URL(string: value) else { return nil }
        return token(in: url, server: server)
    }

    /// The server's /link page: with a token to confirm, or opened at a step ("enter" or "paste").
    static func page(server: ServerAddress, token: String? = nil, step: String? = nil) -> URL? {
        guard var parts = URLComponents(url: server.url, resolvingAgainstBaseURL: false) else { return nil }
        parts.path = "/link"
        parts.query = nil
        if let token, isToken(token) { parts.fragment = "t=\(token)" }
        else if let step, ["enter", "paste"].contains(step) { parts.fragment = step }
        else { parts.fragment = nil }
        return parts.url
    }

    /// Already on /link (for example the scanner was opened from it), WebKit would treat /link#t=... as an in-page
    /// jump, and the web app's router rewrites fragments that name no screen before the page reads them. A one-off
    /// query makes it a real page load, so the page reads the token or step when it starts.
    static func freshLoad(_ target: URL, from current: URL?, now: Date = Date()) -> URL {
        guard let current, target.path == "/link", current.path == "/link", current.host == target.host, current.port == target.port,
              var parts = URLComponents(url: target, resolvingAgainstBaseURL: false) else { return target }
        parts.queryItems = [URLQueryItem(name: "open", value: String(UInt64(now.timeIntervalSince1970 * 1000)))]
        return parts.url ?? target
    }
}

/// Computer navigation always stays on the same server as the desktop clients.
enum IOSComputerPage {
    static func canPresent(page: URL?, server: ServerAddress, loading: Bool, failed: Bool) -> Bool {
        !loading && !failed && page.map(server.contains) == true
    }

    static func accepts(_ url: URL) -> Bool {
        url.scheme?.lowercased() == MacLink.appScheme && url.host?.lowercased() == "computers"
            && url.user == nil && url.password == nil && url.port == nil
            && ["", "/"].contains(url.path) && url.query == nil && url.fragment == nil
    }

    static func destination(server: ServerAddress) -> URL {
        var parts = URLComponents(url: server.url, resolvingAgainstBaseURL: false)!
        parts.path = "/"
        parts.query = nil
        parts.fragment = "computers"
        return parts.url!
    }

    // Runs only in the native iOS WebView's isolated world. It adjusts presentation,
    // never the RFB connection, selected computer, takeover or Wake APIs.
    static let viewerScript = #"""
    function(origin) {
      if (window !== window.top || location.origin !== origin) return;
      if (window.__swarmIOSComputerScreen) { window.__swarmIOSComputerScreen.update(); return; }
      const root = document.documentElement;
      const style = document.createElement('style');
      style.textContent = `
        .viewer:not(.is-mini) {
          top: var(--swarm-ios-viewer-top, 0px);
          height: var(--swarm-ios-viewer-height, 100%); bottom: auto;
          padding-left: max(12px, env(safe-area-inset-left));
          padding-right: max(12px, env(safe-area-inset-right));
          padding-bottom: env(safe-area-inset-bottom); box-sizing: border-box;
        }
        .viewer.is-control .viewer__screen, .mac-screen.is-control .mac-screen__canvas { touch-action: none; }
        @media (orientation: landscape) {
          .viewer:not(.is-mini) .viewer__top { min-height: 44px; padding-block: 4px; }
          .viewer:not(.is-mini) .viewer__bar { margin-block: 4px; }
        }
      `;
      document.head.appendChild(style);
      function update() {
        const viewport = window.visualViewport;
        root.style.setProperty('--swarm-ios-viewer-height', `${viewport?.height ?? innerHeight}px`);
        root.style.setProperty('--swarm-ios-viewer-top', `${viewport?.offsetTop ?? 0}px`);
        window.webkit.messageHandlers.swarmComputerScreen.postMessage({ fullscreen: !!document.querySelector('.viewer:not(.is-mini)') });
      }
      const observer = new MutationObserver(update);
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
      window.addEventListener('resize', update);
      window.visualViewport?.addEventListener('resize', update);
      window.visualViewport?.addEventListener('scroll', update);
      window.__swarmIOSComputerScreen = { update, dispose() {
        observer.disconnect(); style.remove();
        window.removeEventListener('resize', update);
        window.visualViewport?.removeEventListener('resize', update);
        window.visualViewport?.removeEventListener('scroll', update);
        root.style.removeProperty('--swarm-ios-viewer-height'); root.style.removeProperty('--swarm-ios-viewer-top');
        delete window.__swarmIOSComputerScreen;
      } };
      update();
    }
    """#

    static func viewerSource(server: ServerAddress) -> String {
        let origin = server.url.absoluteString
        let arguments = String(data: try! JSONSerialization.data(withJSONObject: [origin]), encoding: .utf8)!
        return "(\(viewerScript))(...\(arguments).map(value => new URL(value).origin));"
    }
}
#endif
