#if DEBUG
import Foundation
import UserNotifications
#if os(macOS)
import AppKit
import WebKit
#endif

/// Debug builds only: switches for testing needs-you notifications (S24). Release builds do not
/// compile this file. Launch arguments, read through the argument domain:
///   -NeedsYouNotificationsForceOn YES        post notifications even when the server flag is off
///   -NeedsYouNotificationsAssumeDenied YES   act as if notifications are off in system settings
///                                            (the PAR-64 XCUITest; a simulator cannot be reset to
///                                            "not allowed" once a test has allowed them)
/// On macOS, when the parity launch smoke runs the notify scenario (tests/fixtures/parity-scenarios/
/// notify.mts), NeedsYouMacSmoke below drives the notifier instead of the 30 second loop.
enum NeedsYouDebug {
    static var forceOn: Bool { UserDefaults.standard.bool(forKey: "NeedsYouNotificationsForceOn") }
    static var assumeDenied: Bool { UserDefaults.standard.bool(forKey: "NeedsYouNotificationsAssumeDenied") }

    /// The value after `name` in the launch arguments.
    static func argument(_ name: String, in arguments: [String] = CommandLine.arguments) -> String? {
        guard let i = arguments.lastIndex(of: name), i + 1 < arguments.count else { return nil }
        return arguments[i + 1]
    }

    static var macSmoke: Bool {
        #if os(macOS)
        return argument("--parity-scenario") == "notify" && argument("--parity-server") != nil
        #else
        return false
        #endif
    }
}

#if os(macOS)
/// The Mac notify smoke (PAR-57, PAR-65), run by `scripts/mac-release/unsigned-build.sh parity-smoke notify`.
/// With the demo account's page loaded it:
///   1. closes the window (the app keeps running in the menu bar),
///   2. gets provisional notification permission (no prompt on a CI runner); when macOS refuses it
///      because the Debug build is unsigned, posts to RecordingNeedsYouPoster and says so in the result,
///   3. polls needs-you once: one notification is posted and delivered for the seeded question,
///   4. polls again: nothing new is posted (once per item id),
///   5. answers the question the way the web app does (POST /api/bots/:id/cards/:seq/answer),
///   6. polls again: the delivered notification is removed,
///   7. reopens the window, writes notify-result.json next to parity-result.json and adds
///      "Notification posted and cleared" to the page, which the shared smoke expects. On a failure
///      it adds "Notify smoke failed: <reason>" instead, so the shared smoke fails with that on screen.
/// Stands in for the system center when macOS refuses an unsigned Debug build: keeps what was
/// posted and removed, so the smoke still checks the poller, dedupe and clearing end to end.
@MainActor
final class RecordingNeedsYouPoster: NeedsYouPoster {
    private(set) var shown: [String: (title: String, body: String)] = [:]

    func permission() async -> NeedsYouPermission { .allowed }
    func requestAuthorization() async -> Bool { true }
    func delivered() async -> [String] { Array(shown.keys) }
    func post(identifier: String, title: String, body: String, thread: String, userInfo: [String: Any]) async throws {
        shown[identifier] = (title, body)
    }
    func remove(_ identifiers: [String]) { identifiers.forEach { shown[$0] = nil } }
}

@MainActor
enum NeedsYouMacSmoke {
    static let passed = "Notification posted and cleared"

