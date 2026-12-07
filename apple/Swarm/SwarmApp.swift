import Combine
import SwiftUI
import WebKit
#if os(macOS)
import AppKit
#endif

@main
struct SwarmApp: App {
    #if os(iOS)
    @UIApplicationDelegateAdaptor(SwarmPushAppDelegate.self) private var pushDelegate
    #endif
    @StateObject private var model = AppModel()
    @Environment(\.scenePhase) private var scenePhase
    #if os(macOS)
    @Environment(\.openWindow) private var openWindow
    @NSApplicationDelegateAdaptor(ConnectReturnAppDelegate.self) private var connectReturnDelegate
    #if !SWARM_APP_STORE
    @StateObject private var updates = MacUpdates()
    #endif
    #endif

    // Needs-you notifications (Notifications.swift): the tap delegate and the iOS background refresh.
    init() { NeedsYouNotifier.install() }

    var body: some Scene {
        #if os(macOS)
        Window("Swarm", id: "main") { content }
        .defaultSize(width: 1200, height: 800)
        .commands {
            #if !SWARM_APP_STORE
            CommandGroup(after: .appInfo) {
                Button("Check for Updates...") { updates.checkForUpdates() }
                    .disabled(!updates.canCheckForUpdates)
            }
            #endif
            CommandGroup(replacing: .appSettings) {
                Button("Computer & Device Access…") { openWindow(id: "main"); model.showComputerSettings() }.keyboardShortcut(",")
                Button("Server Settings…") { model.showingSettings = true }
            }
            CommandMenu("Mac Control") {
                MacControlMenu(control: model.macControl) { openWindow(id: "main"); model.showComputerSettings() }
            }
            CommandGroup(after: .toolbar) {
                Button("Reload Swarm") { model.reload() }.keyboardShortcut("r")
                Button("Go Home") { model.loadHome() }.keyboardShortcut("h", modifiers: [.command, .shift])
            }
        }
        #if !SWARM_APP_STORE
        Window("Set up Mac access", id: "mac-access") {
            MacControlOnboardingView(control: model.macControl)
        }.windowResizability(.contentSize)
        #endif
        MenuBarExtra {
            MacControlMenu(control: model.macControl) {
                NSApplication.shared.activate(ignoringOtherApps: true)
                openWindow(id: "main")
                model.showComputerSettings()
            }
            Divider()
            Button("Quit Swarm") { NSApplication.shared.terminate(nil) }
        } label: {
            MacControlMenuLabel(control: model.macControl)
                // This stays mounted when the main window is closed, including in a forwarded copy.
                .onReceive(connectReturnDelegate.$pendingURL.compactMap { $0 }.receive(on: RunLoop.main)) { url in
                    connectReturnDelegate.pendingURL = nil
                    openWindow(id: "main")
                    model.connected(url)
                }
        }
        #else
        WindowGroup("Swarm") { content }
        #endif
    }

    private var content: some View {
        ContentView(model: model)
            .onChange(of: scenePhase) { _, phase in if phase == .active { model.resume() } }
            .modifier(NotificationsMount(model: model))
            #if os(macOS) && !SWARM_APP_STORE
            .task { if model.macControl.offerOnboarding() { openWindow(id: "mac-access") } }
            #endif
            #if DEBUG && os(macOS)
            // Debug only: the parity launch smoke (--parity-server ...); does nothing without those arguments.
            .task { await MacParityLaunch.run(model: model) }
            #endif
            #if os(iOS)
            .modifier(IOSShell(model: model))
            .onReceive(VoiceShortcutCenter.shared.$pending) { request in
                if let request {
                    VoiceShortcutCenter.shared.consume(request)
                    model.startMainAgentVoice(request)
                }
            }
            #endif
            #if os(iOS)
            .onOpenURL { url in
                // Only the browser authentication session may exchange sign-in credentials.
                if ConnectReturn.isCallback(url) { model.connected(url) }
                IOSShell.openURL(url, model: model)
            }
            #endif
    }
}

#if os(macOS)
@MainActor
final class ConnectReturnAppDelegate: NSObject, NSApplicationDelegate, ObservableObject {
    @Published var pendingURL: URL?
    private var finishedLaunching = false

    func applicationDidFinishLaunching(_ notification: Notification) { finishedLaunching = true }

