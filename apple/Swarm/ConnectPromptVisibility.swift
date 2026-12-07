import Foundation

// PAR-56: the native "Connect a plan to start" prompt (ConnectPromptView.swift). This file holds only
// the copy and the visibility rule, with no UI or app state, so the unit tests compile it on their own.

/// The prompt's exact copy. No dashes in user facing text.
enum ConnectPromptCopy {
    static let title = "Connect a plan to start"

    /// iPhone and iPad: no plan runs on the phone itself, so it links a Mac or signs in to the cloud.
    enum Phone {
        static let body = "Swarm runs on your Claude or Codex plan. Link a Mac that has it, or sign in with Swarm cloud."
        static let primary = "Link a Mac"
        static let secondary = "Log in to cloud"
    }

    /// Mac: the plan's own CLI signs in on this Mac.
    enum Mac {
        static let body = "Sign in to Claude or Codex on this Mac to use your plan."
        static let primary = "Sign in to Claude"
        static let secondary = "Sign in to Codex"
    }
}

/// The server's answer from GET /api/native/connect-prompt (server/src/routes-connect-prompt.ts).
struct ConnectPromptStatus: Equatable {
    enum Owner: String { case native, web }
    let owner: Owner

    /// True only when the native_connect_prompt flag is on and the account has no plan and no key.
    let show: Bool
    /// How often to check again while the prompt is visible.
    let recheck: TimeInterval

    init(show: Bool, recheck: TimeInterval = ConnectPromptVisibility.defaultRecheck, owner: Owner = .native) {
        self.owner = owner
        self.show = owner == .native && show
        self.recheck = recheck
    }

    /// nil for anything but a well formed answer: a server without the route, a signed out page or an
    /// error all leave the prompt hidden, so older servers behave exactly as before.
    init?(json: String?) {
        guard let json, let data = json.data(using: .utf8),
              let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let show = root["show"] as? Bool else { return nil }
        let seconds = (root["recheckSeconds"] as? NSNumber)?.doubleValue ?? ConnectPromptVisibility.defaultRecheck
        guard let owner = Owner(rawValue: root["owner"] as? String ?? "native") else { return nil }
        self.init(show: show, recheck: min(max(seconds, ConnectPromptVisibility.minimumRecheck), ConnectPromptVisibility.maximumRecheck), owner: owner)
    }
}

enum ConnectPromptVisibility {
    static let defaultRecheck: TimeInterval = 30
    static let minimumRecheck: TimeInterval = 10
    static let maximumRecheck: TimeInterval = 300
    /// The server route the apps read with the page's own session.
    static let path = "/api/native/connect-prompt"

    /// Current web views own both the prompt and the model catalog request. Older web clients
    /// can still use the native-only fallback. A DOM check also recognizes their existing card.
    /// Ownership is independent of readiness: loading and connected states still belong to web.
    static let checkScript = """
    if (document.querySelector('meta[name="swarm-model-access-owner"][content="web"]') ||
        document.querySelector('[data-testid="model-access-prompt"]')) {
      return JSON.stringify({ show: false, owner: 'web' });
    }
    const parts = location.hash.slice(1).split('/');
    const bot = parts[0] === 'bot' ? decodeURIComponent(parts[1] || '') : '';
    const r = await fetch(path + '?platform=' + platform + (bot ? '&bot=' + encodeURIComponent(bot) : ''),
      { credentials: 'include', cache: 'no-store' });
    return r.ok ? await r.text() : '';
    """

    /// Shown only when the server says so for the page that is open now: a Swarm page on this server,
    /// no reconnect screen, and not a page that is itself the way to connect (Settings, the Link a Mac
    /// page, first run). Hidden as soon as any of that stops being true.
    static func visible(status: ConnectPromptStatus?, page: URL?, server: ServerAddress?, failure: Bool = false) -> Bool {
        guard let status, status.show, !failure, let page, let server, server.contains(page) else { return false }
        return !isConnectRoute(page)
    }

    /// Settings (Models & access lives there), the Link a Mac page and first run already offer the way to connect.
    static func isConnectRoute(_ page: URL) -> Bool {
        let path = page.path.trimmingCharacters(in: CharacterSet(charactersIn: "/")).lowercased()
        if path == "link" || path == "settings" || path.hasPrefix("settings/") { return true }
        let fragment = (page.fragment ?? "").lowercased()
        return fragment == "first-run" || fragment == "settings" || fragment.hasPrefix("settings/")
            || fragment == "api-keys" || fragment == "subscriptions"
    }

    /// Why the apps check the server again. While hidden they check on page loads, on returning to the
    /// foreground and on leaving a connect page; the 30 second recheck runs only while the prompt is visible.
    enum Trigger: Equatable {
        case pageLoaded, foreground, leftConnectRoute(from: URL?, to: URL?), timer(visible: Bool)
    }

    static func shouldCheck(_ trigger: Trigger) -> Bool {
        switch trigger {
        case .pageLoaded, .foreground: return true
        case .leftConnectRoute(let from, let to):
            guard let from, let to else { return false }
            return isConnectRoute(from) && !isConnectRoute(to)
        case .timer(let visible): return visible
        }
    }

    /// Models & access on this server, the same Settings tab the web connect prompt opens.
    static func settingsTarget(server: ServerAddress) -> URL? {
        guard var parts = URLComponents(url: server.url, resolvingAgainstBaseURL: false) else { return nil }
        parts.path = "/"
        parts.query = nil
        parts.fragment = settingsFragment
        return parts.url
    }

    static let settingsFragment = "settings/subscriptions"

    /// Only these providers have a sign in button.
    static func provider(_ value: String) -> String? { ["claude", "codex"].contains(value) ? value : nil }
}
