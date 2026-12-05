#if os(iOS)
import SwiftUI
import WebKit

// Linking this iPhone to the user's Mac (docs/phone-mac-control.md). Entry points live in IOSShell.swift:
// the "Link a Mac" and "Your Mac" app menu items, the Mac and phone section in Server settings, so.swarms.app://link
// links, and the native QR scanner the server's /link page asks for. A token only ever goes to the server's
// own /link page, which asks the user to confirm before anything is linked.

/// Applied inside IOSShell: presents the scanner and makes the /link page's "Scan a QR code" available.
struct MacLinking: ViewModifier {
    @ObservedObject var model: AppModel
    @ObservedObject private var center = MacLinkCenter.shared

    func body(content: Content) -> some View {
        content
            .onAppear { center.install(on: model) }
            .fullScreenCover(isPresented: $center.scanning) {
                LinkScannerView(
                    onScan: { text in
                        guard let token = MacLink.token(scanned: text, server: model.server) else { return false }
                        center.openPage(token: token)
                        return true
                    },
                    onEnterCode: { center.openPage(step: "enter") },
                    onPasteLink: { center.openPage(step: "paste") },
                    onClose: { center.scanning = false })
            }
    }
}

/// "Mac and phone" in the native Server settings sheet: the linked Mac, Control your Mac, Unlink this phone.
struct LinkedMacSection: View {
    @ObservedObject private var center = MacLinkCenter.shared
    @State private var status: LinkedMacStatus?
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        Section {
            if let status, status.linked {
                LabeledContent("Linked Mac", value: status.macName ?? "Your Mac")
                    .accessibilityIdentifier("linked-mac-name")
                LabeledContent("Status", value: status.state)
                LabeledContent("This phone", value: status.deviceName ?? "Linked")
                Button("Control your Mac", systemImage: "laptopcomputer") { center.openYourMac() }
                Button("Unlink this phone", systemImage: "xmark.circle", role: .destructive) {
                    guard let id = status.deviceId else { return }
                    busy = true
                    Task {
                        if await center.unlink(deviceId: id) { self.status = await center.linkedStatus() } else { error = "Couldn\u{2019}t unlink. Try again from Your Mac." }
                        busy = false
                    }
                }
                .disabled(busy)
            } else {
                Button("Link a Mac", systemImage: "laptopcomputer.and.iphone") { center.openPage() }
                    .accessibilityIdentifier("link-a-mac")
            }
            if let error { Text(error).foregroundStyle(.red) }
        } header: { Text("Mac and phone") } footer: {
            Text("Link this phone to your Mac to see and control it, and to run agents on it with the Mac\u{2019}s Claude Code or Codex plan. On the Mac, linked phones are in Settings, Phone.")
        }
        .task { status = await center.linkedStatus() }
    }
}

struct LinkedMacStatus {
    let linked: Bool
    let deviceId: String?
    let deviceName: String?
    let macName: String?
    let online: Bool
    let stopped: Bool
    var state: String { stopped ? "Stopped" : online ? "Online" : "Offline" }

    init?(json: String) {
        guard let data = json.data(using: .utf8), let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        let device = root["device"] as? [String: Any], mac = root["mac"] as? [String: Any]
        linked = root["linked"] as? Bool ?? false
        deviceId = device?["id"] as? String
        deviceName = device?["name"] as? String
        macName = mac?["name"] as? String
        online = mac?["online"] as? Bool ?? false
        stopped = mac?["stopped"] is [String: Any]
    }
}

@MainActor
final class MacLinkCenter: NSObject, ObservableObject, WKScriptMessageHandler {
    static let shared = MacLinkCenter()
    /// The one message the web page may send: open the camera scanner. It carries no data.
    static let messageName = "swarmScanner"
    @Published var scanning = false
    /// Set once this app has opened a /link page (for example from an so.swarms.app://link link at launch).
    private(set) var openedLinkPage = false
    private weak var model: AppModel?

    func install(on model: AppModel) {
        self.model = model
        let controller = model.webView.configuration.userContentController
        controller.removeScriptMessageHandler(forName: Self.messageName)
        controller.add(self, name: Self.messageName)
    }

    nonisolated func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        MainActor.assumeIsolated {
            // Only the Swarm server's own /link page, in the main frame, may open the scanner.
            guard let model, message.frameInfo.isMainFrame, let page = message.frameInfo.request.url, model.server.contains(page),
                  page.path.trimmingCharacters(in: CharacterSet(charactersIn: "/")) == "link" else { return }
            scanning = true
        }
    }

    /// so.swarms.app://link?t=... (IOSShell's onOpenURL) and https://<server>/link#t=... links.
    @discardableResult
    func open(_ url: URL, model: AppModel) -> Bool {
        self.model = model
        guard let token = MacLink.token(in: url, server: model.server) else { return false }
        openPage(token: token)
        return true
    }

    /// "Link a Mac" from the app menu.
    func openPage(model: AppModel) {
        self.model = model
        openPage()
    }

    /// The server's /link page: Link another computer, with a token to confirm or at a step ("enter" or "paste").
    func openPage(token: String? = nil, step: String? = nil) {
        scanning = false
        guard let model, let target = MacLink.page(server: model.server, token: token, step: step) else { return }
        load(target, in: model)
    }

    /// "Your Mac": the phone's Mac section of the web app.
    func openYourMac(model: AppModel? = nil) {
        if let model { self.model = model }
        guard let model, var parts = URLComponents(url: model.server.url, resolvingAgainstBaseURL: false) else { return }
        parts.path = "/"
        parts.query = nil
        parts.fragment = "settings/mac"
        if let target = parts.url { load(target, in: model) }
    }

    private func load(_ target: URL, in model: AppModel) {
        model.showingSettings = false
        model.failure = nil
        if target.path == "/link" { openedLinkPage = true }
        model.webView.load(URLRequest(url: MacLink.freshLoad(target, from: model.webView.url)))
    }

    /// The linked Mac, read with this app's own Swarm session (only while a Swarm page is open).
    func linkedStatus() async -> LinkedMacStatus? {
        guard let model, let page = model.webView.url, model.server.contains(page) else { return nil }
        let script = "const r = await fetch('/api/mac/status', { credentials: 'include', cache: 'no-store' }); return r.ok ? await r.text() : null;"
        guard let text = try? await model.webView.callAsyncJavaScript(script, contentWorld: .defaultClient) as? String else { return nil }
        return LinkedMacStatus(json: text)
    }

    /// Unlink this phone (the server ends its control at once and signs out a session the link created).
    func unlink(deviceId: String) async -> Bool {
        guard let model, let page = model.webView.url, model.server.contains(page) else { return false }
        let script = "const r = await fetch('/api/mac/devices/' + encodeURIComponent(id), { method: 'DELETE', credentials: 'include' }); return r.ok;"
        let ok = (try? await model.webView.callAsyncJavaScript(script, arguments: ["id": deviceId], contentWorld: .defaultClient)) as? Bool ?? false
        if ok { model.reload() }
        return ok
    }
}
#endif
