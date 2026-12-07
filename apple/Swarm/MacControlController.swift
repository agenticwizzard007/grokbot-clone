#if os(macOS)
import AppKit
import ApplicationServices
import Carbon.HIToolbox
import Combine
import CoreGraphics
import Darwin
import WebKit
#if !SWARM_APP_STORE
import ServiceManagement
import IOKit.pwr_mgt
#endif

@MainActor
final class MacControlController: NSObject, ObservableObject, WKHTTPCookieStoreObserver {
    @Published var consent = MacControlConsent() {
        didSet { if !consent.complete && (running || restarting) { stop(message: "Access approval was withdrawn. Mac control stopped.") } }
    }
    @Published var browserEndpoint = "" {
        didSet {
            if browserEndpoint != oldValue {
                browserEndpointApproved = false
                if running || busy || restarting { stop(message: "The browser endpoint changed. Mac control stopped; review and approve again.") }
            }
        }
    }
    @Published var browserEndpointApproved = false {
        didSet {
            if !browserEndpointApproved && !browserEndpoint.isEmpty && (running || busy || restarting) {
                stop(message: "Browser attachment approval was withdrawn. Mac control stopped.")
            }
        }
    }
    @Published private(set) var accountLabel = "Not signed in"
    @Published private(set) var accountID = ""
    @Published private(set) var serverLabel: String
    @Published private(set) var stopping = false
    @Published private(set) var running = false { didSet { updateStopShortcut() } }
    @Published private(set) var connected = false { didSet { updateAwake() } }
    @Published private(set) var busy = false { didSet { updateStopShortcut() } }
    /// Which Bots are acting on this Mac now, from the companion's private status file.
    @Published private(set) var agentStatus = MacAgentStatus.idle { didSet { updateIndicator() } }
    /// An unexpected companion exit is being recovered (bounded, see MacControlRestartPolicy).
    @Published private(set) var restarting = false { didSet { updateStopShortcut() } }
    @Published private(set) var accessGranted = false
    @Published private(set) var savedPairing = false
    @Published private(set) var accessibilityAllowed = false
    @Published private(set) var screenRecordingAllowed = false
    @Published private(set) var message: String?
    @Published private(set) var failure: String?

    #if !SWARM_APP_STORE
    @Published private(set) var selectedComputer: String?
    var agentsRunOnLabel: String { "Agents run on: \(MacControlPolicy.agentComputerLabel(selected: selectedComputer))" }
    @Published private(set) var fullDiskAccess: MacPermissionState = .unknown
    @Published private(set) var automationAccess: MacPermissionState = .notAsked
    @Published private(set) var screenRestartSuggested = false
    @Published private(set) var connectAutomatically = false
    @Published private(set) var allowPhoneControl = true
    @Published var keepAwake = UserDefaults.standard.bool(forKey: "MacControlKeepAwake") {
        didSet { UserDefaults.standard.set(keepAwake, forKey: "MacControlKeepAwake"); updateAwake() }
    }
    @Published private(set) var awakeHeld = false
    @Published private(set) var loginEnabled = false
    @Published private(set) var loginStatus = "Off"
    private let awake = MacAwakeLease(power: MacSystemPowerAPI())
    private var nativeInput: FileHandle?
    private var loadedPreferencesScope: MacControlScope?
    private var reconnectChecked = Set<String>()
    private var onboardingOffered = false
    private var screenPrompted = false
    private var relaunching = false
    #endif

    private var address: ServerAddress
    private let api: MacControlAPI
    private let cookieStore: WKHTTPCookieStore
    private let tokens = MacControlTokenStore()
    private var identity: MacControlIdentity?
    private var child: Process?
    private let processLifecycle = MacControlProcessLifecycle()
    private var tokenFile: MacControlTokenFile?
    private var statusFile: MacControlStatusFile?
    private var operation: Task<Void, Never>?
    private var monitor: Task<Void, Never>?
    private var observers: [NSObjectProtocol] = []
    private var workspaceObservers: [NSObjectProtocol] = []
    private var generation = UUID()
    private var refreshing = false
    private var startedAt: Date?
    private var hasConnected = false
    /// Explicit Connect or a verified saved-grant relaunch authorizes bounded crash recovery.
    /// Stop, Disconnect and context changes clear it.
    private var sessionApproved = false
    private var restartAttempts = 0
    private var restartTask: Task<Void, Never>?
    private var connectedSince: Date?
    private var disconnectedSince: Date?
    private var wakeGraceUntil: Date?
    private var indicatorHide: Task<Void, Never>?
    private let indicator = MacAgentIndicator()
    private lazy var stopHotKey = MacStopHotKey { [weak self] in self?.stopNow() }

