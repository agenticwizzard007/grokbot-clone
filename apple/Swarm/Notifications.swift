import Combine
import SwiftUI
import UserNotifications
import WebKit
#if os(iOS)
import BackgroundTasks
import UIKit
#else
import AppKit
#endif

// Local notifications for runs that need a person (PAR-57, PAR-64, PAR-65; S24).
//
// While the app runs (iOS in the foreground, the Mac app whether or not its window is open) it
// polls GET /api/needs-you every 30 seconds with the web view's own session cookie, read from
// the WKWebsiteDataStore cookie store and never stored anywhere else. iOS also registers a
// background app refresh, which the system runs when it chooses.
//
// Each new item gets one local notification, "<Bot> needs you" with the item's title (redacted,
// at most 140 characters), at most once per item id. When the item leaves needs-you its delivered
// notification is removed. The permission prompt appears the first time an item exists, never at
// launch. Tapping a notification opens the bot's conversation at the card.
//
// The server switches this on per account with the native_notifications flag (off by default):
// GET /api/needs-you then carries `nativeNotifications: 'on'` (or 'log', where the app only records
// what it would have posted). Debug builds can force it on with -NeedsYouNotificationsForceOn YES.
// With the flag off the app shows no settings row, asks nothing and posts nothing; it checks the
// flag again every five minutes.
//
// Remote push (PAR-58, S28), iOS only: once notifications are allowed, the poller asks
// GET /api/push/config (at most every six hours). That route exists only while the server's
// remote_push flag is on for the account (off by default, so the request ends in a 404 and nothing
// else happens). On 'on' the app registers for remote notifications and sends its device token to
// POST /api/push/devices. A remote push carries the item's id, so the poller treats it as that
// item's notification: no second local one, and it is removed when the item is resolved. The token
// is never logged or stored by the app. Real sends need the Push Notifications capability and an
// Apple push key on the server; until then registration fails quietly.

@MainActor
final class NeedsYouNotifier: ObservableObject {
    static let shared = NeedsYouNotifier()
    /// Also listed in Configuration/iOS-Info.plist (BGTaskSchedulerPermittedIdentifiers).
    nonisolated static let refreshTaskID = "so.swarms.app.needs-you-refresh"
    static let pollSeconds: UInt64 = 30
    static let disabledPollSeconds: UInt64 = 300

    /// The server (or a Debug default) has notifications on for this account.
    @Published private(set) var enabled = false
    @Published private(set) var permission: NeedsYouPermission = .unknown
    /// Counters and the last posted item, for the Debug notify smoke.
    private(set) var postedCount = 0
    private(set) var clearedCount = 0
    private(set) var lastPosted: NeedsYouItem?
    private(set) var lastError: String?
    /// Reopens the Mac window after it was closed (set by NotificationsMount).
    var openMainWindow: (() -> Void)?

    private weak var model: AppModel?
    private var loop: Task<Void, Never>?
    private var passing = false
    private var pendingTarget: NeedsYouTarget?
    private var loggedNew: Set<String> = []
    private var observers: [NSObjectProtocol] = []
    private let delegate = NeedsYouNotificationDelegate()
    /// The system notification center. The Debug Mac smoke swaps in a recording one when macOS
    /// refuses an unsigned Debug build (NotificationsDebug.swift).
    var poster: NeedsYouPoster = SystemNeedsYouPoster()
    private static var installed = false

    /// Called once from SwarmApp.init, before launch finishes, so a tap that launches the app reaches
    /// the delegate and iOS can register its background refresh.
    static func install() {
        guard !installed else { return }
        installed = true
        UNUserNotificationCenter.current().delegate = shared.delegate
        #if os(iOS)
        registerBackgroundRefresh()
        #endif
    }

