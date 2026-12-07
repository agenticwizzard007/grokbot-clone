#if os(macOS)
import AppKit
import SwiftUI
import WebKit
import CoreText

// Paper: Settings · Redesign / Mac app · Computer · Device access.
// Keep the native consent surface in the same type, palette and row rhythm as web settings.
private enum MacControlBrand {
    private static let registered: Void = {
        if let url = Bundle.main.url(forResource: "InstrumentSans-550", withExtension: "ttf") {
            CTFontManagerRegisterFontsForURL(url as CFURL, .process, nil)
        }
    }()
    static func font(_ size: CGFloat) -> Font {
        _ = registered
        return .custom("InstrumentSans-550", size: size)
    }
    private static func gray(_ light: CGFloat, _ dark: CGFloat) -> Color {
        Color(nsColor: NSColor(name: nil) { appearance in
            NSColor(white: appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? dark : light, alpha: 1)
        })
    }
    static let ink = gray(28 / 255, 245 / 255)
    static let paper = gray(1, 22 / 255)
    static let secondary = ink.opacity(0.68)
    static let border = ink.opacity(0.12)
    static let hairline = ink.opacity(0.08)
    static let fill = ink.opacity(0.06)
}

struct MacControlView: View {
    @ObservedObject var control: MacControlController
    #if !SWARM_APP_STORE
    private var desktopReady: Bool {
        control.accessibilityAllowed && control.screenRecordingAllowed && control.fullDiskAccess == .granted && control.automationAccess == .granted
    }
    #endif