    var browserEndpointError: String? {
        guard !browserEndpoint.isEmpty else { return nil }
        do { _ = try MacControlPolicy.browserEndpoint(browserEndpoint, approved: true); return nil }
        catch { return error.localizedDescription }
    }
    private var browserReady: Bool { browserEndpoint.isEmpty || (browserEndpointApproved && browserEndpointError == nil) }
    #if SWARM_APP_STORE
    var canStart: Bool { false }
    var canDisconnect: Bool { false }
    #else
    var canStart: Bool { identity != nil && consent.complete && browserReady && !busy && !running && !stopping && !relaunching }
    var canDisconnect: Bool { identity != nil && !busy && (accessGranted || savedPairing || running) }
    #endif
    var statusLabel: String { stopping ? "Stopping…" : restarting ? "Restarting…" : running ? (connected ? "Running · connected" : "Running · connecting") : "Stopped" }

    init(cookies: WKHTTPCookieStore, address: ServerAddress) {
        self.cookieStore = cookies
        self.api = MacControlAPI(cookies: cookies)
        self.address = address
        self.serverLabel = address.url.absoluteString
        super.init()
        #if !SWARM_APP_STORE
        cookies.add(self)
        refreshPermissions()
        observers.append(NotificationCenter.default.addObserver(forName: NSApplication.willTerminateNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.shutdown() }
        })
        observers.append(NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.refreshPermissions(); await self?.refresh() }
        })
        let workspace = NSWorkspace.shared.notificationCenter
        workspaceObservers.append(workspace.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.didWake() }
        })
        monitor = Task { [weak self] in
            var tick = 0
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 500_000_000)
                guard !Task.isCancelled, let self else { return }
                // The indicator follows the companion's status file closely; the rest keeps its cadence.
                self.readAgentStatus()
                tick += 1
                if tick % 2 == 0 {
                    self.refreshPermissions()
                    self.processLifecycle.reap()
                    self.stopping = self.processLifecycle.isStopping
                }
                if tick % 6 == 0 { await self.refresh() }
            }
        }
        #endif
    }

    func refreshPermissions() {
        let previouslyAccessible = accessibilityAllowed
        let previouslyRecording = screenRecordingAllowed
        accessibilityAllowed = AXIsProcessTrusted()
        screenRecordingAllowed = CGPreflightScreenCaptureAccess()
        #if !SWARM_APP_STORE
        let home = FileManager.default.homeDirectoryForCurrentUser
        fullDiskAccess = MacPermissionPolicy.fullDiskAccess(paths: ["Library/Application Support/com.apple.TCC/TCC.db", "Library/Safari"].map { home.appendingPathComponent($0).path }) { path in
            let fd = Darwin.open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
            guard fd >= 0 else { return errno }
            Darwin.close(fd)
            return nil
        }
        automationAccess = MacPermissionPolicy.automation(automationPermission(ask: false))
        if screenPrompted && !previouslyRecording { screenRestartSuggested = true }
        refreshLoginStatus()
        #endif
        if running && ((previouslyAccessible && !accessibilityAllowed) || (previouslyRecording && !screenRecordingAllowed)) {
            stop(message: "A required macOS permission was withdrawn. Mac control stopped. Allow access in System Settings and approve again.")
            consent = MacControlConsent()
        }
    }

    func requestAccessibility() {
        let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
        _ = AXIsProcessTrustedWithOptions(options)
        refreshPermissions()
    }

    func requestScreenRecording() {
        #if !SWARM_APP_STORE
        screenPrompted = true
        screenRestartSuggested = true
        #endif
        _ = CGRequestScreenCaptureAccess()
        refreshPermissions()
    }

    func openPrivacy(_ pane: String) {
        let allowed = ["Privacy_Accessibility", "Privacy_ScreenCapture", "Privacy_AllFiles", "Privacy_Automation"]
        guard allowed.contains(pane), let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(pane)") else { return }
        NSWorkspace.shared.open(url)
    }

    // No web message handler can call Start; only the native consent view invokes it.
    func start() {
        guard canStart, identity != nil else { failure = MacControlError.consent.localizedDescription; return }
        // An explicit Connect replaces any pending automatic restart.
        restartTask?.cancel()
        restartTask = nil
        restarting = false
        restartAttempts = 0
        #if !SWARM_APP_STORE
        guard updateGrant({ $0.stoppedByUser = false; $0.remoteControl = allowPhoneControl }) else { return }
        UserDefaults.standard.set(false, forKey: "MacControlStopPending")
        #endif
        launch(automatic: false)
        sessionApproved = running || busy
    }

    /// Start the companion. `automatic` is a restart after an unexpected exit: it reuses the saved grant
    /// and never pairs again, so it cannot select this Mac or issue a new grant on its own.
    private func launch(automatic: Bool) {
        guard canStart, let approved = identity else {
            if automatic { message = "The Mac companion was not restarted." }
            failure = MacControlError.consent.localizedDescription
            return
        }
        let approvedConsent = consent
        let approvedEndpoint = try? MacControlPolicy.browserEndpoint(browserEndpoint, approved: browserEndpointApproved)
        let expected = generation
        let target = address
        failure = nil
        message = "Verifying your account and bundled Mac runtime…"
        busy = true
        operation = Task { [weak self] in
            guard let self else { return }
            defer { if self.generation == expected { self.busy = false; self.operation = nil } }
            do {
                let payload = try MacControlPayload.locate(browserCDP: approvedEndpoint)
                let current = try await self.api.identity(address: target)
                try self.check(expected, binding: approved.binding, current: current.binding, consent: approvedConsent, address: target, browserEndpoint: approvedEndpoint)
                self.refreshPermissions()
                let status = try await self.api.status(identity: current, address: target)
                try self.check(expected, binding: approved.binding, current: current.binding, consent: approvedConsent, address: target, browserEndpoint: approvedEndpoint)
                var grant = try self.tokens.read(current.binding.scope)
                if !status.connectionGranted { grant = nil }
                if automatic && grant == nil {
                    throw MacControlError.unavailable("This Mac's connection is no longer valid, so it was not restarted. Choose Connect this Mac to approve again.")
                }
                if grant == nil {
                    let token = try await self.api.pair(identity: current, address: target)
                    try self.check(expected, binding: approved.binding, current: current.binding, consent: approvedConsent, address: target, browserEndpoint: approvedEndpoint)
                    // Recheck account identity, not just the presence of a cookie, after issuing a grant.
                    let verified = try await self.api.identity(address: target)
                    try self.check(expected, binding: approved.binding, current: verified.binding, consent: approvedConsent, address: target, browserEndpoint: approvedEndpoint)
                    grant = MacControlGrant(scope: current.binding.scope, token: token, consent: approvedConsent, version: 1)
                    #if !SWARM_APP_STORE
                    grant?.remoteControl = self.allowPhoneControl
                    #endif
                    try self.tokens.save(grant!)
                }
                try await self.api.validate(current, address: target)
                try self.check(expected, binding: approved.binding, current: current.binding, consent: approvedConsent, address: target, browserEndpoint: approvedEndpoint)
                self.refreshPermissions()
                let file = try MacControlTokenFile(token: grant!.token)
                let activityFile = try MacControlStatusFile()
                let process = Process()
                process.executableURL = payload.host
                #if !SWARM_APP_STORE
                process.arguments = [payload.node.path] + MacControlPolicy.arguments(companion: payload.companion, tokenFile: file.url,
                                    address: target, parentPID: getpid(), playwright: payload.playwright, statusFile: activityFile.url, browserCDP: approvedEndpoint,
                                    restarted: automatic, nativeCommands: true, remoteControl: self.allowPhoneControl)
                #else
                throw MacControlError.unavailable("Full Mac control requires the direct-download app.")
                #endif
                process.currentDirectoryURL = FileManager.default.homeDirectoryForCurrentUser
                process.environment = payload.environment()
                // Companion messages can contain credentials or task data. Do not persist or echo them.
                process.standardOutput = FileHandle.nullDevice
                process.standardError = FileHandle.nullDevice
                #if !SWARM_APP_STORE
                let pipe = Pipe()
                // A companion can exit between the live status check and a setting change.
                // Report EPIPE through FileHandle instead of terminating the Mac app.
                guard fcntl(pipe.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1) == 0 else {
                    throw MacControlError.unavailable("Could not open the Mac companion's settings channel.")
                }
                process.standardInput = pipe
                self.nativeInput = pipe.fileHandleForWriting
                #else
                process.standardInput = FileHandle.nullDevice
                #endif
                process.terminationHandler = { [weak self] stopped in
                    Task { @MainActor in self?.childExited(stopped) }
                }
                self.tokenFile = file
                self.statusFile = activityFile
                self.child = process
                try process.run()
                self.running = true
                self.connected = false
                self.hasConnected = false
                self.startedAt = Date()
                self.accessGranted = true
                self.savedPairing = true
                self.message = automatic ? "Restarted the Mac companion. Reconnecting…"
                    : "Connecting this Mac. Keep Swarm open while bots use your computer. Press \(MacStopShortcut.symbols) anytime to stop."
            } catch is CancellationError { /* Stop or a context change already updated the UI. */ }
            catch {
                guard self.generation == expected else { return }
                self.stop(message: "Mac control could not start.")
                self.failure = self.safeMessage(error)
            }
        }
    }

    private func check(_ expected: UUID, binding: MacControlBinding, current: MacControlBinding, consent: MacControlConsent, address: ServerAddress, browserEndpoint: String?) throws {
        try Task.checkCancellation()
        let currentEndpoint = try MacControlPolicy.browserEndpoint(self.browserEndpoint, approved: browserEndpointApproved)
        guard currentEndpoint == browserEndpoint, generation == expected, self.address == address, identity?.binding == binding,
              binding.permits(current, consent: consent), self.consent == consent else { throw MacControlError.contextChanged }
    }

    func stop(message: String = "Mac control stopped. Choose Connect this Mac to resume.", disableReconnect: Bool = true) {
        #if !SWARM_APP_STORE
        if disableReconnect { suspendReconnect() }
        #endif
        generation = UUID()
        operation?.cancel()
        operation = nil
        restartTask?.cancel()
        restartTask = nil
        restarting = false
        sessionApproved = false
        busy = false
        if let child { processLifecycle.stop(child) }
        stopping = processLifecycle.isStopping
        child = nil
        #if !SWARM_APP_STORE
        try? nativeInput?.close()
        nativeInput = nil
        #endif
        tokenFile?.remove()
        tokenFile = nil
        statusFile?.remove()
        statusFile = nil
        agentStatus = .idle
        indicatorHide?.cancel()
        indicatorHide = nil
        indicator.hide()
        running = false
        connected = false
        startedAt = nil
        hasConnected = false
        connectedSince = nil
        disconnectedSince = nil
        self.message = message
    }

    /// The menu, the global shortcut and the indicator's Stop button: stops the companion and its owned
    /// work (in-flight input, shell and browser actions end with it) and any pending restart.
    func stopNow() {
        stop()
    }

    private func updateStopShortcut() {
        if running || busy || restarting { stopHotKey.register() } else { stopHotKey.unregister() }
    }

    private func readAgentStatus() {
        guard running, let statusFile else {
            if agentStatus != .idle { agentStatus = .idle }
            return
        }
        let next = statusFile.read() ?? .idle
        if next != agentStatus { agentStatus = next }
    }

    private func updateIndicator() {
        if running, let label = agentStatus.label {
            indicatorHide?.cancel()
            indicatorHide = nil
            indicator.show(label, onStop: { [weak self] in self?.stopNow() })
        } else if indicatorHide == nil {
            // Hide shortly after the last Bot finishes, so quick consecutive actions do not flicker.
            indicatorHide = Task { [weak self] in
                try? await Task.sleep(nanoseconds: 1_500_000_000)
                guard let self, !Task.isCancelled else { return }
                self.indicatorHide = nil
                if !self.running || self.agentStatus.label == nil { self.indicator.hide() }
            }
        }
    }

    private func didWake() {
        refreshPermissions()
        guard running || restarting else { return }
        // The companion notices the clock jump and reconnects at once; allow it time before judging.
        wakeGraceUntil = Date().addingTimeInterval(MacControlRestartPolicy.wakeGrace)
        if running, child?.isRunning == true { message = "Your Mac woke up. Reconnecting…" }
        Task { [weak self] in
            // The network usually needs a few seconds after wake.
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            await self?.refresh()
        }
    }

    func disconnect() {
        guard let approved = identity else { failure = MacControlError.signIn.localizedDescription; return }
        stop(message: "Stopping this Mac and revoking its local pairing…")
        let expected = generation
        let target = address
        busy = true
        failure = nil
        operation = Task { [weak self] in
            guard let self else { return }
            defer { if self.generation == expected { self.busy = false; self.operation = nil } }
            do {
                let current = try await self.api.identity(address: target)
                guard self.generation == expected, current.binding == approved.binding else { throw MacControlError.contextChanged }
                try await self.api.disconnect(identity: current, address: target)
                guard self.generation == expected else { return }
                try self.tokens.remove(current.binding.scope)
                self.savedPairing = false
                self.accessGranted = false
                self.consent = MacControlConsent()
                self.message = "Disconnected. This account now uses the server’s default computer."
            } catch is CancellationError {}
            catch {
                guard self.generation == expected else { return }
                self.failure = "Mac control is stopped. Disconnect could not be confirmed. Reconnect to this server and retry Disconnect. \(self.safeMessage(error))"
            }
        }
    }

    func refresh() async {
        #if !SWARM_APP_STORE
        guard !relaunching else { return }
        #endif
        guard !refreshing, !busy else { return }
        refreshing = true
        defer { refreshing = false }
        let target = address
        var expected = generation
        do {
            let current = try await api.identity(address: target)
            guard generation == expected, address == target else { return }
            if let previous = identity, previous.binding != current.binding {
                forgetIdentity(message: MacControlError.contextChanged.localizedDescription)
                expected = generation
            }
            if identity == nil { failure = nil }
            identity = current
            accountLabel = current.label
            accountID = current.binding.scope.accountID
            let status = try await api.status(identity: current, address: target)
            guard generation == expected, identity?.binding == current.binding, address == target else { return }
            accessGranted = status.accessGranted
            let savedGrant = try tokens.read(current.binding.scope)
            savedPairing = savedGrant != nil
            #if !SWARM_APP_STORE
            selectedComputer = status.selected
            if loadedPreferencesScope != current.binding.scope {
                loadedPreferencesScope = current.binding.scope
                connectAutomatically = savedGrant?.connectAutomatically ?? false
                allowPhoneControl = savedGrant?.remoteControl ?? true
                if let savedGrant { consent = savedGrant.consent }
            }
            if !running && !restarting && !stopping && !reconnectChecked.contains(current.binding.scope.storageKey) {
                reconnectChecked.insert(current.binding.scope.storageKey)
                if savedGrant?.allowsAutomaticReconnect == true && status.connectionGranted && !UserDefaults.standard.bool(forKey: "MacControlStopPending") {
                    launch(automatic: true)
                    sessionApproved = running || busy
                    return
                }
            }
            #endif
            if running {
                if !status.connectionGranted { stop(message: "The server disabled or revoked this Mac connection."); return }
                if status.connected {
                    guard status.desktop && status.browser else {
                        stop(message: "The companion did not report the required desktop and browser capabilities. Update the installed Mac control payload.")
                        return
                    }
                    connected = true
                    #if !SWARM_APP_STORE
                    if !hasConnected {
                        _ = updateGrant { grant in
                            grant.connectedOnce = true
                            if grant.connectAutomatically == nil { grant.connectAutomatically = true }
                        }
                        UserDefaults.standard.set(true, forKey: "MacControlOnboardingComplete")
                    }
                    #endif
                    hasConnected = true
                    disconnectedSince = nil
                    if connectedSince == nil { connectedSince = Date() }
                    if let since = connectedSince, Date().timeIntervalSince(since) > MacControlRestartPolicy.healthyAfter { restartAttempts = 0 }
                    message = accessibilityAllowed && screenRecordingAllowed
                        ? "This Mac stays connected while Swarm is open. Agents use the selected computer."
                        : "Terminal and Playwright are connected. Desktop screenshots need Screen Recording; clicking and typing need Accessibility. Approve them in macOS when you want desktop access."
                    // The companion has read the secret; retain only the Keychain copy.
                    tokenFile?.remove()
                    tokenFile = nil
                } else {
                    connected = false
                    connectedSince = nil
                    let now = Date()
                    let offlineSince = disconnectedSince ?? now
                    disconnectedSince = offlineSince
                    // A connected companion reconnects by itself after network loss or sleep: allow a grace period.
                    let waking = (wakeGraceUntil ?? .distantPast) > now
                    let neverConnected = !hasConnected && now.timeIntervalSince(startedAt ?? .distantPast) > 25
                    let offlineTooLong = hasConnected && now.timeIntervalSince(offlineSince) > MacControlRestartPolicy.offlineGrace
                    if !waking && (neverConnected || offlineTooLong) {
                        stop(message: "The local companion did not stay connected. This Mac is offline.")
                        failure = "Check your server connection and Mac permissions. If the grant expired before first connection, use Disconnect, then approve Start again."
                    } else if hasConnected {
                        message = "Connection lost. Reconnecting this Mac…"
                    }
                }
            }
        } catch {
            guard generation == expected, address == target else { return }
            // A network failure (sleep, Wi-Fi change) is not a failed verification: while the companion runs it gets the
            // same grace as a lost connection. The identity and grant are kept; nothing new starts until it verifies.
            if running, error is URLError {
                let now = Date()
                let offlineSince = disconnectedSince ?? now
                disconnectedSince = offlineSince
                connected = false
                let waking = (wakeGraceUntil ?? .distantPast) > now
                if waking || now.timeIntervalSince(offlineSince) <= MacControlRestartPolicy.offlineGrace {
                    message = "Waiting for the network. Reconnecting this Mac…"
                    return
                }
            }
            if running { stop(message: "Mac control stopped because the account or server connection could not be verified.") }
            failure = safeMessage(error)
            // Failed identity verification must not leave an old account available for Start.
            forgetIdentity(message: message)
        }
    }

    func contextChanged(address next: ServerAddress? = nil, clearAll: Bool = false) {
        forgetIdentity(message: "Mac control stopped. Sign in and approve again before using this Mac.")
        if clearAll {
            do { try tokens.removeAll() } catch { failure = safeMessage(error) }
        }
        if let next { address = next; serverLabel = next.url.absoluteString }
    }

    private func forgetIdentity(message: String?) {
        let scope = identity?.binding.scope
        stop(message: message ?? MacControlError.contextChanged.localizedDescription)
        if let scope {
            do { try tokens.remove(scope) } catch { failure = safeMessage(error) }
        }
        identity = nil
        accountLabel = "Not signed in"
        accountID = ""
        consent = MacControlConsent()
        browserEndpoint = ""
        browserEndpointApproved = false
        savedPairing = false
        accessGranted = false
        #if !SWARM_APP_STORE
        selectedComputer = nil
        loadedPreferencesScope = nil
        connectAutomatically = false
        allowPhoneControl = true
        #endif
    }

    nonisolated func cookiesDidChange(in cookieStore: WKHTTPCookieStore) {
        Task { @MainActor [weak self] in
            guard let self, let identity = self.identity else { return }
            do { try await self.api.validate(identity, address: self.address) }
            catch { self.forgetIdentity(message: MacControlError.contextChanged.localizedDescription) }
        }
    }

    private func childExited(_ process: Process) {
        guard child === process else { return }
        let approved = sessionApproved
        let reason = statusFile?.read()?.reason
        let exitStatus = process.terminationStatus
        // Exit status 2 is the companion's configuration error; a signal number of 2 (SIGINT) is not.
        let configurationError = process.terminationReason == .exit && exitStatus == 2
        let savedGrant = identity.flatMap { try? tokens.read($0.binding.scope) } != nil
        let attempt = restartAttempts
        // Also reap descendants after unexpected exits.
        stop(message: "The Mac companion stopped. This Mac is offline.", disableReconnect: false)
        // Restart only the connection the user started in this session, while its grant, account, server
        // and consent are unchanged (launch rechecks all of them), with backoff and a small limit.
        if let delay = MacControlRestartPolicy.delay(attempt: attempt, sessionApproved: approved, consentComplete: consent.complete,
                                                     savedGrant: savedGrant, configurationError: configurationError, reason: reason) {
            sessionApproved = true
            restartAttempts = attempt + 1
            restarting = true
            message = "The Mac companion stopped unexpectedly. Restarting in \(Int(delay)) s (attempt \(attempt + 1) of \(MacControlRestartPolicy.delays.count))."
            let expected = generation
            restartTask = Task { [weak self] in
                try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
                guard let self, !Task.isCancelled, self.generation == expected, self.sessionApproved else { return }
                self.restartTask = nil
                self.restarting = false
                self.launch(automatic: true)
                self.sessionApproved = self.running || self.busy
            }
            return
        }
        #if !SWARM_APP_STORE
        suspendReconnect()
        #endif
        switch reason {
        case "halted": failure = "Stopped from your phone. Nothing runs on this Mac until you choose Connect this Mac again."
        case "replaced": failure = "Another Swarm companion connected with this account, so this one stopped."
        case "rejected", "refused": failure = "The server no longer accepts this Mac's pairing. Use Disconnect, then choose Connect this Mac again."
        default:
            failure = "Companion exited (status \(exitStatus))\(attempt > 0 ? " after \(attempt) restart attempts" : ""). Check Accessibility, Screen Recording, Automation and your server connection. For an expired or revoked pairing, Disconnect and approve again. Reinstall the complete app if its bundled runtime is missing."
        }
    }

    private func safeMessage(_ error: Error) -> String {
        if let policy = error as? MacControlError { return policy.localizedDescription }
        if error is DecodingError { return "The server returned an unsupported Mac control response. Update the app and server together." }
        if error is URLError { return "Could not verify your server connection. Check your network and server address, then refresh." }
        return "The Mac control operation failed. Check the installed app, Keychain, and your macOS permissions, then try again."
    }

    private func updateAwake() {
        #if !SWARM_APP_STORE
        awakeHeld = awake.update(connected: running && connected, enabled: keepAwake)
        #endif
    }

    #if !SWARM_APP_STORE
    func offerOnboarding() -> Bool {
        #if DEBUG
        // The parity harness owns its windows and drives the fixture explicitly.
        if ProcessInfo.processInfo.arguments.contains("--parity-server") { return false }
        #endif
        guard !onboardingOffered, !UserDefaults.standard.bool(forKey: "MacControlOnboardingComplete") else { return false }
        onboardingOffered = true
        return true
    }

    private func automationPermission(ask: Bool) -> OSStatus {
        let target = NSAppleEventDescriptor(bundleIdentifier: "com.apple.systemevents")
        return AEDeterminePermissionToAutomateTarget(target.aeDesc, typeWildCard, typeWildCard, ask)
    }
    func requestAutomation() {
        automationAccess = MacPermissionPolicy.automation(automationPermission(ask: true))
        openPrivacy("Privacy_Automation")
    }
    func restartSwarm() {
        guard !relaunching else { return }
        relaunching = true
        // Finish owned work before opening another instance, so the two companions
        // can never compete for the same saved grant or browser profile.
        stopForQuit()
        let config = NSWorkspace.OpenConfiguration()
        config.createsNewApplicationInstance = true
        NSWorkspace.shared.openApplication(at: Bundle.main.bundleURL, configuration: config) { _, error in
            Task { @MainActor in
                if error == nil { NSApplication.shared.terminate(nil) }
                else {
                    self.relaunching = false
                    self.failure = "Could not reopen Swarm. Quit and open it from Applications."
                }
            }
        }
    }
    func refreshLoginStatus() {
        switch SMAppService.mainApp.status {
        case .enabled: loginEnabled = true; loginStatus = "On"
        case .requiresApproval: loginEnabled = false; loginStatus = "Needs approval in Login Items"
        case .notRegistered: loginEnabled = false; loginStatus = "Off"
        case .notFound: loginEnabled = false; loginStatus = "Move Swarm to Applications first"
        @unknown default: loginEnabled = false; loginStatus = "Not determined"
        }
    }
    func setOpenAtLogin(_ enabled: Bool) {
        do {
            if enabled { try SMAppService.mainApp.register() }
            else { try SMAppService.mainApp.unregister() }
        } catch { failure = "Could not change Open Swarm at login. Check Login Items in System Settings." }
        refreshLoginStatus()
    }
    func openLoginSettings() { SMAppService.openSystemSettingsLoginItems() }

    @discardableResult private func updateGrant(_ change: (inout MacControlGrant) -> Void) -> Bool {
        guard let scope = identity?.binding.scope else { return false }
        do {
            guard var grant = try tokens.read(scope) else { return true }
            change(&grant)
            try tokens.save(grant)
            connectAutomatically = grant.connectAutomatically ?? false
            return true
        } catch { failure = safeMessage(error); return false }
    }
    private func suspendReconnect() {
        // Nonsecret fail-closed fallback if Keychain cannot be updated during Stop.
        if identity != nil && !updateGrant({ $0.stoppedByUser = true }) { UserDefaults.standard.set(true, forKey: "MacControlStopPending") }
        if let scope = identity?.binding.scope { reconnectChecked.insert(scope.storageKey) }
    }
    func setConnectAutomatically(_ enabled: Bool) {
        _ = updateGrant { $0.connectAutomatically = enabled }
    }
    func setAllowPhoneControl(_ allowed: Bool) {
        guard !accountID.isEmpty else { return }
        // Disabling must reach the running child even if Keychain is unavailable.
        if !allowed { allowPhoneControl = false }
        let saved = updateGrant { $0.remoteControl = allowed }
        if allowed && !saved { return }
        allowPhoneControl = allowed
        if !saved {
            // A stale saved On value must not enable control on the next launch.
            UserDefaults.standard.set(true, forKey: "MacControlStopPending")
            stop(message: "Mac control stopped because its phone-control preference could not be saved. Unlock Keychain and choose Connect again.")
            return
        }
        if running && !sendNative(["type": "remote-control", "allowed": allowed]) {
            stop(message: "Mac control stopped because its phone-control setting could not be applied.")
        }
    }
    @discardableResult private func sendNative(_ value: [String: Any]) -> Bool {
        guard let nativeInput, let data = try? JSONSerialization.data(withJSONObject: value) else { return false }
        do { try nativeInput.write(contentsOf: data + Data([10])); return true }
        catch { return false }
    }
    #endif

    private func shutdown() {
        monitor?.cancel()
        stopHotKey.unregister()
        for observer in workspaceObservers { NSWorkspace.shared.notificationCenter.removeObserver(observer) }
        workspaceObservers.removeAll()
        stopForQuit()
        cookieStore.remove(self)
    }

    private func stopForQuit() {
        #if !SWARM_APP_STORE
        // A phone Stop racing with app termination must survive relaunch too.
        if statusFile?.read()?.reason != nil { suspendReconnect() }
        // Ask the local child to quit without setting the server's Stop latch. Wait only
        // for its private-file acknowledgement, never for a network response.
        if running, sendNative(["type": "prepare-quit"]) {
            let deadline = ProcessInfo.processInfo.systemUptime + 0.5
            while statusFile?.read()?.quitting != true && child?.isRunning == true && ProcessInfo.processInfo.systemUptime < deadline {
                Thread.sleep(forTimeInterval: 0.01)
            }
        }
        #endif
        stop(message: "Mac control stopped because Swarm is quitting.", disableReconnect: false)
        processLifecycle.finishForQuit()
        stopping = processLifecycle.isStopping
    }
}