    func application(_ application: NSApplication, open urls: [URL]) {
        // LaunchServices delivers launch URLs before applicationDidFinishLaunching.
        // Normal launches and links received by an already open app keep their window.
        for url in urls where ConnectReturn.isCallback(url) {
            if handoffToRunningInstance(url) { return }
            pendingURL = url
        }
    }

    private func handoffToRunningInstance(_ url: URL) -> Bool {
        guard !finishedLaunching, let bundle = NSRunningApplication.current.bundleIdentifier else { return false }
        func instance(_ app: NSRunningApplication) -> ConnectReturnInstance {
            ConnectReturnInstance(processID: app.processIdentifier, bundleIdentifier: app.bundleIdentifier,
                                  launchDate: app.launchDate, buildVersion: buildVersion(of: app))
        }
        let running = NSWorkspace.shared.runningApplications.filter { !$0.isTerminated && $0.bundleIdentifier == bundle }
        guard let pid = ConnectReturnDuplicate.target(for: url, isColdStart: !finishedLaunching,
                  current: instance(.current), running: running.map(instance)),
              let other = running.first(where: { $0.processIdentifier == pid }), let appURL = other.bundleURL else { return false }
        if #available(macOS 14.0, *) { other.activate() }
        else { other.activate(options: [.activateAllWindows, .activateIgnoringOtherApps]) }
        // Address the running copy explicitly rather than resolving the shared scheme again.
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.createsNewApplicationInstance = false
        NSWorkspace.shared.open([url], withApplicationAt: appURL, configuration: configuration) { [weak self] opened, error in
            DispatchQueue.main.async {
                guard ConnectReturnDuplicate.canTerminate(currentPID: NSRunningApplication.current.processIdentifier,
                          targetPID: pid, openedPID: opened?.processIdentifier,
                          targetIsRunning: !other.isTerminated && opened?.isTerminated == false,
                          errorOccurred: error != nil) else {
                    self?.pendingURL = url
                    NSApplication.shared.activate()
                    return
                }
                NSApplication.shared.terminate(nil)
            }
        }
        return true
    }

    private func buildVersion(of app: NSRunningApplication) -> String? {
        if app.processIdentifier == NSRunningApplication.current.processIdentifier {
            return Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String
        }
        guard let bundleURL = app.bundleURL, let executableURL = app.executableURL, let launched = app.launchDate else { return nil }
        let infoURL = bundleURL.appendingPathComponent("Contents/Info.plist")
        // Do not identify a process by metadata or an executable replaced after it launched.
        for url in [infoURL, executableURL] {
            guard let values = try? url.resourceValues(forKeys: [.contentModificationDateKey]),
                  let modified = values.contentModificationDate, modified <= launched else { return nil }
        }
        guard let data = try? Data(contentsOf: infoURL),
              let info = (try? PropertyListSerialization.propertyList(from: data, options: [], format: nil)) as? [String: Any],
              info["CFBundleIdentifier"] as? String == app.bundleIdentifier else { return nil }
        return info["CFBundleVersion"] as? String
    }
}
#endif

struct ContentView: View {
    @ObservedObject var model: AppModel

    var body: some View {
        NavigationStack {
            ZStack {
                WebContent(webView: model.webView, voice: model.nativeVoice)
                    #if os(iOS)
                    // The page pads itself with env(safe-area-inset-bottom), so it can draw under the home indicator.
                    .ignoresSafeArea(.container, edges: .bottom)
                    #endif
                if let failure = model.failure {
                    VStack(spacing: 18) {
                        Image(systemName: "wifi.exclamationmark").font(.system(size: 40)).foregroundStyle(.secondary)
                        Text("Let’s reconnect").font(.title2.bold())
                        Text(failure).multilineTextAlignment(.center).foregroundStyle(.secondary)
                        Button("Try again") { model.loadHome() }.buttonStyle(.borderedProminent)
                        Button("Server settings") { model.showingSettings = true }
                    }
                    .padding(32).frame(maxWidth: .infinity, maxHeight: .infinity).background(.background)
                }
            }
            .overlay(alignment: .top) {
                if (model.loading || model.signingIn) && model.failure == nil { ProgressView().padding(10).background(.regularMaterial, in: Capsule()).padding(8) }
            }
            #if os(iOS)
            .overlay(alignment: .bottom) {
                if let message = model.voiceShortcutMessage {
                    HStack(spacing: 12) {
                        Text(message).font(.callout)
                        Spacer(minLength: 0)
                        Button("Cancel") { model.cancelVoiceShortcut() }
                    }
                    .padding(16).background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16)).padding(12)
                }
            }
            #endif
            .navigationTitle("Swarm")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            .modifier(IOSComputerScreenMount(model: model))
            #endif
            .toolbar {
                ToolbarItemGroup(placement: .automatic) {
                    Menu {
                        #if os(iOS)
                        Button("Talk to Swarm", systemImage: "waveform") { VoiceShortcutCenter.shared.request() }
                        IOSAppMenuItems(model: model)
                        #endif
                        #if os(macOS)
                        Button("Computer & Device Access…", systemImage: "desktopcomputer") { model.showComputerSettings() }
                        #endif
                        Button("Home", systemImage: "house") { model.loadHome() }
                        Button("Reload", systemImage: "arrow.clockwise") { model.reload() }
                        Button("Server settings", systemImage: "network") { model.showingSettings = true }
                    } label: { Image(systemName: "ellipsis.circle").accessibilityLabel("App controls") }
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 720, minHeight: 520)
        #endif
        .sheet(isPresented: $model.showingSettings) { ServerSettings(model: model) }
        .alert("Swarm", isPresented: Binding(get: { model.notice != nil }, set: { if !$0 { model.notice = nil } })) {
            Button("OK") { model.notice = nil }
        } message: { Text(model.notice ?? "") }
        #if os(iOS)
        .sheet(item: $model.sharedFile) { file in ShareFile(url: file.url) }
        #endif
    }
}