    static func run(model: AppModel, notifier: NeedsYouNotifier) async {
        var result: [String: Any] = ["scenario": "notify"]
        let center = UNUserNotificationCenter.current()

        func finish(_ failure: String?) async {
            result["ok"] = failure == nil
            if let failure { result["error"] = failure }
            result["posted"] = notifier.postedCount
            result["cleared"] = notifier.clearedCount
            notifier.openMainWindow?()
            try? await Task.sleep(nanoseconds: 1_000_000_000)
            write(result)
            AppLog.write("Notify smoke \(failure == nil ? "passed" : "failed")")
            _ = try? await model.webView.callAsyncJavaScript("""
                const p = document.createElement('p');
                p.id = 'notify-smoke';
                p.textContent = text;
                p.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:2147483647;margin:0;padding:6px 10px;background:#fff;color:#000;font:13px system-ui';
                document.body.appendChild(p);
                """, arguments: ["text": failure.map { "Notify smoke failed: \($0)" } ?? passed], in: nil, contentWorld: .page)
        }

        // The page is signed in and shows the demo account.
        guard await waitFor(90, { await pageText(model.webView).contains("Helper Bot") }) else { return await finish("the page did not load") }

        // 1. Close the window; the menu bar item keeps the app running.
        let windows = NSApplication.shared.windows.filter { $0.isVisible && $0.canBecomeMain }
        windows.forEach { $0.close() }
        try? await Task.sleep(nanoseconds: 1_000_000_000)
        let closed = !windows.isEmpty && !NSApplication.shared.windows.contains { $0.isVisible && $0.canBecomeMain }
        result["windowClosed"] = closed
        guard closed else { return await finish("the window did not close") }

        // 2. Provisional permission delivers quietly to Notification Center without a prompt. macOS
        // refuses any permission to an unsigned build (the runner builds the Debug app with
        // CODE_SIGNING_ALLOWED=NO): then the notifier posts to a recording center instead, and the
        // result says that system delivery was not checked.
        do {
            result["provisional"] = try await center.requestAuthorization(options: [.alert, .sound, .provisional])
            result["systemDelivery"] = "checked"
        } catch let error as NSError where error.domain == UNErrorDomain && error.code == UNError.Code.notificationsNotAllowed.rawValue {
            notifier.poster = RecordingNeedsYouPoster()
            result["systemDelivery"] = "not checked: macOS refused notifications to this unsigned Debug build (UNErrorDomain 1); posted to a recording center"
        } catch {
            return await finish("notification permission: \(error.localizedDescription)")
        }
        await notifier.refreshPermission()
        result["permission"] = "\(notifier.permission)"

        // 3. One notification for the seeded question.
        await notifier.pass()
        guard notifier.enabled else { return await finish("the server did not turn notifications on") }
        guard notifier.postedCount == 1, let item = notifier.lastPosted, let seq = item.seq else {
            return await finish("posted \(notifier.postedCount) notifications, expected 1 (\(notifier.lastError ?? "no error"))")
        }
        let identifier = NeedsYouNotice.identifier(for: item.id)
        result["item"] = item.id
        result["title"] = NeedsYouNotice.title(botName: item.botName)
        result["body"] = NeedsYouNotice.body(item.title)
        guard await waitFor(10, { await notifier.poster.delivered().contains(identifier) }) else { return await finish("the notification was not delivered") }
        result["deliveredWithWindowClosed"] = true

        // 4. Once per item id.
        await notifier.pass()
        guard notifier.postedCount == 1 else { return await finish("a second poll posted the item again") }

        // 5. Answer the question as the web app does.
        let status = try? await model.webView.callAsyncJavaScript("""
            const response = await fetch('/api/bots/' + encodeURIComponent(bot) + '/cards/' + Number(seq) + '/answer', {
              method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ answer: 'Harbor Hall' }),
            });
            return response.status;
            """, arguments: ["bot": item.botId, "seq": seq], in: nil, contentWorld: .page)
        guard (status as? NSNumber)?.intValue == 200 else { return await finish("answering the question returned \(String(describing: status))") }

        // 6. The next poll removes the delivered notification.
        await notifier.pass()
        guard notifier.clearedCount == 1 else { return await finish("cleared \(notifier.clearedCount) notifications, expected 1") }
        guard await waitFor(10, { !(await notifier.poster.delivered().contains(identifier)) }) else { return await finish("the notification was still delivered") }
        await finish(nil)
    }

    private static func waitFor(_ seconds: TimeInterval, _ check: () async -> Bool) async -> Bool {
        let deadline = Date().addingTimeInterval(seconds)
        repeat {
            if await check() { return true }
            try? await Task.sleep(nanoseconds: 500_000_000)
        } while Date() < deadline
        return false
    }

    private static func pageText(_ webView: WKWebView) async -> String {
        await withCheckedContinuation { continuation in
            webView.evaluateJavaScript("document.body ? document.body.innerText : ''") { value, _ in
                continuation.resume(returning: value as? String ?? "")
            }
        }
    }

    private static func write(_ result: [String: Any]) {
        let folder = URL(fileURLWithPath: NeedsYouDebug.argument("--parity-out") ?? FileManager.default.currentDirectoryPath, isDirectory: true)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        if let data = try? JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted, .sortedKeys]) {
            try? data.write(to: folder.appendingPathComponent("notify-result.json"))
        }
    }
}
#endif
#endif