    var body: some View {
        #if SWARM_APP_STORE
        VStack(alignment: .leading, spacing: 12) {
            Text("Mac control is unavailable in this App Store build").font(.headline)
            Text("Chat, voice, notifications and files you choose remain available. Local terminal commands, full file access, browser automation and desktop control require the direct-download Mac app.")
                .fixedSize(horizontal: false, vertical: true)
        }.padding(20)
        #else
        VStack(alignment: .leading, spacing: 20) {
            Text("Device access").font(MacControlBrand.font(15))
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    card {
                        HStack(alignment: .center, spacing: 16) {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(control.accountLabel).font(MacControlBrand.font(14))
                                Text(control.serverLabel).font(MacControlBrand.font(13))
                                    .foregroundStyle(MacControlBrand.secondary).textSelection(.enabled)
                                if control.accountID.isEmpty {
                                    Text("Sign in on this server before approving access.")
                                        .foregroundStyle(MacControlBrand.secondary)
                                }
                            }
                            Spacer(minLength: 8)
                            Text(control.connected ? "Connected" : "Not connected")
                                .foregroundStyle(MacControlBrand.secondary)
                        }.padding(.vertical, 16)
                        Text(control.agentsRunOnLabel).font(MacControlBrand.font(14))
                        Text("Switch the computer from your phone or the web app.")
                            .foregroundStyle(MacControlBrand.secondary).padding(.bottom, 16)
                    }
                    VStack(alignment: .leading, spacing: 12) {
                        HStack(alignment: .top, spacing: 16) {
                            VStack(alignment: .leading, spacing: 4) {
                                Text("Agent access").font(MacControlBrand.font(15))
                                Text("Agents act as your Mac user. Approve all four to connect.")
                                    .foregroundStyle(MacControlBrand.secondary)
                            }
                            Spacer(minLength: 0)
                            if !control.consent.complete {
                                Button("Approve all") {
                                    control.consent = MacControlConsent(terminal: true, files: true, browsers: true, desktop: true)
                                }.buttonStyle(MacControlButtonStyle())
                            }
                        }
                        card {
                            accessRow("Terminal", detail: "Run commands and use installed tools.", value: $control.consent.terminal)
                            hairline
                            accessRow("Files", detail: "Read, create, change and delete files you can access.", value: $control.consent.files)
                            hairline
                            accessRow("Browsers", detail: "Browse websites and interact with signed-in pages.", value: $control.consent.browsers)
                            hairline
                            accessRow("Desktop & apps", detail: "See the screen, click, type and use open apps.", value: $control.consent.desktop)
                        }
                    }.disabled(control.running || control.busy || control.accountID.isEmpty)
                    VStack(alignment: .leading, spacing: 12) {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("macOS permissions").font(MacControlBrand.font(15))
                            Text("Enable Swarm in System Settings. Status updates when you return.")
                                .foregroundStyle(MacControlBrand.secondary)
                        }
                        MacControlPermissionsView(control: control)
                    }
                    MacControlConnectionPreferences(control: control)
                    DisclosureGroup("Use an existing browser") {
                        VStack(alignment: .leading, spacing: 12) {
                            Text("Agents normally use a separate managed Chrome profile. Desktop access can also use your visible browser windows.")
                                .foregroundStyle(MacControlBrand.secondary)
                            TextField("Local browser debugging endpoint", text: $control.browserEndpoint)
                                .textFieldStyle(.roundedBorder).autocorrectionDisabled()
                            if !control.browserEndpoint.isEmpty {
                                Toggle("Allow access to this browser and its signed-in tabs", isOn: $control.browserEndpointApproved)
                                    .toggleStyle(MacControlCheckboxStyle())
                            }
                            if let error = control.browserEndpointError { Text(error).foregroundStyle(.red) }
                            Text("Direct attachment needs an already-running browser’s local debugging endpoint. Stopping Swarm leaves that browser open.")
                                .foregroundStyle(MacControlBrand.secondary)
                        }.padding(.top, 12)
                    }.disabled(control.running || control.busy)
                }.padding(.trailing, 4)
            }
            hairline
            VStack(alignment: .leading, spacing: 12) {
                if let failure = control.failure {
                    Label(failure, systemImage: "exclamationmark.triangle").foregroundStyle(.red).textSelection(.enabled)
                }
                if let message = control.message { Text(message).foregroundStyle(MacControlBrand.secondary) }
                HStack(spacing: 10) {
                    Text(control.connected ? (desktopReady ? "Your Mac is ready." : "Connected with limited access. Review the permissions above.") : "Keep Swarm open while agents work.")
                        .foregroundStyle(MacControlBrand.secondary)
                    Spacer(minLength: 8)
                    if control.busy { ProgressView().controlSize(.small) }
                    if control.running || control.busy || control.restarting {
                        Button("Stop") { control.stopNow() }.buttonStyle(MacControlButtonStyle())
                    } else {
                        Button(control.stopping ? "Stopping…" : "Connect this Mac") { control.start() }
                            .buttonStyle(MacControlButtonStyle(primary: true)).disabled(!control.canStart)
                    }
                    if control.canDisconnect {
                        Button("Disconnect") { control.disconnect() }.buttonStyle(MacControlButtonStyle())
                    }
                }
                Text("Stop keeps this Mac offline until you connect again. Disconnect removes this Mac's pairing. Press \(MacStopShortcut.symbols) (\(MacStopShortcut.spoken)) anywhere to stop.")
                    .foregroundStyle(MacControlBrand.secondary)
            }
        }
        .font(MacControlBrand.font(13)).foregroundStyle(MacControlBrand.ink)
        .padding(1).frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(MacControlBrand.paper)
        .task { control.refreshPermissions(); await control.refresh() }
        #endif
    }

    private var hairline: some View { Rectangle().fill(MacControlBrand.hairline).frame(height: 1) }

    private func card<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 0, content: content)
            .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 20)
            .background(MacControlBrand.paper)
            .clipShape(RoundedRectangle(cornerRadius: 16))
            .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(MacControlBrand.border, lineWidth: 1))
    }

    private func rowText(_ title: String, _ detail: String) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title).font(MacControlBrand.font(14))
            Text(detail).foregroundStyle(MacControlBrand.secondary).fixedSize(horizontal: false, vertical: true)
        }.frame(maxWidth: .infinity, alignment: .leading)
    }

    private func accessRow(_ title: String, detail: String, value: Binding<Bool>) -> some View {
        Toggle(isOn: value) { rowText(title, detail) }
            .toggleStyle(MacControlCheckboxStyle()).padding(.vertical, 14)
    }

    private func permissionRow(_ title: String, detail: String, allowed: Bool, request: @escaping () -> Void) -> some View {
        HStack(alignment: .center, spacing: 16) {
            VStack(alignment: .leading, spacing: 4) {
                rowText(title, detail)
                Text(allowed ? "Allowed" : "Needs approval").foregroundStyle(MacControlBrand.secondary)
            }
            Button(allowed ? "Settings" : "Enable", action: allowed ? { control.openPrivacy(title == "Accessibility" ? "Privacy_Accessibility" : "Privacy_ScreenCapture") } : request)
                .buttonStyle(MacControlButtonStyle()).frame(width: 96, alignment: .trailing)
        }.padding(.vertical, 14)
    }

    private func settingsRow(_ title: String, detail: String, pane: String) -> some View {
        HStack(spacing: 16) {
            rowText(title, detail)
            Button("Settings") { control.openPrivacy(pane) }
                .buttonStyle(MacControlButtonStyle()).frame(width: 96, alignment: .trailing)
        }.padding(.vertical, 14)
    }
}