struct ServerSettings: View {
    @ObservedObject var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var address = ""
    @State private var error: String?
    @State private var confirmClear = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("https://swarm.example.com", text: $address)
                        .autocorrectionDisabled()
                        #if os(iOS)
                        .keyboardType(.URL).textInputAutocapitalization(.never)
                        #endif
                    if let error { Text(error).foregroundStyle(.red) }
                } header: { Text("Swarm server") } footer: {
                    Text("Connect to the same server you use in your browser. Your bots and conversations stay on that server.")
                }
                Section {
                    Button("Clear local sign-in data", role: .destructive) { confirmClear = true }
                } footer: { Text("Removes saved sessions and website settings from this app for every server. Your bots and conversations are kept.") }
                #if os(iOS)
                IOSSettingsSections()
                #else
                NotificationsSettingsSection()
                #endif
                Section {
                    Text("Swarm · Swarms.so").foregroundStyle(.secondary)
                    Text("Bots keep working on your server when this app is closed. Voice calls need the app to stay open.").font(.callout).foregroundStyle(.secondary)
                }
            }
            .formStyle(.grouped)
            .navigationTitle("Server settings")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Connect") {
                        do { try model.changeServer(address); dismiss() } catch { self.error = error.localizedDescription }
                    }.disabled(address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
        #if os(macOS)
        .frame(width: 480, height: 440)
        #endif
        .onAppear { address = model.server.url.absoluteString }
        .confirmationDialog("Clear this app’s saved sessions and website settings?", isPresented: $confirmClear, titleVisibility: .visible) {
            Button("Clear local data", role: .destructive) { model.clearWebsiteData(); dismiss() }
        }
    }
}

#if os(macOS)
struct WebContent: NSViewRepresentable {
    let webView: WKWebView
    let voice: NativeVoiceBridge
    func makeCoordinator() -> NativeVoiceBridge { voice }
    func makeNSView(context: Context) -> WKWebView { voice.pageCommitted(); return webView }
    func updateNSView(_ view: WKWebView, context: Context) {}
    static func dismantleNSView(_ view: WKWebView, coordinator: NativeVoiceBridge) { coordinator.stopForNavigation() }
}
#else
struct WebContent: UIViewRepresentable {
    let webView: WKWebView
    let voice: NativeVoiceBridge
    func makeCoordinator() -> NativeVoiceBridge { voice }
    func makeUIView(context: Context) -> WKWebView { voice.pageCommitted(); return webView }
    func updateUIView(_ view: WKWebView, context: Context) {}
    static func dismantleUIView(_ view: WKWebView, coordinator: NativeVoiceBridge) { coordinator.stopForNavigation() }
}
struct ShareFile: UIViewControllerRepresentable {
    let url: URL
    func makeUIViewController(context: Context) -> UIActivityViewController {
        let controller = UIActivityViewController(activityItems: [url], applicationActivities: nil)
        controller.completionWithItemsHandler = { _, _, _, _ in try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
        return controller
    }
    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}
#endif
