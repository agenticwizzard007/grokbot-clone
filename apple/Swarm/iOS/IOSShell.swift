#if os(iOS)
import Combine
import Network
import SwiftUI
import UIKit
import WebKit

// iPhone and iPad only additions to the shared web shell. Everything here lives in
// apple/Swarm/iOS so the shared files (AppModel.swift, SwarmApp.swift) only carry
// one call site each.

/// Applied once to the root content view on iOS.
struct IOSShell: ViewModifier {
    @ObservedObject var model: AppModel
    @StateObject private var network = NetworkStatus()

    /// so.swarms.app links for iOS, called from the app's single onOpenURL handler in SwarmApp (SwiftUI delivers a
    /// URL to one handler, so there is only one). so.swarms.app://link?t=... opens Link another computer.
    @MainActor
    static func openURL(_ url: URL, model: AppModel) {
        guard url.scheme?.lowercased() == MacLink.appScheme, url.host?.lowercased() == "link" else { return }
        let opened = MacLinkCenter.shared.open(url, model: model)
        AppLog.write(opened ? "Opened a Mac link" : "Ignored a Mac link that is not valid")
    }

    func body(content: Content) -> some View {
        content
            .onAppear { WebViewRefresh.install(on: model) }
            // Link this phone to a Mac: the camera scanner (MacLinking.swift); so.swarms.app://link links arrive in openURL above.
            .modifier(MacLinking(model: model))
            // PAR-56: "Connect a plan to start" when the account has no plan (ConnectPromptView.swift).
            .modifier(ConnectPromptMount(model: model))
            // When the connection comes back while the reconnect screen is showing,
            // try again without waiting for a tap.
            .onChange(of: network.isOnline) { _, online in
                if online && model.failure != nil { model.loadHome() }
            }
            // A navigation that ends without committing a page (cancelled, or blocked by
            // WebKit) reports no error. Never leave an empty screen: offer to reconnect.
            .onChange(of: model.loading) { _, loading in
                guard !loading else { return }
                Task { @MainActor in
                    try? await Task.sleep(nanoseconds: 1_500_000_000)
                    if !model.loading, model.failure == nil, !model.webView.isLoading, model.webView.url == nil {
                        model.failure = "Couldn\u{2019}t reach Swarm. Check your connection and server address, then try again."
                    }
                }
            }
            .overlay(alignment: .top) {
                if !network.isOnline && model.failure == nil {
                    Label("You're offline", systemImage: "wifi.slash")
                        .font(.footnote.weight(.semibold))
                        .padding(.horizontal, 12).padding(.vertical, 6)
                        .background(.regularMaterial, in: Capsule())
                        .padding(.top, 8)
                        .accessibilityIdentifier("offline-banner")
                }
            }
            #if DEBUG
            .task { await UITestLaunch.apply(to: model) }
            #endif
    }
}

/// Watches the device's network path so the shell can show an offline state and retry.
@MainActor
final class NetworkStatus: ObservableObject {
    @Published private(set) var isOnline = true
    private let monitor = NWPathMonitor()

    init() {
        monitor.pathUpdateHandler = { [weak self] path in
            let online = path.status == .satisfied
            Task { @MainActor in
                guard let self, self.isOnline != online else { return }
                self.isOnline = online
            }
        }
        monitor.start(queue: DispatchQueue(label: "so.swarms.app.network"))
    }

    deinit { monitor.cancel() }
}

/// Pull down on the page to refresh. While the app shows a loaded Swarm page this
/// asks the page to refresh its data (unsent drafts stay intact, the same event the
/// app sends when it returns from the background). Otherwise it reloads.
@MainActor
enum WebViewRefresh {
    static func install(on model: AppModel) {
        let scrollView = model.webView.scrollView
        guard scrollView.refreshControl == nil else { return }
        let control = UIRefreshControl()
        control.accessibilityLabel = "Refresh"
        control.addAction(UIAction { [weak model, weak control] _ in
            guard let model else { control?.endRefreshing(); return }
            if model.failure == nil, !model.webView.isLoading, let url = model.webView.url, model.server.contains(url) {
                model.resume()
            } else {
                model.reload()
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { control?.endRefreshing() }
        }, for: .valueChanged)
        scrollView.refreshControl = control
        scrollView.bounces = true
    }
}

// MARK: - Extension points for the iOS native menu and settings

/// Extra entries in the app controls menu (the ellipsis button) on iOS.
///
/// Extension point: the Mac linking work adds its "Link a Mac" entry here
/// (scan the QR code shown on the Mac with the camera, or type the code, then
/// control the linked Mac). Keep new iOS menu entries in this view so the shared
/// ContentView menu in SwarmApp.swift does not need to change again.
/// NSCameraUsageDescription is already declared in Configuration/iOS-Info.plist.
struct IOSAppMenuItems: View {
    @ObservedObject var model: AppModel

    var body: some View {
        // Link another computer: scan the QR code on the Mac, type its code or paste its link.
        Button("Link a Mac", systemImage: "laptopcomputer.and.iphone") { MacLinkCenter.shared.openPage(model: model) }
        // The linked Mac: live screen, take over, apps, agents and Stop.
        Button("Your Mac", systemImage: "laptopcomputer") { MacLinkCenter.shared.openYourMac(model: model) }
    }
}

/// Extra sections in the native Server settings sheet on iOS.
///
/// Extension point: a "Linked Mac" section (status, unlink) belongs here.
struct IOSSettingsSections: View {
    @AppStorage("serverAddress") private var serverAddress = ServerAddress.defaultURL.absoluteString
    @State private var privacyPolicy: URL?

    var body: some View {
        LinkedMacSection()
        // Needs-you notifications: On or Off, and how to turn them on (Notifications.swift).
        NotificationsSettingsSection()
        Section {
            LabeledContent("Version", value: AppVersion.display)
                .accessibilityIdentifier("app-version")
            if let privacyPolicy {
                Link("Privacy policy", destination: privacyPolicy)
                    .accessibilityIdentifier("privacy-policy")
            }
        } header: { Text("About this app") }
        .task(id: serverAddress) {
            privacyPolicy = nil
            guard let server = try? ServerAddress(serverAddress, allowLocalHTTP: AppModel.allowsLocalHTTP) else { return }
            let configuration = URLSessionConfiguration.ephemeral
            configuration.httpCookieStorage = nil
            configuration.httpShouldSetCookies = false
            let session = URLSession(configuration: configuration)
            defer { session.finishTasksAndInvalidate() }
            let request = URLRequest(url: server.url.appendingPathComponent("api/version"), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
            guard let (data, response) = try? await session.data(for: request), !Task.isCancelled,
                  let http = response as? HTTPURLResponse, [200, 503].contains(http.statusCode),
                  let value = try? JSONDecoder().decode(PublicPolicy.self, from: data),
                  let text = value.privacyPolicyUrl, let url = URL(string: text),
                  url.scheme == "https", url.host != nil, url.user == nil, url.password == nil else { return }
            privacyPolicy = url
        }
    }
}

private struct PublicPolicy: Decodable { let privacyPolicyUrl: String? }

enum AppVersion {
    static var display: String {
        let info = Bundle.main.infoDictionary ?? [:]
        let version = info["CFBundleShortVersionString"] as? String ?? "?"
        let build = info["CFBundleVersion"] as? String ?? "?"
        return "\(version) (\(build))"
    }
}
#endif