private struct MacControlButtonStyle: ButtonStyle {
    var primary = false
    @Environment(\.isEnabled) private var enabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.font(MacControlBrand.font(13)).padding(.horizontal, 14).padding(.vertical, 8)
            .foregroundStyle(primary ? MacControlBrand.paper : MacControlBrand.ink)
            .background(primary ? MacControlBrand.ink : MacControlBrand.fill, in: Capsule())
            .opacity(enabled ? (configuration.isPressed ? 0.7 : 1) : 0.35)
            .contentShape(Capsule())
    }
}

private struct MacControlCheckboxStyle: ToggleStyle {
    func makeBody(configuration: Configuration) -> some View {
        Button { configuration.isOn.toggle() } label: {
            HStack(alignment: .center, spacing: 14) {
                ZStack {
                    RoundedRectangle(cornerRadius: 4).fill(configuration.isOn ? MacControlBrand.ink : MacControlBrand.paper)
                    RoundedRectangle(cornerRadius: 4).strokeBorder(MacControlBrand.border, lineWidth: 1)
                    if configuration.isOn {
                        Image(systemName: "checkmark").font(.system(size: 10, weight: .semibold)).foregroundStyle(MacControlBrand.paper)
                    }
                }.frame(width: 16, height: 16)
                configuration.label
            }.contentShape(Rectangle())
        }.buttonStyle(.plain).accessibilityValue(configuration.isOn ? "Approved" : "Not approved")
    }
}

// Only this isolated native script can send placement messages. Page JavaScript receives
// no permission, pairing, command or Start API. All consent controls remain native views.
@MainActor
final class MacControlSettingsHost: NSObject, WKScriptMessageHandler {
    private weak var webView: WKWebView?
    private let address: () -> ServerAddress?
    private let clip = MacControlSettingsClip()
    private let content: NSHostingView<MacControlView>

    init(webView: WKWebView, control: MacControlController, address: @escaping () -> ServerAddress?) {
        self.webView = webView
        self.address = address
        self.content = NSHostingView(rootView: MacControlView(control: control))
        super.init()
        content.sizingOptions = []
        clip.wantsLayer = true
        clip.layer?.masksToBounds = true
        clip.addSubview(content)
        let scripts = webView.configuration.userContentController
        scripts.add(self, contentWorld: .defaultClient, name: "swarmComputerSettings")
        scripts.addUserScript(WKUserScript(source: Self.script, injectionTime: .atDocumentEnd, forMainFrameOnly: true, in: .defaultClient))
        ConnectPromptMacHost.shared.install(on: webView, address: address) // PAR-56: ConnectPromptView.swift
    }

    func hide() { clip.removeFromSuperview() }

    func refresh() {
        webView?.evaluateJavaScript("window.dispatchEvent(new Event('swarm:native-placement-refresh'));", in: nil, in: .defaultClient, completionHandler: nil)
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let webView, message.webView === webView, message.frameInfo.isMainFrame,
              let address = address(), let frameURL = message.frameInfo.request.url, address.contains(frameURL),
              let pageURL = webView.url, address.contains(pageURL), !webView.isLoading,
              let data = message.body as? [String: Any], data["visible"] as? Bool == true else { hide(); return }
        func number(_ key: String) -> Double { (data[key] as? NSNumber)?.doubleValue ?? .nan }
        let values = ["x", "y", "width", "height", "viewportWidth", "viewportHeight"].map(number)
        guard values.allSatisfy({ $0.isFinite && abs($0) < 100_000 }), values[2] >= 280, values[3] >= 400,
              values[4] > 0, values[5] > 0 else { hide(); return }
        let scaleX = webView.bounds.width / values[4]
        let scaleY = webView.bounds.height / values[5]
        let frame = CGRect(x: values[0] * scaleX, y: values[1] * scaleY, width: values[2] * scaleX, height: values[3] * scaleY)
        let visible = frame.intersection(CGRect(origin: .zero, size: webView.bounds.size))
        guard !visible.isNull, visible.width > 0, visible.height > 0 else { hide(); return }
        clip.frame = CGRect(x: visible.minX, y: webView.isFlipped ? visible.minY : webView.bounds.height - visible.maxY, width: visible.width, height: visible.height)
        content.frame = CGRect(x: frame.minX - visible.minX, y: frame.minY - visible.minY, width: frame.width, height: frame.height)
        content.appearance = NSAppearance(named: data["dark"] as? Bool == true ? .darkAqua : .aqua)
        if clip.superview !== webView { webView.addSubview(clip, positioned: .above, relativeTo: nil) }
    }

