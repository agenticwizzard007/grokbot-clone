import Foundation

/// Load checks stop at commit. A failed handoff must not survive a later retry or sign-in.
struct SwarmLoadState {
    private(set) var attempt: UUID?
    var pendingConnectReturn: ConnectReturn?

    mutating func begin() -> UUID {
        let next = UUID()
        attempt = next
        return next
    }

    func isChecking(_ attempt: UUID) -> Bool { self.attempt == attempt }
    mutating func cancelChecks() { attempt = nil }
    mutating func fail() {
        cancelChecks()
        pendingConnectReturn = nil
    }

    static func isReachable(_ response: URLResponse, server: ServerAddress) -> Bool {
        // /api/version answers 503 without a release manifest, including on healthy dev servers.
        guard let http = response as? HTTPURLResponse, let url = http.url else { return false }
        return server.contains(url)
    }
}

/// A connection callback can refresh the saved server, but cannot select another server.
struct ConnectReturn {
    let path: String?

    static func isCallback(_ url: URL) -> Bool {
        url.scheme == "so.swarms.app" && url.host == "connected" &&
            url.user == nil && url.password == nil && url.port == nil &&
            (url.path.isEmpty || url.path == "/") && url.fragment == nil
    }

    init?(_ url: URL, server: ServerAddress) {
        guard Self.isCallback(url), let parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
        let items = parts.queryItems ?? []
        let origins = items.filter { $0.name == "server" }
        let destinations = items.filter { $0.name == "to" }
        if !origins.isEmpty {
            guard origins.count == 1, let value = origins.first?.value,
                  let address = try? ServerAddress(value, allowLocalHTTP: true), server.contains(address.url) else {
                path = nil
                return
            }
        }
        path = destinations.count == 1 ? Self.validPath(destinations.first?.value, server: server) : nil
    }

    static func validPath(_ value: String?, server: ServerAddress) -> String? {
        guard let value, value.count <= 2048 else { return nil }
        // Check encoded forms too, so a later URL decoder cannot create a network path.
        var decoded = value
        while true {
            guard decoded.hasPrefix("/"), !decoded.contains("//"), !decoded.contains("\\"),
                  decoded.rangeOfCharacter(from: .controlCharacters) == nil,
                  let parts = URLComponents(string: decoded), parts.scheme == nil, parts.host == nil else { return nil }
            guard decoded.contains("%") else { break }
            guard let next = decoded.removingPercentEncoding, next != decoded else { return nil }
            decoded = next
        }
        guard let target = URL(string: value, relativeTo: server.url)?.absoluteURL, server.contains(target) else { return nil }
        return value
    }

    var resumeScript: String {
        let navigation: String
        if let path, let data = try? JSONSerialization.data(withJSONObject: path, options: .fragmentsAllowed),
           let literal = String(data: data, encoding: .utf8) {
            // The shared router listens to hashchange. pushState preserves the document and drafts.
            navigation = "const target = new URL(\(literal), location.origin); if (target.origin === location.origin && target.href !== location.href) { history.pushState(null, '', target.href); window.dispatchEvent(new Event('hashchange')); }"
        } else { navigation = "" }
        return "(() => { try { \(navigation) } finally { window.dispatchEvent(new Event('swarm:resume')); } })()"
    }
}

/// Foundation-only decision used by the macOS launch guard and both native test targets.
struct ConnectReturnInstance {
    let processID: Int32
    let bundleIdentifier: String?
    let launchDate: Date?
    let buildVersion: String?
}

enum ConnectReturnDuplicate {
    static func target(for url: URL, isColdStart: Bool, current: ConnectReturnInstance, running: [ConnectReturnInstance]) -> Int32? {
        guard isColdStart, ConnectReturn.isCallback(url), let bundle = current.bundleIdentifier,
              let currentBuild = version(current.buildVersion) else { return nil }
        return running.compactMap { other -> (app: ConnectReturnInstance, build: [Int])? in
            guard other.processID != current.processID, other.bundleIdentifier == bundle,
                  let build = version(other.buildVersion), !build.lexicographicallyPrecedes(currentBuild) else { return nil }
            // Build takes priority over process age. Equal builds yield only in one direction.
            guard build != currentBuild || launchedBefore(other, current) else { return nil }
            return (other, build)
        }.sorted { left, right in
            if left.build != right.build { return right.build.lexicographicallyPrecedes(left.build) }
            return launchedBefore(left.app, right.app)
        }.first?.app.processID
    }

    static func canTerminate(currentPID: Int32, targetPID: Int32, openedPID: Int32?, targetIsRunning: Bool, errorOccurred: Bool) -> Bool {
        !errorOccurred && targetIsRunning && targetPID != currentPID && openedPID == targetPID
    }

    private static func version(_ value: String?) -> [Int]? {
        guard let value, value.range(of: "^[0-9]+(?:\\.[0-9]+){0,2}$", options: .regularExpression) != nil else { return nil }
        let parts = value.split(separator: ".")
        let numbers = parts.compactMap { Int($0) }
        guard numbers.count == parts.count else { return nil }
        return numbers + Array(repeating: 0, count: 3 - numbers.count)
    }

    private static func launchedBefore(_ left: ConnectReturnInstance, _ right: ConnectReturnInstance) -> Bool {
        if let earlier = left.launchDate, let started = right.launchDate, earlier != started { return earlier < started }
        return left.processID < right.processID
    }
}