/// Global Stop shortcut through Carbon's RegisterEventHotKey: works while Swarm is in the background
/// and needs no Accessibility permission. Registered only while Mac control is starting or running.
private let stopHotKeySignature: OSType = 0x5357524D // "SWRM"

final class MacStopHotKey {
    private var hotKey: EventHotKeyRef?
    private var handler: EventHandlerRef?
    private let action: @MainActor @Sendable () -> Void

    init(action: @escaping @MainActor @Sendable () -> Void) { self.action = action }

    var isRegistered: Bool { hotKey != nil }

    func register() {
        guard hotKey == nil else { return }
        if handler == nil {
            var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
            let context = Unmanaged.passUnretained(self).toOpaque()
            let status = InstallEventHandler(GetEventDispatcherTarget(), { _, event, userData in
                guard let event, let userData else { return OSStatus(eventNotHandledErr) }
                var id = EventHotKeyID()
                let read = GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID),
                                             nil, MemoryLayout<EventHotKeyID>.size, nil, &id)
                guard read == OSStatus(noErr), id.signature == stopHotKeySignature, id.id == 1 else { return OSStatus(eventNotHandledErr) }
                Unmanaged<MacStopHotKey>.fromOpaque(userData).takeUnretainedValue().fire()
                return OSStatus(noErr)
            }, 1, &spec, context, &handler)
            guard status == OSStatus(noErr) else { handler = nil; return }
        }
        let id = EventHotKeyID(signature: stopHotKeySignature, id: 1)
        let modifiers = UInt32(controlKey | optionKey | cmdKey)
        if RegisterEventHotKey(UInt32(kVK_Escape), modifiers, id, GetEventDispatcherTarget(), 0, &hotKey) != OSStatus(noErr) { hotKey = nil }
    }

    func unregister() {
        if let hotKey { UnregisterEventHotKey(hotKey) }
        hotKey = nil
    }

    private func fire() {
        let action = self.action
        Task { @MainActor in action() }
    }

    deinit {
        if let hotKey { UnregisterEventHotKey(hotKey) }
        if let handler { RemoveEventHandler(handler) }
    }
}