    /// Called when the root view appears (again after the Mac window reopens).
    func attach(_ model: AppModel) {
        let first = self.model == nil
        self.model = model
        if first {
            observeApp()
            #if DEBUG && os(macOS)
            if NeedsYouDebug.macSmoke {
                Task { await NeedsYouMacSmoke.run(model: model, notifier: self) }
                return
            }
            #endif
            restartLoop()
        }
        if let target = pendingTarget {
            pendingTarget = nil
            open(target)
        }
    }

    // MARK: Polling

    private func restartLoop() {
        loop?.cancel()
        loop = Task { [weak self] in
            await self?.waitForFirstPage()
            while !Task.isCancelled {
                guard let self else { return }
                await self.pass()
                let seconds = self.enabled ? Self.pollSeconds : Self.disabledPollSeconds
                try? await Task.sleep(nanoseconds: seconds * 1_000_000_000)
            }
        }
    }

    private func stopLoop() {
        loop?.cancel()
        loop = nil
    }

    /// The first check waits for the page, so a prompt never covers the app while it starts.
    private func waitForFirstPage() async {
        for _ in 0..<40 {
            if let model, !model.loading, let url = model.webView.url, model.server.contains(url) { return }
            try? await Task.sleep(nanoseconds: 500_000_000)
        }
    }

    /// One poll: read needs-you, ask for permission when the first item exists, post new items
    /// and remove notifications for items that are gone.
    func pass() async {
        guard !passing else { return }
        passing = true
        defer { passing = false }
        let address = currentAddress()
        guard let response = await fetch(address) else { return }
        var mode = response.mode
        #if DEBUG
        if NeedsYouDebug.forceOn { mode = .on }
        #endif
        enabled = mode == .on
        if mode == .log {
            let fresh = Set(response.items.map(\.id)).subtracting(loggedNew)
            if !fresh.isEmpty { AppLog.write("Needs you: would notify \(fresh.count) new item(s) (log only)") }
            loggedNew.formUnion(fresh)
            return
        }
        guard mode == .on else { return }

        await refreshPermission()
        if permission == .notDetermined, !response.items.isEmpty, canPrompt {
            let granted = await poster.requestAuthorization()
            AppLog.write(granted ? "Notifications allowed" : "Notifications not allowed")
            await refreshPermission()
        }

        let delivered = await poster.delivered()
        let defaults = UserDefaults.standard
        var notified = NotifiedIDs.load(from: defaults)
        let plan = NeedsYouPlan.make(items: response.items, notified: notified, delivered: delivered)
        if !plan.remove.isEmpty {
            poster.remove(plan.remove)
            clearedCount += plan.remove.count
        }
        if permission == .allowed {
            for item in plan.post {
                guard let target = NeedsYouTarget(item: item) else { notified.insert(item.id); continue }
                do {
                    try await poster.post(identifier: NeedsYouNotice.identifier(for: item.id), title: NeedsYouNotice.title(botName: item.botName),
                                          body: NeedsYouNotice.body(item.title), thread: NeedsYouNotice.prefix + target.botID, userInfo: target.userInfo)
                    notified.insert(item.id)
                    postedCount += 1
                    lastPosted = item
                } catch {
                    lastError = error.localizedDescription
                    AppLog.write("Could not post a notification (\((error as NSError).domain) \((error as NSError).code))")
                }
            }
            for id in plan.skip { notified.insert(id) }
        }
        notified.save(to: defaults)
        if !plan.post.isEmpty || !plan.remove.isEmpty {
            AppLog.write("Needs you: \(response.items.count) waiting, \(plan.post.count) new, \(plan.remove.count) cleared")
        }
        #if os(iOS)
        if permission == .allowed { await checkRemotePush(address) }
        #endif
    }

    #if os(iOS)
    // MARK: Remote push (S28)

    private var remoteCheckedAt: Date?

