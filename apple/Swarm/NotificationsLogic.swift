import Foundation

// Local notifications for runs that need a person (PAR-57, S24): the pure parts, with no
// UserNotifications, UIKit or AppKit, so the unit tests compile them on iOS and macOS.
// The poller, permission and tap routing live in Notifications.swift.

/// One item from GET /api/needs-you (server/src/routes-attention.ts, NeedsYouItem).
struct NeedsYouItem: Decodable, Equatable {
    let id: String
    let type: String
    let botId: String
    let botName: String
    let title: String
    let seq: Int?
}

/// The body of GET /api/needs-you. `nativeNotifications` is present only when the server's
/// native_notifications flag is 'log' or 'on'. Items that do not decode are skipped.
/// An explicit 'off' means the account disabled alerts in Swarm Settings.
struct NeedsYouResponse: Decodable, Equatable {
    let items: [NeedsYouItem]
    let nativeNotifications: String?

    init(items: [NeedsYouItem], nativeNotifications: String?) {
        self.items = items
        self.nativeNotifications = nativeNotifications
    }

    private enum CodingKeys: String, CodingKey { case items, nativeNotifications }
    private struct Lossy: Decodable {
        let item: NeedsYouItem?
        init(from decoder: Decoder) throws { item = try? NeedsYouItem(from: decoder) }
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        items = (try container.decode([Lossy].self, forKey: .items)).compactMap(\.item)
        nativeNotifications = try? container.decodeIfPresent(String.self, forKey: .nativeNotifications)
    }

    /// What the server asks the app to do with notifications.
    var mode: NeedsYouMode {
        switch nativeNotifications {
        case "on": return .on
        case "log": return .log
        default: return .off
        }
    }
}

enum NeedsYouMode: Equatable { case off, log, on }

/// A missing session or failed fetch is unknown, not an instruction to disable polling.
/// Keep the existing five-minute cadence only after the server actually answers off/log.
enum NeedsYouPolling {
    static let pollSeconds: UInt64 = 30
    static let disabledPollSeconds: UInt64 = 300

    static func delay(after mode: NeedsYouMode?) -> UInt64 {
        mode == .off || mode == .log ? disabledPollSeconds : pollSeconds
    }
}

/// Notification identifiers, user info and the user facing copy.
enum NeedsYouNotice {
    static let prefix = "needs-you."
    static let maxBody = 140
    /// At most this many notifications per poll; older new items are marked seen without one.
    static let maxPerPass = 5

    static func identifier(for itemID: String) -> String { prefix + itemID }

    static func itemID(fromIdentifier identifier: String) -> String? {
        guard identifier.hasPrefix(prefix), identifier.count > prefix.count else { return nil }
        return String(identifier.dropFirst(prefix.count))
    }

    /// "<Bot name> needs you". The bot name is redacted and kept short.
    static func title(botName: String) -> String {
        let name = NeedsYouText.truncate(NeedsYouText.redact(botName), max: 60)
        return name.isEmpty ? "Your bot needs you" : "\(name) needs you"
    }

    /// The item's title, redacted and at most 140 characters.
    static func body(_ title: String) -> String {
        NeedsYouText.truncate(NeedsYouText.redact(title), max: maxBody)
    }
}

enum NeedsYouCopy {
    static let on = "On"
    static let off = "Off"
    static let systemOff = "Notifications are off. Turn them on in Settings."
    static let asksFirst = "Swarm asks to send notifications the first time a bot needs you."
    static let macRunning = "Notifications arrive while Swarm is running, even with its window closed. When you quit Swarm, none arrive."
}

