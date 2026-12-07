#if DEBUG && os(macOS)
import AppKit
import Foundation
import WebKit

/// Debug builds only: the Mac parity launch smoke (PAR-60, tests/fixtures/parity-scenarios).
/// `scripts/mac-release/unsigned-build.sh parity-smoke` starts the local demo server with
/// `--scenario <name>` and runs the Debug app with these arguments:
///
///   --parity-server http://127.0.0.1:8797   the demo server (plain HTTP on localhost only)
///   --parity-scenario smoke                  the scenario it was seeded with
///   --parity-info <file>                     the server's --info file (session, fragment, expect)
///   --parity-expect <text>                   expected text, repeatable (replaces the info file's list)
///   --parity-session <token>                 overrides the info file's session
///   --parity-fragment <route>                overrides the info file's hash route
///   --parity-out <dir>                       where parity-result.json and parity-<scenario>.png go
///   --parity-timeout <seconds>               default 90
///
/// The app loads the page, waits for it to finish loading, checks every expected text is in the
/// page's innerText, writes the result and a snapshot, then exits 0 when all were found, 1 when one
/// is missing and 2 when the arguments or the setup are wrong. Release builds do not compile this
/// file, and the Mac build workflow checks the Release binary has none of these strings.
enum MacParityLaunch {
    struct Options: Equatable {
        var server: URL
        var scenario: String
        var session: String
        var fragment: String
        var expect: [String]
        var out: URL
        var timeout: TimeInterval
    }

    enum OptionError: Error, CustomStringConvertible {
        case invalid(String)
        var description: String { if case .invalid(let message) = self { return message }; return "" }
    }

    @MainActor private static var started = false