    /// Asks the server whether to register for remote pushes. 404 (remote_push off) ends it here.
    private func checkRemotePush(_ address: ServerAddress) async {
        if let last = remoteCheckedAt, Date().timeIntervalSince(last) < RemotePush.recheckSeconds { return }
        guard let result = await send(address, path: "api/push/config") else { return }
        remoteCheckedAt = Date()
        guard result.status == 200, let config = try? JSONDecoder().decode(RemotePushConfig.self, from: result.data), config.shouldRegister else { return }
        UIApplication.shared.registerForRemoteNotifications()
    }

    /// The device token from the app delegate, sent to the server for this account. 409 means
    /// another account on the server holds this device; the app does nothing more about it.
    func registerRemoteToken(_ token: Data) async {
        #if DEBUG
        let sandbox = true
        #else
        let sandbox = false
        #endif
        guard let body = try? JSONSerialization.data(withJSONObject: RemotePush.registrationBody(token: token, sandbox: sandbox)) else { return }
        guard let result = await send(currentAddress(), path: "api/push/devices", method: "POST", body: body) else { return }
        switch result.status {
        case 200, 201: AppLog.write("Remote notifications registered")
        case 409: AppLog.write("Remote notifications: this device is registered to another account")
        default: AppLog.write("Remote notifications not registered (\(result.status))")
        }
    }
    #endif

    private var canPrompt: Bool {
        #if os(iOS)
        return UIApplication.shared.applicationState == .active
        #else
        return true
        #endif
    }

    private func currentAddress() -> ServerAddress {
        if let model { return model.server }
        let saved = UserDefaults.standard.string(forKey: "serverAddress") ?? ServerAddress.defaultURL.absoluteString
        return (try? ServerAddress(saved, allowLocalHTTP: AppModel.allowsLocalHTTP)) ?? (try! ServerAddress(ServerAddress.defaultURL.absoluteString))
    }

    /// GET /api/needs-you with the web view's session cookie. No cookie, no request.
    private func fetch(_ address: ServerAddress) async -> NeedsYouResponse? {
        guard let result = await send(address, path: "api/needs-you"), result.status == 200 else { return nil }
        return try? JSONDecoder().decode(NeedsYouResponse.self, from: result.data)
    }

