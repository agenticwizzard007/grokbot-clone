import Foundation
import CryptoKit

// Pure policy shared by the macOS app and native policy tests. No credentials in defaults.
struct MacControlScope: Codable, Equatable {
    let origin: String
    let accountID: String

    init(address: ServerAddress, accountID: String) throws {
        guard !accountID.isEmpty, accountID.count <= 256 else { throw MacControlError.signIn }
        let url = address.url
        let port = url.port ?? (url.scheme == "https" ? 443 : 80)
        origin = "\(url.scheme!)://\(url.host!):\(port)"
        self.accountID = accountID
    }

    var storageKey: String { Self.digest(origin + "\n" + accountID) }
    static func digest(_ value: String) -> String {
        SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}

struct MacControlConsent: Codable, Equatable {
    var terminal = false
    var files = false
    var browsers = false
    var desktop = false
    var complete: Bool { terminal && files && browsers && desktop }
}

struct MacControlBinding: Equatable {
    let scope: MacControlScope
    let sessionFingerprint: String

    func permits(_ other: MacControlBinding, consent: MacControlConsent) -> Bool {
        consent.complete && self == other
    }
}

enum MacControlPolicy {
    /// Computer selection routes agent work; it never revokes the Mac's consent or pairing.
    static func connectionGranted(granted: Bool?, enabled: Bool, paired: Bool) -> Bool {
        (granted ?? enabled) && paired
    }

    static func agentComputerLabel(selected: String?) -> String {
        switch selected {
        case "mac": return "Your Mac"
        case "cloud": return "Cloud computer"
        default: return "Not reported"
        }
    }

    static func validatePairServer(_ value: String, address: ServerAddress) throws {
        let returned = try ServerAddress(value, allowLocalHTTP: address.url.scheme == "http")
        guard address.contains(returned.url) else { throw MacControlError.contextChanged }
    }

    static func browserEndpoint(_ raw: String, approved: Bool) throws -> String? {
        if raw.isEmpty { return nil }
        guard approved else { throw MacControlError.browserApproval }
        guard raw == raw.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.contains(where: { $0.isWhitespace || $0.isNewline }),
              !raw.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }),
              !raw.contains("@"), !raw.contains("\\"), !raw.contains("?"), !raw.contains("#"),
              var parts = URLComponents(string: raw),
              let scheme = parts.scheme?.lowercased(), ["http", "https", "ws", "wss"].contains(scheme),
              let host = parts.host?.lowercased(), ["localhost", "127.0.0.1", "[::1]", "::1"].contains(host),
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              parts.port == nil || (1...65535).contains(parts.port!) else { throw MacControlError.browserEndpoint }
        parts.scheme = scheme
        // Match companion validateBrowserCdp: pin localhost without DNS/hosts-file resolution.
        if host == "localhost" { parts.host = "127.0.0.1" }
        if parts.path.isEmpty { parts.path = "/" }
        guard let url = parts.url else { throw MacControlError.browserEndpoint }
        return url.absoluteString
    }

    static func arguments(companion: URL, tokenFile: URL, address: ServerAddress, parentPID: Int32, playwright: URL, statusFile: URL? = nil, browserCDP: String? = nil, restarted: Bool = false, nativeCommands: Bool = false, remoteControl: Bool = true) -> [String] {
        var args = [companion.path, "--desktop", "--local-device", "--token-file", tokenFile.path,
         "--server", address.url.absoluteString, "--parent-pid", String(parentPID), "--playwright-mcp", playwright.path]
        if let statusFile { args += ["--status-file", statusFile.path] }
        if let browserCDP { args += ["--browser-cdp", browserCDP] }
        // An automatic restart never lifts a Stop (from this Mac or a linked phone); only the user's own Connect does.
        if nativeCommands { args.append("--native-commands") }
        if !remoteControl { args.append("--no-remote-control") }
        if restarted { args.append("--restarted") }
        return args
    }

    static func validToken(_ value: String) -> Bool {
        !value.isEmpty && value.utf8.count <= 4096 && !value.unicodeScalars.contains { CharacterSet.whitespacesAndNewlines.union(.controlCharacters).contains($0) }
    }
}