    /// nil when the app was not started for a parity smoke (no --parity-server).
    static func parse(_ arguments: [String]) throws -> Options? {
        func values(_ name: String) -> [String] {
            arguments.indices.compactMap { i in arguments[i] == name && i + 1 < arguments.count ? arguments[i + 1] : nil }
        }
        guard let serverText = values("--parity-server").last else { return nil }
        guard let server = URL(string: serverText), server.scheme == "http", let host = server.host,
              ["127.0.0.1", "localhost"].contains(host), server.user == nil, server.query == nil else {
            throw OptionError.invalid("--parity-server must be a plain HTTP localhost address, such as http://127.0.0.1:8797")
        }
        var info: [String: Any] = [:]
        if let path = values("--parity-info").last {
            guard let data = FileManager.default.contents(atPath: path),
                  let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                throw OptionError.invalid("--parity-info \(path) is not a readable JSON file")
            }
            info = object
        }
        guard let scenario = values("--parity-scenario").last ?? info["scenario"] as? String,
              scenario.range(of: "^[a-z0-9][a-z0-9-]{0,62}$", options: .regularExpression) != nil else {
            throw OptionError.invalid("--parity-scenario takes a scenario name such as smoke")
        }
        if let seeded = info["scenario"] as? String, seeded != scenario {
            throw OptionError.invalid("The info file is for scenario \(seeded), not \(scenario)")
        }
        let session = values("--parity-session").last ?? info["session"] as? String ?? ""
        guard session.range(of: "^[A-Za-z0-9_-]{1,128}$", options: .regularExpression) != nil else {
            throw OptionError.invalid("No valid session: pass --parity-info or --parity-session")
        }
        let fragment = (values("--parity-fragment").last ?? info["fragment"] as? String ?? "").replacingOccurrences(of: "#", with: "")
        let flagged = values("--parity-expect")
        let expect = (flagged.isEmpty ? (info["expect"] as? [String] ?? []) : flagged).filter { !$0.isEmpty }
        guard !expect.isEmpty else { throw OptionError.invalid("No expected texts: pass --parity-info or --parity-expect") }
        let out = URL(fileURLWithPath: values("--parity-out").last ?? FileManager.default.currentDirectoryPath, isDirectory: true)
        let timeout = values("--parity-timeout").last.flatMap(TimeInterval.init) ?? 90
        return Options(server: server, scenario: scenario, session: session, fragment: fragment, expect: expect, out: out, timeout: max(5, timeout))
    }

    @MainActor
    static func run(model: AppModel) async {
        guard !started else { return }
        let options: Options
        do {
            guard let parsed = try parse(CommandLine.arguments) else { return }
            options = parsed
        } catch {
            started = true
            finish(nil, result: ["ok": false, "error": "\(error)"], code: 2)
            return
        }
        started = true
        // An argument-domain preference alone does not change WKWebView appearance on every macOS.
        // Apply it only for this Debug parity process and verify the rendered theme below.
        let expectedTheme = UserDefaults.standard.string(forKey: "AppleInterfaceStyle") == "Dark" ? "dark" : "light"
        let appearance = NSAppearance(named: expectedTheme == "dark" ? .darkAqua : .aqua)
        NSApp.appearance = appearance
        model.webView.appearance = appearance
        let began = Date()
        AppLog.write("Parity smoke \(options.scenario) on \(AppLog.origin(of: options.server))")
        // Point the app at the demo server. The launcher also passes -serverAddress (argument domain,
        // not saved); changeServer saves the address, so the saved choice is put back right away.
        let defaults = UserDefaults.standard, key = "serverAddress"
        let saved = defaults.persistentDomain(forName: Bundle.main.bundleIdentifier ?? "")?[key] as? String
        do { try model.changeServer(options.server.absoluteString) } catch {
            finish(options, result: ["ok": false, "error": "Server address rejected: \(error.localizedDescription)"], code: 2)
            return
        }
        if let saved { defaults.set(saved, forKey: key) } else { defaults.removeObject(forKey: key) }
        let host = options.server.host ?? "127.0.0.1"
        guard let cookie = HTTPCookie(properties: [.name: "swarm_session", .value: options.session, .domain: host, .path: "/"]) else {
            finish(options, result: ["ok": false, "error": "Could not make the session cookie"], code: 2)
            return
        }
        await model.webView.configuration.websiteDataStore.httpCookieStore.setCookie(cookie)
        var components = URLComponents(url: model.server.url, resolvingAgainstBaseURL: false)!
        if !options.fragment.isEmpty { components.fragment = options.fragment }
        guard let target = components.url else {
            finish(options, result: ["ok": false, "error": "Could not build the page address"], code: 2)
            return
        }
        model.failure = nil
        model.loading = true
        model.webView.load(URLRequest(url: target))

        let deadline = began.addingTimeInterval(options.timeout)
        var loaded = false
        var missing = options.expect
        var renderedTheme = ""
        while Date() < deadline {
            try? await Task.sleep(nanoseconds: 500_000_000)
            if !loaded {
                loaded = !model.webView.isLoading && !model.loading && model.webView.url.map { model.server.contains($0) } == true
                if !loaded { continue }
            }
            let text = (await innerText(of: model.webView)).lowercased()
            missing = options.expect.filter { !text.contains($0.lowercased()) }
            renderedTheme = (try? await model.webView.evaluateJavaScript("document.documentElement.dataset.theme || ''")) as? String ?? ""
            if renderedTheme != expectedTheme { missing.append("Expected theme: \(expectedTheme), rendered: \(renderedTheme)") }
            if options.scenario == "connect-plan" {
                let ready = (try? await model.webView.evaluateJavaScript("!!document.querySelector('.model-pill[aria-busy=\"false\"][aria-label*=\"Uses your Claude\"]')")) as? Bool ?? false
                if !ready { missing.append("Usable plan catalog") }
            }
            if missing.isEmpty { break }
        }
        let shot = await snapshot(of: model.webView, to: options.out.appendingPathComponent("parity-\(options.scenario).png"))
        let ok = loaded && missing.isEmpty
        finish(options, result: [
            "expectedTheme": expectedTheme, "renderedTheme": renderedTheme,
            "ok": ok, "loaded": loaded, "missing": missing, "failure": model.failure.map { $0 as Any } ?? NSNull(),
            "screenshot": shot.map { $0 as Any } ?? NSNull(), "seconds": Int(Date().timeIntervalSince(began)),
        ], code: ok ? 0 : 1)
    }

    @MainActor
    private static func innerText(of webView: WKWebView) async -> String {
        await withCheckedContinuation { continuation in
            webView.evaluateJavaScript("document.body ? document.body.innerText : ''") { value, _ in
                continuation.resume(returning: value as? String ?? "")
            }
        }
    }

    @MainActor
    private static func snapshot(of webView: WKWebView, to file: URL) async -> String? {
        let image: NSImage? = await withCheckedContinuation { continuation in
            webView.takeSnapshot(with: nil) { image, _ in continuation.resume(returning: image) }
        }
        guard let image, let tiff = image.tiffRepresentation, let bitmap = NSBitmapImageRep(data: tiff),
              let png = bitmap.representation(using: .png, properties: [:]) else { return nil }
        try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        return (try? png.write(to: file)) == nil ? nil : file.path
    }

    /// Writes parity-result.json (to --parity-out, or the working directory) and exits.
    @MainActor
    private static func finish(_ options: Options?, result: [String: Any], code: Int32) {
        var body = result
        if let options {
            body["scenario"] = options.scenario
            body["server"] = AppLog.origin(of: options.server)
            body["fragment"] = options.fragment
            body["expect"] = options.expect
        }
        let folder = options?.out ?? URL(fileURLWithPath: FileManager.default.currentDirectoryPath, isDirectory: true)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        if let data = try? JSONSerialization.data(withJSONObject: body, options: [.prettyPrinted, .sortedKeys]) {
            try? data.write(to: folder.appendingPathComponent("parity-result.json"))
            FileHandle.standardOutput.write(data)
            FileHandle.standardOutput.write(Data("\n".utf8))
        }
        AppLog.write("Parity smoke finished with exit code \(code)")
        exit(code)
    }
}
#endif
