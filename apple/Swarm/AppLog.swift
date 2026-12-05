import Foundation
import os

/// A small, privacy-safe startup log. Lines go to the unified log (Console.app,
/// subsystem so.swarms.app) and, on macOS, to ~/Library/Logs/Swarm/Swarm.log so a
/// tester can attach it to a bug report. Only the server origin and the outcome
/// are logged: never paths, query strings, cookies or tokens.
enum AppLog {
    static let maxFileBytes = 512 * 1024
    private static let logger = Logger(subsystem: "so.swarms.app", category: "startup")
    private static let queue = DispatchQueue(label: "so.swarms.app.log")

    /// The scheme, host and port of a server URL, with everything else removed.
    static func origin(of url: URL) -> String {
        guard let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased(), !host.isEmpty else { return "unknown server" }
        let shownHost = host.contains(":") ? "[\(host)]" : host
        if let port = url.port { return "\(scheme)://\(shownHost):\(port)" }
        return "\(scheme)://\(shownHost)"
    }

    static func connecting(to url: URL) -> String { "Connecting to \(origin(of: url))" }

    static func line(_ message: String, at date: Date = Date()) -> String {
        let stamp = ISO8601DateFormatter.string(from: date, timeZone: TimeZone(identifier: "UTC")!, formatOptions: [.withInternetDateTime])
        return "\(stamp) \(message.replacingOccurrences(of: "\n", with: " "))\n"
    }

    static var fileURL: URL? {
        #if os(macOS)
        FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask).first?
            .appendingPathComponent("Logs/Swarm/Swarm.log")
        #else
        nil
        #endif
    }

    static func write(_ message: String) {
        logger.notice("\(message, privacy: .public)")
        NSLog("Swarm: %@", message)
        guard let file = fileURL else { return }
        let text = line(message)
        queue.async { append(text, to: file) }
    }

    static func append(_ text: String, to file: URL, limit: Int = maxFileBytes) {
        let manager = FileManager.default
        try? manager.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        // Start over rather than grow without bound.
        if let size = (try? manager.attributesOfItem(atPath: file.path))?[.size] as? Int, size > limit {
            try? manager.removeItem(at: file)
        }
        guard let data = text.data(using: .utf8) else { return }
        if let handle = try? FileHandle(forWritingTo: file) {
            defer { try? handle.close() }
            _ = try? handle.seekToEnd()
            try? handle.write(contentsOf: data)
        } else {
            try? data.write(to: file, options: .atomic)
        }
    }
}