    /// One request to the server's own origin with the web view's session cookie. No cookie, no
    /// request. Returns the body and status, or nil when it failed or the server address changed.
    private func send(_ address: ServerAddress, path: String, method: String = "GET", body: Data? = nil) async -> (data: Data, status: Int)? {
        let store = model?.webView.configuration.websiteDataStore.httpCookieStore ?? WKWebsiteDataStore.default().httpCookieStore
        let cookies = await store.allCookies()
        guard let host = address.url.host,
              let cookie = cookies.first(where: { $0.name == "swarm_session" && $0.domain.trimmingCharacters(in: CharacterSet(charactersIn: ".")) == host }) else { return nil }
        var request = URLRequest(url: address.url.appendingPathComponent(path), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        request.httpMethod = method
        request.setValue("swarm_session=\(cookie.value)", forHTTPHeaderField: "Cookie")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        let session = URLSession(configuration: configuration)
        defer { session.finishTasksAndInvalidate() }
        do {
            // Redirects are refused, so the cookie only ever goes to the server's own origin.
            let (data, response) = try await session.data(for: request, delegate: NeedsYouNoRedirect())
            guard let http = response as? HTTPURLResponse,
                  let url = http.url, address.contains(url), currentAddress() == address else { return nil }
            return (data: data, status: http.statusCode)
        } catch {
            return nil
        }
    }

    // MARK: Permission

    func refreshPermission() async {
        #if DEBUG
        if NeedsYouDebug.assumeDenied { permission = .denied; return }
        #endif
        permission = await poster.permission()
    }

    // MARK: Opening a card

    /// Opens the bot's conversation at the card's row.
    func open(_ target: NeedsYouTarget) {
        guard let model else { pendingTarget = target; return }
        #if os(macOS)
        NSApplication.shared.activate(ignoringOtherApps: true)
        openMainWindow?()
        #endif
        model.showingSettings = false
        let hash = "#" + target.fragment
        let onPage = model.failure == nil && !model.webView.isLoading && model.webView.url.map { model.server.contains($0) } == true
        if onPage {
            model.webView.evaluateJavaScript("window.location.hash = \(Self.jsString(hash));", completionHandler: nil)
        } else {
            var components = URLComponents(url: model.server.url, resolvingAgainstBaseURL: false)!
            components.fragment = target.fragment
            guard let url = components.url else { return }
            model.failure = nil
            model.loading = true
            model.webView.load(URLRequest(url: url))
        }
        AppLog.write("Opened a needs-you notification")
        guard let seq = target.scrollSeq else { return }
        Task { [weak model] in
            for _ in 0..<60 {
                guard let model else { return }
                if !model.webView.isLoading, !model.loading { break }
                try? await Task.sleep(nanoseconds: 500_000_000)
            }
            _ = try? await model?.webView.callAsyncJavaScript(NeedsYouTarget.scrollScript, arguments: ["botId": target.botID, "seq": seq], in: nil, contentWorld: .page)
        }
    }

    private static func jsString(_ value: String) -> String {
        let data = (try? JSONSerialization.data(withJSONObject: [value])) ?? Data("[\"\"]".utf8)
        return String(String(decoding: data, as: UTF8.self).dropFirst().dropLast())
    }

    // MARK: App state

    private func observeApp() {
        let notifications = NotificationCenter.default
        #if os(iOS)
        observers.append(notifications.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
            Task { @MainActor in NeedsYouNotifier.shared.becameActive() }
        })
        observers.append(notifications.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { _ in
            Task { @MainActor in NeedsYouNotifier.shared.enteredBackground() }
        })
        #else
        observers.append(notifications.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
            Task { @MainActor in await NeedsYouNotifier.shared.refreshPermission() }
        })
        #endif
    }

    #if os(iOS)
    private func becameActive() {
        if loop == nil { restartLoop() }
        Task { await refreshPermission() }
    }

    /// iOS polls only in the foreground; in the background it asks for an app refresh.
    private func enteredBackground() {
        stopLoop()
        if enabled { Self.scheduleBackgroundRefresh() }
    }

    nonisolated private static func registerBackgroundRefresh() {
        _ = BGTaskScheduler.shared.register(forTaskWithIdentifier: refreshTaskID, using: nil) { task in
            let work = Task { @MainActor in
                await NeedsYouNotifier.shared.pass()
                if NeedsYouNotifier.shared.enabled { NeedsYouNotifier.scheduleBackgroundRefresh() }
            }
            task.expirationHandler = { work.cancel() }
            Task {
                await work.value
                task.setTaskCompleted(success: !work.isCancelled)
            }
        }
    }

    nonisolated private static func scheduleBackgroundRefresh() {
        let request = BGAppRefreshTaskRequest(identifier: refreshTaskID)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        do { try BGTaskScheduler.shared.submit(request) } catch {
            AppLog.write("Background refresh not scheduled (\((error as NSError).code))")
        }
    }
    #endif
}

/// Where notifications go: the system notification center in the app.
@MainActor
protocol NeedsYouPoster: AnyObject {
    func permission() async -> NeedsYouPermission
    func requestAuthorization() async -> Bool
    /// Identifiers of the notifications still shown.
    func delivered() async -> [String]
    func post(identifier: String, title: String, body: String, thread: String, userInfo: [String: Any]) async throws
    /// Removes delivered and pending notifications.
    func remove(_ identifiers: [String])
}

@MainActor
final class SystemNeedsYouPoster: NeedsYouPoster {
    private let center = UNUserNotificationCenter.current()
    /// Request identifiers of delivered remote pushes, by the item identifier they stand for (S28).
    private var remoteRequests: [String: [String]] = [:]

    func permission() async -> NeedsYouPermission {
        switch await center.notificationSettings().authorizationStatus {
        case .notDetermined: return .notDetermined
        case .denied: return .denied
        default: return .allowed
        }
    }

