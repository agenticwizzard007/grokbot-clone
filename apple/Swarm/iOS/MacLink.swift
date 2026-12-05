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
}
#endif
