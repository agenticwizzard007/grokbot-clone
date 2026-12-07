import AVFoundation
import Speech
import WebKit
#if os(iOS)
import UIKit
#endif

// WebKit retains handlers. The proxy lets the shell own the bridge and its lifetime.
@MainActor
private final class NativeVoiceMessageProxy: NSObject, WKScriptMessageHandler {
    weak var bridge: NativeVoiceBridge?
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        bridge?.userContentController(controller, didReceive: message)
    }
}

@MainActor
final class NativeVoiceBridge: NSObject, WKScriptMessageHandler, AVSpeechSynthesizerDelegate {
    private weak var webView: WKWebView?
    private var address: ServerAddress
    private var script: WKUserScript?
    private var pageGeneration = UUID()
    private var acceptsMessages = false
    private let synthesizer = AVSpeechSynthesizer()
    private var utterances: [ObjectIdentifier: String] = [:]
    private var engine: AVAudioEngine?
    private var hasInputTap = false
    private var capture: Task<Void, Never>?
    private var startup: Task<Void, Never>?
    private var finishTimeout: Task<Void, Never>?
    private var session: NativeSpeechSession?
    private var request: ListenRequest?
    private let parakeet = NativeParakeetModels()
    #if os(iOS)
    private var previousAudioSession: (AVAudioSession.Category, AVAudioSession.Mode, AVAudioSession.CategoryOptions)?
    #endif

    private struct ListenRequest {
        let token = UUID()
        let id: String
        let mode: NativeVoiceCommand.Mode
        var text = ""
        var activity = NativeVoiceActivity()
        var lastLevel: TimeInterval = 0
        var stopping = false
    }

    init(webView: WKWebView, address: ServerAddress) {
        self.webView = webView
        self.address = address
        super.init()
        synthesizer.delegate = self
        let proxy = NativeVoiceMessageProxy()
        proxy.bridge = self
        webView.configuration.userContentController.add(proxy, name: "swarmVoice")
        configure(address: address)
        #if os(iOS)
        NotificationCenter.default.addObserver(self, selector: #selector(interrupted), name: UIApplication.didEnterBackgroundNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(interrupted), name: AVAudioSession.interruptionNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(interrupted), name: AVAudioSession.routeChangeNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(interrupted), name: AVAudioSession.mediaServicesWereResetNotification, object: nil)
        #endif
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
        capture?.cancel()
        startup?.cancel()
        finishTimeout?.cancel()
        engine?.stop()
    }

    func configure(address: ServerAddress) {
        stopForNavigation()
        self.address = address
        guard let controller = webView?.configuration.userContentController else { return }
        let others = controller.userScripts.filter { $0 !== script }
        controller.removeAllUserScripts()
        others.forEach { controller.addUserScript($0) }
        let next = WKUserScript(source: NativeVoiceJavaScript.bootstrap(server: address.url), injectionTime: .atDocumentStart, forMainFrameOnly: true)
        controller.addUserScript(next)
        script = next
    }

    func stopForNavigation() {
        acceptsMessages = false
        pageGeneration = UUID()
        parakeet.cancelInstallation()
        stopAll()
    }

    func pageCommitted() { acceptsMessages = true }

    // Called by both representable dismantle hooks, as well as navigation and backgrounding.
    func stopAll() {
        cancelListening()
        stopSpeaking()
    }

    #if os(iOS)
    @objc private func interrupted(_ notification: Notification) {
        if notification.name == UIApplication.didEnterBackgroundNotification, parakeet.cancelInstallation() {
            emit(["type": "models", "state": "failed", "progress": 0])
        }
        // Stop on unplug, not the category and route changes made during our own setup.
        if notification.name == AVAudioSession.routeChangeNotification {
            let reason = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
            guard reason == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue ||
                    reason == AVAudioSession.RouteChangeReason.noSuitableRouteForCategory.rawValue else { return }
        }
        if let id = request?.id { error(id: id, code: "unavailable", message: "Voice input was interrupted. Start listening again.") }
        stopAll()
    }
    #endif

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "swarmVoice", acceptsMessages, let webView,
              message.webView === webView, message.frameInfo.isMainFrame,
              let frame = message.frameInfo.request.url, address.contains(frame),
              let page = webView.url, address.contains(page) else { return }
        #if os(iOS)
        guard UIApplication.shared.applicationState == .active else { return }
        #endif
        guard let command = NativeVoiceCommand(body: message.body) else {
            error(code: "failed", message: "Invalid native voice request.")
            return
        }
        switch command {
        case .capabilities: reportCapabilities()
        case .installParakeet:
            parakeet.install { [weak self] state, progress in
                self?.emit(["type": "models", "state": state, "progress": progress])
                if state == "ready" || state == "failed" { self?.reportCapabilities() }
            }
        case let .listenStart(id, mode, locale): startListening(id: id, mode: mode, locale: locale)
        case let .listenStop(id): if request?.id == id { finishListening() }
        case let .listenCancel(id): if request?.id == id { stopAll() }
        case let .speak(id, text, voice, rate): speak(id: id, text: text, voice: voice, rate: rate)
        case .speakStop: stopSpeaking()
        }
    }