/// What the companion reports in its private status file (`--status-file`): its connection and which
/// Bots are acting on this Mac now. Names come from the server, so they are trimmed and bounded here.
struct MacAgentStatus: Equatable {
    struct Bot: Equatable, Identifiable {
        let id: String
        let name: String
    }
    let connected: Bool
    let active: [Bot]
    /// Set when the companion stopped for good ("rejected", "refused", "replaced", or "halted" by Stop
    /// from a linked phone): never restart it.
    let reason: String?
    /// The linked phone (or browser) controlling this Mac right now.
    let controller: String?
    var quitting = false

    init(connected: Bool, active: [Bot], reason: String?, controller: String? = nil) {
        self.connected = connected
        self.active = active
        self.reason = reason
        self.controller = controller
    }

    static let idle = MacAgentStatus(connected: false, active: [], reason: nil)
    static let stopReasons: Set<String> = ["rejected", "refused", "replaced", "halted"]

    /// One line, bounded, without control characters (names come from the server).
    static func cleanName(_ raw: String, limit: Int) -> String {
        String(raw.unicodeScalars.map { CharacterSet.controlCharacters.contains($0) ? " " : Character($0) }.prefix(limit))
            .trimmingCharacters(in: .whitespaces)
    }

    static func parse(_ data: Data) -> MacAgentStatus? {
        guard data.count <= 64 * 1024,
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              object["v"] as? Int == 1 else { return nil }
        let rows = (object["active"] as? [[String: Any]]) ?? []
        let bots: [Bot] = rows.prefix(20).compactMap { row in
            guard let id = row["botId"] as? String, !id.isEmpty, id.count <= 64,
                  id.unicodeScalars.allSatisfy({ CharacterSet.alphanumerics.contains($0) || $0 == "-" || $0 == "_" }) else { return nil }
            let raw = (row["name"] as? String) ?? "A Bot"
            let cleaned = String(raw.unicodeScalars.map { CharacterSet.controlCharacters.contains($0) ? " " : Character($0) }.prefix(80))
                .trimmingCharacters(in: .whitespaces)
            return Bot(id: id, name: cleaned.isEmpty ? "A Bot" : cleaned)
        }
        let reason = (object["reason"] as? String).flatMap { stopReasons.contains($0) ? $0 : nil }
        let controller = (object["controller"] as? String).map { cleanName($0, limit: 60) }.flatMap { $0.isEmpty ? nil : $0 }
        var result = MacAgentStatus(connected: object["connected"] as? Bool == true, active: bots, reason: reason, controller: controller)
        result.quitting = object["quitting"] as? Bool == true
        return result
    }

    /// The indicator's text: the controlling phone, else one Bot by name, or how many.
    var label: String? {
        if let controller { return "Controlled from \(controller)" }
        switch active.count {
        case 0: return nil
        case 1: return "\(active[0].name) is using your Mac"
        default: return "\(active.count) Bots are using your Mac"
        }
    }
}

/// Automatic recovery after the companion exits unexpectedly. Only a connection the user explicitly
/// started in this app session is restarted, with backoff and a small attempt limit.
enum MacControlRestartPolicy {
    static let delays: [TimeInterval] = [2, 5, 15]
    /// A companion that stayed connected this long counts as healthy again: the attempt count resets.
    static let healthyAfter: TimeInterval = 60
    /// How long a running companion may stay disconnected (network loss, sleep) before control stops.
    static let offlineGrace: TimeInterval = 90
    /// After the Mac wakes, the companion reconnects on its own; give it this long before judging.
    static let wakeGrace: TimeInterval = 45