    func requestAuthorization() async -> Bool {
        (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) ?? false
    }

    /// A remote push is listed under its item's identifier (RemotePush.noticeIdentifier).
    func delivered() async -> [String] {
        var remote: [String: [String]] = [:]
        var identifiers: [String] = []
        for notification in await center.deliveredNotifications() {
            let request = notification.request
            let identifier = RemotePush.noticeIdentifier(requestIdentifier: request.identifier, userInfo: request.content.userInfo)
            if identifier != request.identifier { remote[identifier, default: []].append(request.identifier) }
            identifiers.append(identifier)
        }
        remoteRequests = remote
        return identifiers
    }

    func post(identifier: String, title: String, body: String, thread: String, userInfo: [String: Any]) async throws {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        content.threadIdentifier = thread
        content.userInfo = Dictionary(uniqueKeysWithValues: userInfo.map { (AnyHashable($0.key), $0.value) })
        try await center.add(UNNotificationRequest(identifier: identifier, content: content, trigger: nil))
    }

    func remove(_ identifiers: [String]) {
        let all = identifiers + identifiers.flatMap { remoteRequests[$0] ?? [] }
        center.removeDeliveredNotifications(withIdentifiers: all)
        center.removePendingNotificationRequests(withIdentifiers: identifiers)
    }
}

/// Shows needs-you notifications while the app is in front, and routes taps.
final class NeedsYouNotificationDelegate: NSObject, UNUserNotificationCenterDelegate {
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler(notification.request.identifier.hasPrefix(NeedsYouNotice.prefix) ? [.banner, .list, .sound] : [])
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        if response.actionIdentifier == UNNotificationDefaultActionIdentifier,
           let target = NeedsYouTarget(userInfo: response.notification.request.content.userInfo) {
            Task { @MainActor in NeedsYouNotifier.shared.open(target) }
        }
        completionHandler()
    }
}

#if os(iOS)
/// Receives the Apple device token (S28). Installed by SwarmApp with UIApplicationDelegateAdaptor.
/// Registration only starts when the server's remote_push flag is on (NeedsYouNotifier.checkRemotePush).
final class RemotePushAppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        Task { @MainActor in await NeedsYouNotifier.shared.registerRemoteToken(deviceToken) }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        AppLog.write("Remote notifications not available (\((error as NSError).code))")
    }
}
#endif

/// Keeps the session cookie on the server's origin: redirects are not followed.
final class NeedsYouNoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

/// Mounted once on the root content view (SwarmApp.swift). The notifier itself is app wide, so
/// closing the Mac window does not stop it.
struct NotificationsMount: ViewModifier {
    let model: AppModel
    #if os(macOS)
    @Environment(\.openWindow) private var openWindow
    #endif

    func body(content: Content) -> some View {
        content.onAppear {
            #if os(macOS)
            let open = openWindow
            NeedsYouNotifier.shared.openMainWindow = { open(id: "main") }
            #endif
            NeedsYouNotifier.shared.attach(model)
        }
    }
}

/// The "Notifications" row in Server settings (iOS IOSSettingsSections, Mac ServerSettings).
/// Shown only when notifications are on for this account.
struct NotificationsSettingsSection: View {
    @ObservedObject private var notifier = NeedsYouNotifier.shared

    var body: some View {
        if notifier.enabled {
            Section {
                LabeledContent("Notifications", value: notifier.permission.label)
                    .accessibilityIdentifier("notifications-status")
                if let detail = notifier.permission.detail {
                    Text(detail).font(.callout).foregroundStyle(.secondary)
                        .accessibilityIdentifier("notifications-detail")
                }
                #if os(macOS)
                Text(NeedsYouCopy.macRunning).font(.callout).foregroundStyle(.secondary)
                #endif
            }
            .task { await notifier.refreshPermission() }
        }
    }
}