/// Redaction and truncation for notification text, which shows on a lock screen.
enum NeedsYouText {
    private static let rules: [(NSRegularExpression, String)] = [
        (#"(?i)\bbearer\s+[A-Za-z0-9._~+/=-]+"#, "Bearer [token]"),
        (#"(?i)\b(token|key|secret|password|passwd|pwd|api_key|apikey|access_token|auth|code|sig|signature)=[^\s&]+"#, "$1=[redacted]"),
        (#"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"#, "[email]"),
        // Well known key shapes (API keys, GitHub and Slack tokens, AWS and Google keys, JWTs).
        (#"\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{8,}|\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bxox[abprs]-[A-Za-z0-9-]{8,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bAIza[A-Za-z0-9_-]{30,}|\bya29\.[A-Za-z0-9._-]{8,}|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9._-]+"#, "[token]"),
        // Long mixed letter and digit runs (keys, hashes, ids).
        (#"\b(?=[A-Za-z0-9_]*[0-9])(?=[A-Za-z0-9_]*[A-Za-z])[A-Za-z0-9_]{24,}\b"#, "[token]"),
        // Nine or more digits, optionally grouped with spaces or dashes (cards, accounts, phone
        // numbers). A date such as 2026-12-06 has eight and stays.
        (#"(?<![A-Za-z0-9])\+?\d(?:[ -]?\d){8,}(?![A-Za-z0-9])"#, "[number]"),
    ].map { (try! NSRegularExpression(pattern: $0.0), $0.1) }

    static func redact(_ text: String) -> String {
        var value = text.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        for (pattern, template) in rules {
            value = pattern.stringByReplacingMatches(in: value, range: NSRange(value.startIndex..., in: value), withTemplate: template)
        }
        return value
    }

    /// At most `max` characters, cut at a character boundary with "..." when longer.
    static func truncate(_ text: String, max: Int = NeedsYouNotice.maxBody) -> String {
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard value.count > max else { return value }
        let kept = value.prefix(Swift.max(0, max - 3)).trimmingCharacters(in: .whitespaces)
        return kept + "..."
    }
}

/// Item ids that already had their one notification, oldest first, capped.
struct NotifiedIDs: Equatable {
    static let cap = 500
    static let defaultsKey = "NeedsYouNotifiedIDs"
    private(set) var ids: [String]

    init(_ ids: [String] = []) { self.ids = Array(ids.suffix(Self.cap)) }

    func contains(_ id: String) -> Bool { ids.contains(id) }

    /// Adds an id; false when it was already there.
    @discardableResult
    mutating func insert(_ id: String) -> Bool {
        guard !ids.contains(id) else { return false }
        ids.append(id)
        if ids.count > Self.cap { ids.removeFirst(ids.count - Self.cap) }
        return true
    }

    static func load(from defaults: UserDefaults) -> NotifiedIDs {
        NotifiedIDs(defaults.stringArray(forKey: defaultsKey) ?? [])
    }

    func save(to defaults: UserDefaults) { defaults.set(ids, forKey: Self.defaultsKey) }
}

/// What one poll does: post a notification for each new item (newest first, at most
/// `maxPerPass`), mark the other new items seen without one, and remove delivered
/// notifications whose item is no longer waiting.
struct NeedsYouPlan: Equatable {
    var post: [NeedsYouItem] = []
    var skip: [String] = []
    var remove: [String] = []

    /// `items` comes newest first from the server. `delivered` holds notification identifiers (a
    /// remote push for an item is listed under the item's identifier, RemotePush.noticeIdentifier).
    /// An item whose notification is already shown, for example by a remote push, is marked seen
    /// without a second one.
    static func make(items: [NeedsYouItem], notified: NotifiedIDs, delivered: [String], maxPerPass: Int = NeedsYouNotice.maxPerPass) -> NeedsYouPlan {
        var plan = NeedsYouPlan()
        var current = Set<String>()
        let shown = Set(delivered)
        for item in items where current.insert(item.id).inserted && !notified.contains(item.id) {
            if shown.contains(NeedsYouNotice.identifier(for: item.id)) { plan.skip.append(item.id) }
            else if plan.post.count < maxPerPass { plan.post.append(item) } else { plan.skip.append(item.id) }
        }
        plan.remove = delivered.filter { identifier in
            guard let id = NeedsYouNotice.itemID(fromIdentifier: identifier) else { return false }
            return !current.contains(id)
        }
        return plan
    }
}

/// Where tapping a notification goes: the bot's conversation at the card's row.
struct NeedsYouTarget: Equatable {
    let itemID: String
    let botID: String
    let type: String
    let seq: Int?

    private static let safeID = #"^[A-Za-z0-9_-]{1,128}$"#

    init?(itemID: String, botID: String, type: String, seq: Int?) {
        guard botID.range(of: Self.safeID, options: .regularExpression) != nil, !itemID.isEmpty, itemID.count <= 300 else { return nil }
        self.itemID = itemID
        self.botID = botID
        self.type = type
        self.seq = seq.flatMap { $0 >= 0 ? $0 : nil }
    }

    init?(item: NeedsYouItem) { self.init(itemID: item.id, botID: item.botId, type: item.type, seq: item.seq) }

    init?(userInfo: [AnyHashable: Any]) {
        guard let item = userInfo["needsYouItem"] as? String, let bot = userInfo["botId"] as? String else { return nil }
        let seq = (userInfo["seq"] as? NSNumber)?.intValue
        self.init(itemID: item, botID: bot, type: userInfo["type"] as? String ?? "", seq: seq)
    }

    var userInfo: [String: Any] {
        var info: [String: Any] = ["needsYouItem": itemID, "botId": botID, "type": type]
        if let seq { info["seq"] = seq }
        return info
    }

    /// The web app's hash route (web/src/lib/navigation.ts): `bot/<id>` opens the chat (bot ids are
    /// accepted as legacy references and replaced with the slug). A setup review with no card row
    /// opens the bot's Setup tab, as the Tasks list does.
    var fragment: String {
        if type == "setup_review" && seq == nil { return "bot/\(botID)/details/setup" }
        return "bot/\(botID)"
    }

    /// The row to scroll to once the chat shows, as the Tasks list does with scrollToRow.
    var scrollSeq: Int? { type == "setup_review" && seq == nil ? nil : seq }

    /// Function body for WKWebView.callAsyncJavaScript with arguments botId and seq. It mirrors
    /// web/src/lib/scrollToRow.ts: waits for the bot's transcript, centers the row and highlights it.
    static let scrollScript = """
    for (let i = 0; i < 80; i++) {
      const transcript = document.querySelector('.transcript');
      if (transcript && (!transcript.dataset.botId || transcript.dataset.botId === botId)) {
        const anchor = transcript.querySelector('[data-row-seq="' + Number(seq) + '"]');
        const target = anchor && getComputedStyle(anchor).display === 'contents' ? anchor.firstElementChild : anchor;
        if (target) {
          target.scrollIntoView({ block: 'center' });
          target.classList.add('is-search-hit');
          setTimeout(() => target.classList.remove('is-search-hit'), 1600);
          return true;
        }
      }
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    return false;
    """
}

/// The notification permission as the settings row shows it.
enum NeedsYouPermission: Equatable {
    case unknown, notDetermined, allowed, denied

    var label: String { self == .allowed ? NeedsYouCopy.on : NeedsYouCopy.off }

    /// The explanation under the row, if any.
    var detail: String? {
        switch self {
        case .denied: return NeedsYouCopy.systemOff
        case .notDetermined: return NeedsYouCopy.asksFirst
        default: return nil
        }
    }
}

// MARK: Remote push (PAR-58, S28)
//
// The server's remote_push flag (off by default) lets a closed iOS app still alert: the server
// pushes each needs-you item once to the account's registered devices. The app already treats a
// delivered remote push as its item's notification (noticeIdentifier). The registration helpers
// below (config, token hex, body) are for the device registration step, which needs the Push
// Notifications capability and lands with the Apple push key; this build does not register.

/// The body of GET /api/push/config.
struct RemotePushConfig: Decodable, Equatable {
    let remotePush: String
    var notificationsEnabled: Bool? = nil
    var senderReady: Bool? = nil

    /// Register for remote notifications only when the server sends them ('on'); 'log' records only.
    var shouldRegister: Bool { remotePush == "on" && notificationsEnabled != false }
}

enum RemotePush {
    /// The Apple device token as lowercase hex, the form POST /api/push/devices takes.
    static func hex(_ token: Data) -> String {
        token.map { String(format: "%02x", $0) }.joined()
    }

    /// The registration body. Debug builds talk to Apple's sandbox, TestFlight and App Store builds to production.
    static func registrationBody(token: Data, sandbox: Bool) -> [String: String] {
        ["token": hex(token), "platform": "ios", "environment": sandbox ? "sandbox" : "production"]
    }

    /// The identifier the plan uses for a delivered notification. A remote push carries the item id
    /// in its user info (the same keys as NeedsYouTarget.userInfo) and is listed under that item's
    /// local identifier, so the poller neither posts it again nor fails to clear it.
    static func noticeIdentifier(requestIdentifier: String, userInfo: [AnyHashable: Any]) -> String {
        if requestIdentifier.hasPrefix(NeedsYouNotice.prefix) { return requestIdentifier }
        if let item = userInfo["needsYouItem"] as? String, !item.isEmpty, item.count <= 300 { return NeedsYouNotice.identifier(for: item) }
        return requestIdentifier
    }
}
