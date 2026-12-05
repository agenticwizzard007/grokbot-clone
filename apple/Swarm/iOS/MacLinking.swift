#if os(iOS)
import SwiftUI
import WebKit

// Linking this iPhone to the user's Mac (docs/phone-mac-control.md): so.swarms.app://link links and the
// native QR scanner that the server's /link page asks for. Either way the token only goes to the server's own
// /link page, which asks the user to confirm before anything is linked.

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

@MainActor
final class MacLinkCenter: NSObject, ObservableObject, WKScriptMessageHandler {
    static let shared = MacLinkCenter()
    /// The one message the web page may send: open the camera scanner. It carries no data.
    static let messageName = "swarmScanner"
    @Published var scanning = false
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

    /// so.swarms.app://link?t=... (from SwarmApp's onOpenURL) and https://<server>/link#t=... links.
    @discardableResult
    func open(_ url: URL, model: AppModel) -> Bool {
        self.model = model
        guard let token = MacLink.token(in: url, server: model.server) else { return false }
        openPage(token: token)
        return true
    }

    /// The server's /link page, with a token to confirm or at a step ("enter" or "paste").
    func openPage(token: String? = nil, step: String? = nil) {
        scanning = false
        guard let model, let target = MacLink.page(server: model.server, token: token, step: step) else { return }
        model.failure = nil
        model.webView.load(URLRequest(url: target))
    }
}
#endif
