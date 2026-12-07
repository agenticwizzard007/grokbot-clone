import SwiftUI
import WebKit
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// PAR-56: "Connect a plan to start", shown natively when the signed-in account has no plan and no key.
// The server decides (GET /api/native/connect-prompt, behind the native_connect_prompt flag, the same
// signal as the web connect prompt) and ConnectPromptVisibility.swift holds the copy and the rule.
// Mount points: one line in IOSShell (iPhone and iPad) and one in MacControlSettingsHost (Mac).

/// The prompt card. One layout; the variant picks the copy and the two buttons.
struct ConnectPromptView: View {
    enum Variant { case phone, mac }

    let variant: Variant
    let primary: () -> Void
    let secondary: () -> Void

    private var message: String { variant == .phone ? ConnectPromptCopy.Phone.body : ConnectPromptCopy.Mac.body }
    private var primaryLabel: String { variant == .phone ? ConnectPromptCopy.Phone.primary : ConnectPromptCopy.Mac.primary }
    private var secondaryLabel: String { variant == .phone ? ConnectPromptCopy.Phone.secondary : ConnectPromptCopy.Mac.secondary }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(ConnectPromptCopy.title)
                .font(.headline)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("connect-prompt-title")
            Text(message)
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("connect-prompt-body")
            HStack(spacing: 10) {
                Button(primaryLabel, action: primary)
                    .buttonStyle(.borderedProminent)
                    .accessibilityIdentifier("connect-prompt-primary")
                Button(secondaryLabel, action: secondary)
                    .buttonStyle(.bordered)
                    .accessibilityIdentifier("connect-prompt-secondary")
            }
            #if os(iOS)
            .controlSize(.large)
            #endif
            .padding(.top, 4)
        }
        .padding(16)
        #if os(macOS)
        .frame(width: 460, alignment: .leading)
        #else
        .frame(maxWidth: 520, alignment: .leading)
        #endif
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(Color.primary.opacity(0.1), lineWidth: 1))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("connect-prompt")
    }
}

/// Reads the server's answer with the open page's own Swarm session and keeps `visible` current:
/// checked on page loads, on returning to the foreground, on leaving Settings or the Link a Mac page,
/// and every 30 seconds while visible. Never changes anything on the server.
@MainActor
final class ConnectPromptController: ObservableObject {
    enum Platform: String { case ios, mac }

    @Published private(set) var visible = false
    let platform: Platform
    private(set) var status: ConnectPromptStatus?
    /// Called when `visible` changes (the Mac host adds or removes its overlay).
    var onChange: ((Bool) -> Void)?
    /// Called after every completed check.
    var onChecked: (() -> Void)?

    private weak var webView: WKWebView?
    private var address: () -> ServerAddress? = { nil }
    private var failure: () -> Bool = { false }
    private var statusServer: ServerAddress?
    private var lastPage: URL?
    private var observations: [NSKeyValueObservation] = []
    private var foreground: NSObjectProtocol?
    private var recheck: Task<Void, Never>?
    private var checking = false
    private var pending = false

    /// One per app for its lifetime (the iOS shell's state object, the Mac host's singleton); the
    /// observers and the recheck hold it weakly.
    init(platform: Platform) { self.platform = platform }