private struct MacControlPayload {
    let host: URL
    let node: URL
    let companion: URL
    let playwright: URL

    static func locate(browserCDP: String?) throws -> Self {
        guard getuid() != 0, geteuid() == getuid() else {
            throw MacControlError.unavailable("Open Swarm as your normal signed-in Mac user. Elevated execution is not supported.")
        }
        guard let resources = Bundle.main.resourceURL else { throw MacControlError.unavailable("The app’s resource folder is missing. Reinstall Swarm.") }
        #if arch(arm64)
        let architecture = "arm64"
        #else
        let architecture = "x64"
        #endif
        let root = resources.appendingPathComponent("MacControl")
        let payload = Self(host: root.appendingPathComponent("\(architecture)/control-host"), node: root.appendingPathComponent("\(architecture)/node"),
                           companion: root.appendingPathComponent("companion/swarm-companion.mjs"), playwright: root.appendingPathComponent("playwright/node_modules/@playwright/mcp/cli.js"))
        let fm = FileManager.default
        guard fm.isExecutableFile(atPath: payload.node.path), fm.isExecutableFile(atPath: payload.host.path),
              fm.isReadableFile(atPath: payload.companion.path), fm.isReadableFile(atPath: payload.playwright.path) else {
            throw MacControlError.unavailable("This build does not include the complete Mac control runtime. Install a packaged Swarm Mac app, or stage the payload with scripts/package-apple-mac.sh. Chat and voice remain available.")
        }
        let browsers = ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium",
                        fm.homeDirectoryForCurrentUser.appendingPathComponent("Applications/Google Chrome.app/Contents/MacOS/Google Chrome").path]
        guard browserCDP != nil || browsers.contains(where: { fm.isExecutableFile(atPath: $0) }) else {
            throw MacControlError.unavailable("Playwright needs Google Chrome or Chromium on this Mac. Install it in Applications, then start again. Your everyday browser can also be controlled through the approved desktop.")
        }
        return payload
    }

    func environment() -> [String: String] {
        // Avoid inheriting NODE_OPTIONS, DYLD injection, cloud credentials, or a toolchain HOME.
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let shell = getpwuid(getuid()).flatMap { $0.pointee.pw_shell }.map { String(cString: $0) } ?? "/bin/zsh"
        return ["HOME": home, "USER": NSUserName(), "LOGNAME": NSUserName(), "SHELL": shell,
                "PATH": node.deletingLastPathComponent().path + ":/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
                "TMPDIR": NSTemporaryDirectory(), "LANG": "en_US.UTF-8", "LC_CTYPE": "UTF-8"]
    }
}
#endif

#if os(macOS) && !SWARM_APP_STORE
private struct MacSystemPowerAPI: MacPowerAPI {
    func preventIdleSleep() -> UInt32? {
        var assertion: IOPMAssertionID = 0
        let result = IOPMAssertionCreateWithName(kIOPMAssertionTypePreventUserIdleSystemSleep as CFString,
            IOPMAssertionLevel(kIOPMAssertionLevelOn), "Swarm is on so your phone can reach this Mac" as CFString, &assertion)
        return result == kIOReturnSuccess ? assertion : nil
    }
    func release(_ assertion: UInt32) { _ = IOPMAssertionRelease(assertion) }
}
#endif