    static let script = #"""
    (() => {
      document.documentElement.dataset.swarmMacControl = 'available';
      let scheduled = false, previous = '', observed;
      const observer = new ResizeObserver(() => schedule());
      function place() {
        scheduled = false;
        const page = document.querySelector('.app-settings__page');
        const title = page?.querySelector('h1')?.textContent?.trim();
        const computerPage = title === 'Computer';
        if (!computerPage) document.querySelectorAll('[data-swarm-mac-control-fallback]').forEach(el => el.remove());
        let slot = computerPage ? document.querySelector('[data-swarm-mac-control-slot]:not([data-swarm-mac-control-fallback])') : null;
        if (slot) document.querySelectorAll('[data-swarm-mac-control-fallback]').forEach(el => el.remove());
        // Older hosted pages still get the same inline controls after a native update.
        if (!slot) {
          if (page && computerPage) {
            slot = page.querySelector('[data-swarm-mac-control-fallback]');
            if (!slot) {
              slot = document.createElement('section');
              slot.setAttribute('data-swarm-mac-control-slot', '');
              slot.setAttribute('data-swarm-mac-control-fallback', '');
              slot.setAttribute('aria-label', 'Mac device access');
              slot.style.cssText = 'position:relative;height:max(660px,min(900px,calc(100vh - 180px)));margin:24px 0;';
              page.insertBefore(slot, page.children[1] || null);
            }
          }
        }
        if (slot !== observed) { observer.disconnect(); if (slot) observer.observe(slot); observed = slot; }
        const r = document.querySelector('.modal-root') ? null : slot?.getBoundingClientRect();
        const payload = r && r.width && r.height ? { visible:true, x:r.x, y:r.y, width:r.width, height:r.height,
          viewportWidth:innerWidth, viewportHeight:innerHeight, dark:document.documentElement.dataset.theme === 'dark' } : { visible:false };
        const next = JSON.stringify(payload);
        if (next !== previous) { previous = next; window.webkit.messageHandlers.swarmComputerSettings.postMessage(payload); }
      }
      function schedule() { if (!scheduled) { scheduled = true; setTimeout(place, 0); } }
      new MutationObserver(schedule).observe(document.documentElement, { childList:true, subtree:true, attributes:true, attributeFilter:['class','style','data-theme'] });
      addEventListener('scroll', schedule, true);
      addEventListener('resize', schedule);
      addEventListener('animationend', schedule, true);
      addEventListener('swarm:native-placement-refresh', () => { previous = ''; schedule(); });
      addEventListener('pagehide', () => window.webkit.messageHandlers.swarmComputerSettings.postMessage({visible:false}));
      schedule();
    })();
    """#
}

private final class MacControlSettingsClip: NSView {
    override var isFlipped: Bool { true }
}

struct MacControlMenu: View {
    @ObservedObject var control: MacControlController
    let showControls: () -> Void
    @Environment(\.openWindow) private var openWindow
    var body: some View {
        #if SWARM_APP_STORE
        Text("Mac control requires the direct-download app")
        Button("Computer & Device Access…", action: showControls)
        #else
        Text("Mac control: \(control.statusLabel)")
        Text(control.agentsRunOnLabel)
        Text("Switch the computer from your phone or the web app.")
        Button("Set up Mac access...") { openWindow(id: "mac-access"); NSApplication.shared.activate(ignoringOtherApps: true) }
        Text("Remote control: \(control.allowPhoneControl ? "On" : "Off")")
        Toggle("Allow control from my phone", isOn: Binding(get: { control.allowPhoneControl }, set: control.setAllowPhoneControl))
            .disabled(control.accountID.isEmpty)
            .help("Turning this off blocks the live screen and remote actions from your phone. Chats with Bots still run on the selected computer. Stop halts everything.")
        if let acting = control.agentStatus.label { Text(acting) }
        if !control.accountID.isEmpty { Text(control.accountLabel) }
        Button("Computer & Device Access…", action: showControls)
        Button("Stop now", role: .destructive) { control.stopNow() }
            .keyboardShortcut(.escape, modifiers: [.control, .option, .command])
            .disabled(!control.running && !control.busy && !control.restarting)
        Button("Disconnect this Mac", role: .destructive) { control.disconnect() }.disabled(!control.canDisconnect)
        #endif
    }
}

struct MacControlMenuLabel: View {
    @ObservedObject var control: MacControlController
    var body: some View {
        #if SWARM_APP_STORE
        Label("Swarm", systemImage: "desktopcomputer")
        #else
        Label(control.agentStatus.label ?? (control.running ? "Swarm Mac control running" : "Swarm Mac control stopped"),
              systemImage: control.agentStatus.controller != nil ? "iphone.radiowaves.left.and.right" : (control.running ? "desktopcomputer.and.arrow.down" : "desktopcomputer"))
            .accessibilityLabel(control.agentStatus.controller.map { "Controlled from \($0)" } ?? "Swarm Mac control \(control.statusLabel)")
        #endif
    }
}

/// The on-screen sign that an agent is acting on this Mac: a small floating panel with the acting Bot
/// and a Stop button. It never takes focus or activates Swarm, and only its own small frame receives
/// clicks; everything around it reaches the apps below. The user can drag it elsewhere.
@MainActor
final class MacAgentIndicator: NSObject {
    private var panel: MacAgentIndicatorPanel?
    private let label = NSTextField(labelWithString: "")
    private var onStop: (() -> Void)?
    private var placed = false

    var isVisible: Bool { panel?.isVisible == true }

    func show(_ text: String, onStop: @escaping () -> Void) {
        self.onStop = onStop
        let panel = self.panel ?? makePanel()
        self.panel = panel
        label.stringValue = text
        label.setAccessibilityLabel(text)
        if let content = panel.contentView {
            content.layoutSubtreeIfNeeded()
            let size = content.fittingSize
            let previous = panel.frame
            var frame = previous
            frame.size = NSSize(width: max(240, ceil(size.width)), height: max(36, ceil(size.height)))
            // Keep the right edge where it was (or where the user dragged it) when the text changes.
            frame.origin.x = previous.maxX - frame.width
            // Place it again if it is not on any display (first show, or a display was removed).
            if placed && !NSScreen.screens.contains(where: { $0.visibleFrame.intersects(frame) }) { placed = false }
            if !placed, let screen = NSScreen.screens.first {
                // Bottom right of the main display, clear of the Dock and menu bar.
                let visible = screen.visibleFrame
                frame.origin = NSPoint(x: visible.maxX - frame.width - 16, y: visible.minY + 16)
                placed = true
            }
            panel.setFrame(frame, display: true)
        }
        if !panel.isVisible { panel.orderFrontRegardless() }
    }

    func hide() { panel?.orderOut(nil) }

    @objc private func stopPressed() { onStop?() }

    private func makePanel() -> MacAgentIndicatorPanel {
        let panel = MacAgentIndicatorPanel(contentRect: NSRect(x: 0, y: 0, width: 320, height: 40),
                                           styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: true)
        panel.isFloatingPanel = true
        panel.level = .statusBar
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        panel.hidesOnDeactivate = false
        panel.becomesKeyOnlyIfNeeded = true
        panel.isMovableByWindowBackground = true
        panel.isReleasedWhenClosed = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.title = "Swarm agent activity"

        let background = NSVisualEffectView()
        background.material = .hudWindow
        background.blendingMode = .behindWindow
        background.state = .active
        background.wantsLayer = true
        background.layer?.cornerRadius = 10
        background.layer?.masksToBounds = true

        let dot = NSView()
        dot.wantsLayer = true
        dot.layer?.backgroundColor = NSColor.systemRed.cgColor
        dot.layer?.cornerRadius = 4
        dot.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([dot.widthAnchor.constraint(equalToConstant: 8), dot.heightAnchor.constraint(equalToConstant: 8)])

        label.font = .systemFont(ofSize: 12, weight: .medium)
        label.textColor = .labelColor
        label.lineBreakMode = .byTruncatingTail
        label.maximumNumberOfLines = 1
        label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        label.widthAnchor.constraint(lessThanOrEqualToConstant: 240).isActive = true

        let shortcut = NSTextField(labelWithString: MacStopShortcut.symbols)
        shortcut.font = .systemFont(ofSize: 11)
        shortcut.textColor = .secondaryLabelColor
        shortcut.setAccessibilityLabel("Stop shortcut \(MacStopShortcut.spoken)")

        let stop = MacIndicatorButton(title: "Stop", target: self, action: #selector(stopPressed))
        stop.bezelStyle = .rounded
        stop.controlSize = .small
        stop.toolTip = "Stop Mac control (\(MacStopShortcut.spoken))"
        stop.setAccessibilityLabel("Stop Mac control")

        let row = NSStackView(views: [dot, label, shortcut, stop])
        row.orientation = .horizontal
        row.alignment = .centerY
        row.spacing = 8
        row.edgeInsets = NSEdgeInsets(top: 6, left: 12, bottom: 6, right: 8)
        row.translatesAutoresizingMaskIntoConstraints = false
        background.addSubview(row)
        NSLayoutConstraint.activate([
            row.leadingAnchor.constraint(equalTo: background.leadingAnchor),
            row.trailingAnchor.constraint(equalTo: background.trailingAnchor),
            row.topAnchor.constraint(equalTo: background.topAnchor),
            row.bottomAnchor.constraint(equalTo: background.bottomAnchor),
        ])
        panel.contentView = background
        return panel
    }
}

/// Never key or main: clicking Stop does not activate Swarm or take focus from the user's app.
private final class MacAgentIndicatorPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

/// Works on the first click even though its panel never becomes key.
private final class MacIndicatorButton: NSButton {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}
#endif

#if os(macOS) && !SWARM_APP_STORE
struct MacControlPermissionsView: View {
    @ObservedObject var control: MacControlController
    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            row("Accessibility", status: control.accessibilityAllowed ? .granted : .missing,
                detail: "Click, type and control apps.", pane: "Privacy_Accessibility") { control.requestAccessibility() }
            Divider()
            row("Screen Recording", status: control.screenRecordingAllowed ? .granted : .missing,
                detail: "Show your Mac's screen to your phone and approved agents.", pane: "Privacy_ScreenCapture") { control.requestScreenRecording() }
            Divider()
            row("Full Disk Access", status: control.fullDiskAccess,
                detail: "Access protected folders. Status is a read-only heuristic, not a guarantee for every file.", pane: "Privacy_AllFiles") { }
            Divider()
            row("Automation", status: control.automationAccess,
                detail: "Allow Apple Events to System Events. Other apps may ask separately.", pane: "Privacy_Automation") { control.requestAutomation() }
            if control.screenRestartSuggested {
                Text("If you enabled Screen Recording, restart Swarm to apply the change.").font(.callout).foregroundStyle(.secondary)
                Button("Restart Swarm") { control.restartSwarm() }
            }
            Text("macOS requires you to approve access on this Mac. Input Monitoring is not required, because Swarm sends clicks and typing through Accessibility and the Stop shortcut does not read your keyboard.").font(.callout).foregroundStyle(.secondary)
        }.padding(14)
    }
    private func row(_ name: String, status: MacPermissionState, detail: String, pane: String, request: @escaping () -> Void) -> some View {
        HStack(spacing: 16) {
            VStack(alignment: .leading, spacing: 4) {
                Text(name).font(.headline)
                Text(detail).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                Text(status.rawValue).foregroundStyle(status == .granted ? Color.green : Color.secondary)
            }
            Spacer()
            Button(status == .granted ? "Settings" : "Enable") {
                if status != .granted { request() }
                control.openPrivacy(pane)
            }
        }
    }
}

struct MacControlConnectionPreferences: View {
    @ObservedObject var control: MacControlController
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Toggle("Allow control from my phone", isOn: Binding(get: { control.allowPhoneControl }, set: control.setAllowPhoneControl))
                .disabled(control.accountID.isEmpty)
            Text("Turning this off blocks the live screen and remote actions from your phone. Chats with Bots still run on the selected computer. Stop halts everything.")
                .font(.callout).foregroundStyle(.secondary)
            Toggle("Connect automatically when Swarm opens", isOn: Binding(get: { control.connectAutomatically }, set: control.setConnectAutomatically))
                .disabled(!control.savedPairing)
            Text("Enabled after your first connection. Uses only this account's saved grant. Stop keeps it off until you choose Connect again.")
                .font(.callout).foregroundStyle(.secondary)
            Toggle("Open Swarm at login", isOn: Binding(get: { control.loginEnabled }, set: control.setOpenAtLogin))
            HStack {
                Text(control.loginStatus).font(.callout).foregroundStyle(.secondary)
                Button("Login Items settings") { control.openLoginSettings() }
            }
            Toggle("Keep Mac awake while Swarm is on", isOn: $control.keepAwake)
            Text("While connected, Swarm prevents idle system sleep. Display sleep is allowed. A closed lid on battery still sleeps.")
                .font(.callout).foregroundStyle(.secondary)
            if control.keepAwake && control.connected {
                Text(control.awakeHeld ? "Keeping your Mac awake" : "Could not keep your Mac awake. Check Energy settings.").font(.callout)
            }
        }
    }
}

struct MacControlOnboardingView: View {
    @ObservedObject var control: MacControlController
    @Environment(\.openWindow) private var openWindow
    @Environment(\.dismiss) private var dismiss
    @State private var step = 0
    private let titles = ["Sign in", "Approve agent access", "Allow macOS permissions", "Connect this Mac"]
    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            Text("Set up Mac access").font(.largeTitle)
            Text("Step \(step + 1) of 4: \(titles[step])").font(.headline)
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if step == 0 {
                        Text(control.accountID.isEmpty ? "Sign in in the main Swarm window, then return here." : "Signed in as \(control.accountLabel)")
                        Text(control.serverLabel).foregroundStyle(.secondary).textSelection(.enabled)
                        Button("Open Swarm to sign in") { openWindow(id: "main") }
                    } else if step == 1 {
                        Text("Approved agents act as your Mac user. Commands, files and screen content may reach your Swarm server and configured AI providers.")
                        Toggle("Terminal, run commands and installed tools", isOn: $control.consent.terminal)
                        Toggle("Files, read, change and delete accessible files", isOn: $control.consent.files)
                        Toggle("Browsers, use websites and signed-in pages", isOn: $control.consent.browsers)
                        Toggle("Desktop, see the screen, click and type", isOn: $control.consent.desktop)
                        Button("Approve all") { control.consent = MacControlConsent(terminal: true, files: true, browsers: true, desktop: true) }
                    } else if step == 2 {
                        MacControlPermissionsView(control: control)
                        Text("You can continue with limited access. Missing permissions prevent the corresponding screen, input, protected-file or app actions.")
                            .font(.callout).foregroundStyle(.secondary)
                    } else {
                        MacControlConnectionPreferences(control: control)
                        Text("Keep Swarm running to reach this Mac from your phone. Stop now or \(MacStopShortcut.symbols) always ends control.")
                        if let message = control.message { Text(message).foregroundStyle(.secondary) }
                        if let failure = control.failure { Text(failure).foregroundStyle(.red) }
                    }
                }.frame(maxWidth: .infinity, alignment: .leading).padding(4)
            }
            HStack {
                Button("Close") { dismiss() }
                Spacer()
                if step > 0 { Button("Back") { step -= 1 } }
                if control.running || control.busy || control.restarting { Button("Stop now") { control.stopNow() } }
                if step < 3 {
                    Button("Continue") { step += 1 }
                        .disabled((step == 0 && control.accountID.isEmpty) || (step == 1 && !control.consent.complete))
                } else if control.connected {
                    Button("Done") { dismiss() }.buttonStyle(.borderedProminent)
                } else {
                    Button("Connect this Mac") { control.start() }.buttonStyle(.borderedProminent).disabled(!control.canStart)
                }
            }
        }
        .padding(24).frame(width: 620, height: 650)
        .task { control.refreshPermissions(); await control.refresh() }
    }
}
#endif