    func attach(to webView: WKWebView, address: @escaping () -> ServerAddress?, failure: @escaping () -> Bool = { false }) {
        guard self.webView !== webView else { return }
        self.webView = webView
        self.address = address
        self.failure = failure
        lastPage = webView.url
        observations = [
            webView.observe(\.isLoading, options: [.new]) { [weak self] view, _ in
                Task { @MainActor [weak self] in
                    guard let self, !view.isLoading else { return }
                    if ConnectPromptVisibility.shouldCheck(.pageLoaded) { self.check() }
                }
            },
            webView.observe(\.url, options: [.new]) { [weak self] view, _ in
                Task { @MainActor [weak self] in self?.pageChanged(view.url) }
            },
        ]
        #if os(macOS)
        let name = NSApplication.didBecomeActiveNotification
        #else
        let name = UIApplication.willEnterForegroundNotification
        #endif
        if let foreground { NotificationCenter.default.removeObserver(foreground) }
        foreground = NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, ConnectPromptVisibility.shouldCheck(.foreground) else { return }
                self.check()
            }
        }
        if !webView.isLoading { check() }
    }

    /// Asks the server again. A check already running is followed by one more, never run alongside.
    func check() {
        guard !checking else { pending = true; return }
        guard let webView, let server = address(), let page = webView.url, server.contains(page), !webView.isLoading else { update(); return }
        checking = true
        let script = "const parts = location.hash.slice(1).split('/'); const bot = parts[0] === 'bot' ? decodeURIComponent(parts[1] || '') : ''; const r = await fetch(path + '?platform=' + platform + (bot ? '&bot=' + encodeURIComponent(bot) : ''), { credentials: 'include', cache: 'no-store' }); return r.ok ? await r.text() : '';"
        Task { @MainActor [weak self] in
            let answer: String?
            do {
                answer = try await webView.callAsyncJavaScript(script, arguments: ["path": ConnectPromptVisibility.path, "platform": self?.platform.rawValue ?? "ios"], contentWorld: .defaultClient) as? String
            } catch {
                answer = nil
            }
            guard let self else { return }
            self.checking = false
            // A thrown read (the page navigated away mid-request) is unknown: keep the last answer. A server
            // without the route, a signed out page or an error answers '' and hides the prompt.
            if let answer, self.address() == server, webView.url == page {
                self.status = ConnectPromptStatus(json: answer)
                self.statusServer = server
            }
            self.update()
            self.onChecked?()
            if self.pending { self.pending = false; self.check() }
        }
    }

    private func pageChanged(_ page: URL?) {
        let previous = lastPage
        lastPage = page
        if previous?.fragment != page?.fragment || ConnectPromptVisibility.shouldCheck(.leftConnectRoute(from: previous, to: page)) { check() } else { update() }
    }

    private func update() {
        let server = address()
        if statusServer != server { status = nil; statusServer = nil }
        let now = ConnectPromptVisibility.visible(status: status, page: webView?.url, server: server, failure: failure())
        if now != visible {
            visible = now
            onChange?(now)
        }
        if visible {
            guard recheck == nil else { return }
            let seconds = status?.recheck ?? ConnectPromptVisibility.defaultRecheck
            recheck = Task { @MainActor [weak self] in
                while !Task.isCancelled {
                    try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
                    guard !Task.isCancelled, let self else { return }
                    guard ConnectPromptVisibility.shouldCheck(.timer(visible: self.visible)) else { self.recheck = nil; return }
                    self.check()
                }
            }
        } else {
            recheck?.cancel()
            recheck = nil
        }
    }

    /// Settings, Models & access on this server (the same tab the web connect prompt opens). With a
    /// provider, its row is brought into view and its Connect sheet opened, where its sign in starts.
    func openSettings(provider: String? = nil) {
        guard let webView, let server = address(), let target = ConnectPromptVisibility.settingsTarget(server: server) else { return }
        if let page = webView.url, server.contains(page), !webView.isLoading {
            // Same page: change the route only, so unsent drafts and the open session stay as they are.
            Task { @MainActor in
                _ = try? await webView.callAsyncJavaScript("location.hash = '#' + fragment;", arguments: ["fragment": ConnectPromptVisibility.settingsFragment], contentWorld: .defaultClient)
            }
        } else {
            webView.load(URLRequest(url: target))
        }
        update()
        guard let provider = provider.flatMap(ConnectPromptVisibility.provider) else { return }
        Task { @MainActor [weak self] in
            // Wait for the Settings page (up to 10 s), then let the page script find the provider's row.
            for _ in 0..<40 {
                if let page = webView.url, server.contains(page), !webView.isLoading,
                   page.fragment == ConnectPromptVisibility.settingsFragment { break }
                try? await Task.sleep(nanoseconds: 250_000_000)
            }
            guard self != nil, let page = webView.url, server.contains(page) else { return }
            _ = try? await webView.callAsyncJavaScript(Self.focusProvider, arguments: ["provider": provider], contentWorld: .defaultClient)
        }
    }

    /// Runs in the page's own isolated world: up to 6 s for the provider's row on Models & access, then
    /// scrolls to it and presses its Connect button (absent when that plan is already connected).
    private static let focusProvider = """
    for (let i = 0; i < 60; i++) {
      const row = document.querySelector('[data-provider="' + provider + '"]');
      const button = row ? [...row.querySelectorAll('button')].find(b => b.textContent.trim() === 'Connect') : null;
      if (row && (!button || !button.disabled)) { row.scrollIntoView({ block: 'center' }); if (button) button.click(); return true; }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return false;
    """
}