    private func reportCapabilities() {
        let generation = pageGeneration
        Task { [weak self] in
            let available = await Self.onDeviceAvailable(locale: .current)
            guard let self, self.pageGeneration == generation else { return }
            let local = self.parakeet.models != nil && NativeParakeetPolicy.language(for: .current) != nil
            let tts = !AVSpeechSynthesisVoice.speechVoices().isEmpty
            let stt: Any
            if local { stt = "parakeet" }
            else if available { stt = "apple" }
            else { stt = NSNull() }
            self.emit(["type": "capabilities", "stt": stt, "tts": tts ? "apple" : NSNull(),
                       "sttReady": local || available, "ttsReady": tts])
        }
    }

    private static func onDeviceAvailable(locale: Locale) async -> Bool {
        #if compiler(>=6.2)
        if #available(iOS 26.0, macOS 26.0, *), await NativeAnalyzerSpeech.installedLocale(for: locale) != nil { return true }
        #endif
        return SFSpeechRecognizer(locale: locale)?.supportsOnDeviceRecognition == true
    }

    private static func permissions(speechRequired: Bool) async -> Bool {
        let microphone = await withCheckedContinuation { continuation in
            AVCaptureDevice.requestAccess(for: .audio) { continuation.resume(returning: $0) }
        }
        guard microphone, !Task.isCancelled else { return false }
        if !speechRequired { return true }
        let speech = await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0) }
        }
        return speech == .authorized
    }

    private func startListening(id: String, mode: NativeVoiceCommand.Mode, locale: String?) {
        cancelListening()
        let pending = ListenRequest(id: id, mode: mode)
        request = pending
        let requestedLocale = Locale(identifier: locale ?? Locale.current.identifier)
        let useParakeet = mode == .dictation && parakeet.models != nil && NativeParakeetPolicy.language(for: requestedLocale) != nil
        startup = Task { [weak self] in
            let allowed = await Self.permissions(speechRequired: !useParakeet)
            guard let self, self.request?.token == pending.token, !Task.isCancelled else { return }
            guard allowed else {
                let message = useParakeet ? "Allow microphone access in Settings to use dictation." : "Allow microphone and speech recognition access in Settings to use voice input."
                self.failListen(token: pending.token, code: "permission", message: message)
                return
            }
            do { try await self.beginCapture(token: pending.token, locale: requestedLocale, useParakeet: useParakeet) }
            catch {
                self.failListen(token: pending.token, code: "unavailable", message: "On-device speech is unavailable for this language or audio device.")
            }
        }
    }

    private func beginCapture(token: UUID, locale: Locale, useParakeet: Bool) async throws {
        #if compiler(>=6.2)
        var analyzerLocale: Locale?
        if #available(iOS 26.0, macOS 26.0, *), !useParakeet { analyzerLocale = await NativeAnalyzerSpeech.installedLocale(for: locale) }
        #endif
        guard request?.token == token, !Task.isCancelled else { return }
        try activateAudioSession()
        let engine = AVAudioEngine()
        self.engine = engine
        // Voice processing cancels speaker echo before recognition and the energy detector.
        try engine.inputNode.setVoiceProcessingEnabled(true)
        let format = engine.inputNode.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else { throw CocoaError(.featureUnsupported) }
        let result: (String, Bool) -> Void = { [weak self] text, final in self?.recognized(text, final: final, token: token) }
        let failed: () -> Void = { [weak self] in
            guard let self, self.request?.token == token else { return }
            if self.request?.stopping == true { self.completeListening(token: token) }
            else { self.failListen(token: token, code: "failed", message: "On-device speech recognition stopped. Try listening again.") }
        }
        var next: NativeSpeechSession?
        if useParakeet, let models = parakeet.models {
            next = try await NativeParakeetSpeech(models: models, locale: locale, result: result) { [weak self] in
                self?.failListen(token: token, code: "failed", message: "Parakeet could not finish dictation. Please try again.")
            }
        }
        #if compiler(>=6.2)
        if #available(iOS 26.0, macOS 26.0, *), next == nil, let analyzerLocale {
            next = try? await NativeAnalyzerSpeech(locale: analyzerLocale, inputFormat: format, result: result,
                                                  completed: { [weak self] in self?.completeListening(token: token) }, failure: failed)
        }
        #endif
        guard request?.token == token, !Task.isCancelled else { next?.cancel(); return }
        if next == nil {
            guard let recognizer = SFSpeechRecognizer(locale: locale), recognizer.supportsOnDeviceRecognition else {
                throw CocoaError(.featureUnsupported)
            }
            next = NativeLegacySpeech(recognizer: recognizer, result: result, failure: failed)
        }
        session = next
        let (stream, continuation) = AsyncStream.makeStream(of: (AVAudioPCMBuffer, TimeInterval).self, bufferingPolicy: .bufferingNewest(8))
        engine.inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
            // Tap buffers are reused by AVAudioEngine. Own the samples before crossing queues.
            guard let copy = AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: buffer.frameLength) else { return }
            copy.frameLength = buffer.frameLength
            let source = UnsafeMutableAudioBufferListPointer(buffer.mutableAudioBufferList)
            let destination = UnsafeMutableAudioBufferListPointer(copy.mutableAudioBufferList)
            for (from, to) in zip(source, destination) {
                if let src = from.mData, let dst = to.mData { memcpy(dst, src, Int(min(from.mDataByteSize, to.mDataByteSize))) }
            }
            continuation.yield((copy, ProcessInfo.processInfo.systemUptime))
        }
        hasInputTap = true
        capture = Task { [weak self] in
            for await (buffer, time) in stream {
                guard !Task.isCancelled else { break }
                self?.consume(buffer, at: time, token: token)
            }
            continuation.finish()
        }
        engine.prepare()
        try engine.start()
        emit(["type": "listening", "id": request!.id])
    }

    private func consume(_ buffer: AVAudioPCMBuffer, at time: TimeInterval, token: UUID) {
        guard var active = request, active.token == token, !active.stopping else { return }
        var sum: Float = 0
        if let samples = buffer.floatChannelData?.pointee, buffer.frameLength > 0 {
            for i in 0..<Int(buffer.frameLength) { sum += samples[i] * samples[i] }
        }
        let rms = buffer.frameLength == 0 ? 0 : sqrt(sum / Float(buffer.frameLength))
        let event = active.activity.update(rms: rms, at: time)
        if time - active.lastLevel >= 1.0 / 15 {
            active.lastLevel = time
            emit(["type": "level", "id": active.id, "value": NativeVoiceActivity.level(rms: rms)])
        }
        request = active
        do { try session?.append(buffer) }
        catch { failListen(token: token, code: "failed", message: "Voice audio could not be processed."); return }
        if event == .speechStart { emit(["type": "speechStart", "id": active.id]) }
        if active.mode == .talk, event == .endOfTurn {
            emit(["type": "endOfTurn", "id": active.id])
            finishListening()
        }
    }

    private func recognized(_ text: String, final: Bool, token: UUID) {
        guard request?.token == token else { return }
        request?.text = text
        emit(["type": "partial", "id": request!.id, "text": text])
        if final { completeListening(token: token) }
    }

    private func finishListening() {
        guard let active = request, !active.stopping else { return }
        request?.stopping = true
        stopCapture()
        startup?.cancel()
        guard let session else { completeListening(token: active.token); return }
        session.finish()
        let timeout = session.finalizationTimeout
        let allowsPartial = session.allowsPartialFinal
        // Always close promptly even when an engine fails to deliver its last callback.
        finishTimeout = Task { [weak self] in
            try? await Task.sleep(nanoseconds: timeout)
            guard !Task.isCancelled else { return }
            if allowsPartial { self?.completeListening(token: active.token) }
            else { self?.failListen(token: active.token, code: "failed", message: "Parakeet dictation took too long to finish. Please try again.") }
        }
    }

    private func completeListening(token: UUID) {
        guard let active = request, active.token == token else { return }
        if active.mode == .talk, !active.stopping { emit(["type": "endOfTurn", "id": active.id]) }
        cancelListening()
        emit(["type": "final", "id": active.id, "text": active.text])
    }

    private func stopCapture() {
        if let engine {
            engine.stop()
            if hasInputTap { engine.inputNode.removeTap(onBus: 0) }
        }
        hasInputTap = false
        engine = nil
        capture?.cancel()
        capture = nil
    }

    private func cancelListening() {
        request = nil
        startup?.cancel(); startup = nil
        finishTimeout?.cancel(); finishTimeout = nil
        stopCapture()
        session?.cancel(); session = nil
        restoreAudioSessionIfIdle()
    }

    private func failListen(token: UUID, code: String, message: String) {
        guard let active = request, active.token == token else { return }
        cancelListening()
        error(id: active.id, code: code, message: message)
    }

    private func speak(id: String, text: String, voice: String?, rate: Double) {
        guard utterances.count < 32 else { error(id: id, code: "failed", message: "The voice queue is full."); return }
        let voices = AVSpeechSynthesisVoice.speechVoices()
        let choices = voices.map { NativeVoiceChoice(id: $0.identifier, language: $0.language, quality: $0.quality.rawValue) }
        guard let choice = NativeVoiceChoice.best(in: choices, locale: Locale.current.identifier, requested: voice),
              let selected = voices.first(where: { $0.identifier == choice.id }) else {
            error(id: id, code: "unavailable", message: "No installed voice is available for this language.")
            return
        }
        do { try activateAudioSession() }
        catch { self.error(id: id, code: "failed", message: "Voice playback could not start."); restoreAudioSessionIfIdle(); return }
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = selected
        utterance.rate = min(AVSpeechUtteranceMaximumSpeechRate, max(AVSpeechUtteranceMinimumSpeechRate, AVSpeechUtteranceDefaultSpeechRate * Float(rate)))
        utterances[ObjectIdentifier(utterance)] = id
        synthesizer.speak(utterance)
    }

    private func stopSpeaking() {
        utterances.removeAll()
        synthesizer.stopSpeaking(at: .immediate)
        emit(["type": "speakIdle"])
        restoreAudioSessionIfIdle()
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didStart utterance: AVSpeechUtterance) {
        Task { @MainActor [weak self] in
            guard let self, let id = self.utterances[ObjectIdentifier(utterance)] else { return }
            self.emit(["type": "speakStart", "id": id])
        }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor [weak self] in self?.speechEnded(utterance) }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        Task { @MainActor [weak self] in self?.speechEnded(utterance) }
    }

    private func speechEnded(_ utterance: AVSpeechUtterance) {
        guard let id = utterances.removeValue(forKey: ObjectIdentifier(utterance)) else { return }
        emit(["type": "speakEnd", "id": id])
        if utterances.isEmpty { emit(["type": "speakIdle"]); restoreAudioSessionIfIdle() }
    }

    private func activateAudioSession() throws {
        #if os(iOS)
        guard previousAudioSession == nil else { return }
        let audio = AVAudioSession.sharedInstance()
        previousAudioSession = (audio.category, audio.mode, audio.categoryOptions)
        try audio.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetooth])
        try audio.setActive(true)
        #endif
    }

    private func restoreAudioSessionIfIdle() {
        #if os(iOS)
        guard request == nil, utterances.isEmpty, let previous = previousAudioSession else { return }
        previousAudioSession = nil
        let audio = AVAudioSession.sharedInstance()
        try? audio.setActive(false, options: .notifyOthersOnDeactivation)
        try? audio.setCategory(previous.0, mode: previous.1, options: previous.2)
        #endif
    }

    private func error(id: String? = nil, code: String, message: String) {
        var detail: [String: Any] = ["type": "error", "code": code, "message": message]
        if let id { detail["id"] = id }
        emit(detail)
    }

    private func emit(_ detail: [String: Any]) {
        guard acceptsMessages, let webView, let page = webView.url, address.contains(page),
              let javascript = NativeVoiceJavaScript.event(detail) else { return }
        webView.evaluateJavaScript(javascript, completionHandler: nil)
    }
}