    /// The delay before the next restart, or nil when the companion must stay stopped.
    /// `configurationError`: the companion exited with status 2 (bad options or no usable desktop); retrying cannot help.
    static func delay(attempt: Int, sessionApproved: Bool, consentComplete: Bool, savedGrant: Bool, configurationError: Bool, reason: String?) -> TimeInterval? {
        guard sessionApproved, consentComplete, savedGrant, reason == nil,
              !configurationError, attempt >= 0, attempt < delays.count else { return nil }
        return delays[attempt]
    }
}

/// The global Stop shortcut (Carbon hot key, no Accessibility permission needed): Control+Option+Command+Esc.
enum MacStopShortcut {
    static let symbols = "\u{2303}\u{2325}\u{2318}\u{238B}"
    static let spoken = "Control+Option+Command+Esc"
}

enum MacControlError: LocalizedError {
    case signIn, contextChanged, consent, permissions, browserApproval, browserEndpoint, unavailable(String), http(Int), keychain, token
    var errorDescription: String? {
        switch self {
        case .signIn: return "Sign in to Swarm on this server, then refresh Use this Mac."
        case .contextChanged: return "Your server, account, or sign-in session changed. Mac control stopped. Review your account and approve again."
        case .consent: return "Approve all four kinds of access for the displayed account and server before starting."
        case .browserApproval: return "Approve attaching Playwright to the browser endpoint you entered, or clear the field to use managed Chrome."
        case .browserEndpoint: return "Enter a loopback http(s) or ws(s) endpoint on localhost, 127.0.0.1 or [::1], with no credentials, query, fragment, whitespace or backslash."
        case .permissions: return "Allow Accessibility and Screen Recording for Swarm in System Settings, then refresh permissions. macOS may require you to quit and reopen Swarm."
        case .unavailable(let message): return message
        case .http(401): return "Your sign-in session expired. Mac control stopped. Sign in again."
        case .http(403): return "The server refused Mac control for this account. Check your sign-in and server permissions."
        case .http(409): return "Computer tasks are running. Wait for them to finish, then approve Start again. Stop and Disconnect remain available."
        case .http(404): return "This server does not support Use this Mac. Update the server before pairing."
        case .http(let code): return "The Mac connection request failed (HTTP \(code)). Check your server and try again."
        case .keychain: return "Swarm could not access the pairing token in Keychain. Unlock your login keychain and try again."
        case .token: return "The server returned an invalid pairing grant. Update the server and try again."
        }
    }
}

#if os(macOS) && !SWARM_APP_STORE
/// FDA has no public status API. A read-only open of a protected location is a heuristic.
enum MacPermissionState: String {
    case granted = "Granted", missing = "Missing", notAsked = "Not asked yet", unknown = "Not determined"
}
enum MacPermissionPolicy {
    static func fullDiskAccess(paths: [String], probe: (String) -> Int32?) -> MacPermissionState {
        for path in paths {
            guard let error = probe(path) else { return .granted }
            if error == 1 || error == 13 { return .missing } // EPERM / EACCES
        }
        return .unknown // Missing paths or other I/O failures are never evidence of a grant.
    }
    static func automation(_ status: Int32) -> MacPermissionState {
        switch status {
        case 0: return .granted
        case -1743: return .missing // errAEEventNotPermitted
        case -1744, -600: return .notAsked // consent required / target not running
        default: return .unknown
        }
    }
}
protocol MacPowerAPI {
    func preventIdleSleep() -> UInt32?
    func release(_ assertion: UInt32)
}
final class MacAwakeLease {
    private let power: MacPowerAPI
    private var assertion: UInt32?
    init(power: MacPowerAPI) { self.power = power }
    @discardableResult func update(connected: Bool, enabled: Bool) -> Bool {
        if connected && enabled {
            if assertion == nil { assertion = power.preventIdleSleep() }
        } else if let id = assertion { power.release(id); assertion = nil }
        return assertion != nil
    }
    deinit { if let id = assertion { power.release(id) } }
}
#endif