#if os(iOS)
/// iPhone and iPad: the prompt docked at the bottom over the page. Mounted once in IOSShell.
struct ConnectPromptMount: ViewModifier {
    @ObservedObject var model: AppModel
    @StateObject private var prompt = ConnectPromptController(platform: .ios)

    func body(content: Content) -> some View {
        content
            .onAppear {
                let model = self.model
                prompt.attach(to: model.webView, address: { [weak model] in model?.server }, failure: { [weak model] in model?.failure != nil })
            }
            .onChange(of: model.failure) { _, _ in prompt.check() }
            .overlay(alignment: .bottom) {
                if prompt.visible && model.failure == nil {
                    ConnectPromptView(
                        variant: .phone,
                        // The existing link flow: scan the QR code on the Mac, enter its code, or paste its link.
                        primary: { MacLinkCenter.shared.scanning = true },
                        secondary: { prompt.openSettings() })
                        .padding(.horizontal, 12).padding(.bottom, 12)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
            .animation(.easeOut(duration: 0.2), value: prompt.visible)
    }
}
#endif

#if os(macOS)
/// Mac: the prompt over the bottom of the web view. Installed once from MacControlSettingsHost.
@MainActor
final class ConnectPromptMacHost {
    static let shared = ConnectPromptMacHost()

    let controller = ConnectPromptController(platform: .mac)
    private weak var webView: WKWebView?
    private lazy var hosting: NSHostingView<ConnectPromptView> = {
        let view = NSHostingView(rootView: ConnectPromptView(
            variant: .mac,
            // The Mac app has no native CLI sign in, so this opens Models & access on that provider's Connect sheet.
            primary: { [weak self] in self?.controller.openSettings(provider: "claude") },
            secondary: { [weak self] in self?.controller.openSettings(provider: "codex") }))
        view.translatesAutoresizingMaskIntoConstraints = false
        return view
    }()

    func install(on webView: WKWebView, address: @escaping () -> ServerAddress?) {
        self.webView = webView
        controller.onChange = { [weak self] visible in self?.place(visible) }
        controller.onChecked = { [weak self] in self?.probe() }
        controller.attach(to: webView, address: address)
    }

    private func place(_ visible: Bool) {
        guard let webView else { return }
        guard visible else { hosting.removeFromSuperview(); return }
        guard hosting.superview !== webView else { return }
        webView.addSubview(hosting, positioned: .above, relativeTo: nil)
        NSLayoutConstraint.activate([
            hosting.centerXAnchor.constraint(equalTo: webView.centerXAnchor),
            hosting.bottomAnchor.constraint(equalTo: webView.bottomAnchor, constant: -24),
        ])
    }

    /// Debug builds only, during the Mac parity smoke (tests/fixtures/parity-scenarios connect and
    /// connect-plan): the shared Mac check reads the page's text, so after each check one line in the
    /// page says whether the native card is on screen. Release builds do not compile it.
    private func probe() {
        #if DEBUG
        guard CommandLine.arguments.contains("--parity-scenario"), controller.status != nil, let webView else { return }
        let shown = hosting.superview === webView
        let script = """
        let line = document.getElementById('swarm-native-connect-probe');
        if (!line) { line = document.createElement('div'); line.id = 'swarm-native-connect-probe'; line.style.cssText = 'position:fixed;left:8px;top:8px;z-index:2147483647;font:11px monospace;background:#fff;color:#000;pointer-events:none'; document.body.appendChild(line); }
        line.textContent = text;
        """
        Task { @MainActor in
            _ = try? await webView.callAsyncJavaScript(script, arguments: ["text": "Native connect prompt: \(shown ? "shown" : "hidden")"], contentWorld: .defaultClient)
        }
        #endif
    }
}
#endif
