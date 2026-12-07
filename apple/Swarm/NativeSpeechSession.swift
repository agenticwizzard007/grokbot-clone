import AVFoundation
import Speech

@MainActor
protocol NativeSpeechSession: AnyObject {
    var finalizationTimeout: UInt64 { get }
    var allowsPartialFinal: Bool { get }
    func append(_ buffer: AVAudioPCMBuffer) throws
    func finish()
    func cancel()
}

extension NativeSpeechSession {
    var finalizationTimeout: UInt64 { 2_000_000_000 }
    var allowsPartialFinal: Bool { true }
}

@MainActor
final class NativeLegacySpeech: NativeSpeechSession {
    private let recognizer: SFSpeechRecognizer
    private let request = SFSpeechAudioBufferRecognitionRequest()
    private var task: SFSpeechRecognitionTask?

    init(recognizer: SFSpeechRecognizer, result: @escaping (String, Bool) -> Void, failure: @escaping () -> Void) {
        self.recognizer = recognizer
        // The caller also checks supportsOnDeviceRecognition. Never allow a server fallback.
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        task = recognizer.recognitionTask(with: request) { value, error in
            Task { @MainActor in
                if let value { result(value.bestTranscription.formattedString, value.isFinal) }
                else if error != nil { failure() }
            }
        }
    }

    func append(_ buffer: AVAudioPCMBuffer) throws { request.append(buffer) }
    func finish() { request.endAudio() }
    func cancel() { request.endAudio(); task?.cancel(); task = nil }
}

// Older Xcode SDKs can still build the iOS 17 / macOS 14 fallback in Swift 5 mode.
#if compiler(>=6.2)
@available(iOS 26.0, macOS 26.0, *)
@MainActor
final class NativeAnalyzerSpeech: NativeSpeechSession {
    private let analyzer: SpeechAnalyzer
    private let continuation: AsyncStream<AnalyzerInput>.Continuation
    private let converter: AVAudioConverter?
    private let format: AVAudioFormat
    private var results: Task<Void, Never>?
    private var finalizer: Task<Void, Never>?
    private let completed: () -> Void
    private let failure: () -> Void

    static func installedLocale(for locale: Locale) async -> Locale? {
        guard SpeechTranscriber.isAvailable,
              let supported = await SpeechTranscriber.supportedLocale(equivalentTo: locale) else { return nil }
        let installed = await SpeechTranscriber.installedLocales
        return installed.contains(supported) ? supported : nil
    }

    init(locale: Locale, inputFormat: AVAudioFormat, result: @escaping (String, Bool) -> Void,
         completed: @escaping () -> Void, failure: @escaping () -> Void) async throws {
        let transcriber = SpeechTranscriber(locale: locale, preset: .progressiveTranscription)
        guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber], considering: inputFormat) else {
            throw CocoaError(.featureUnsupported)
        }
        self.format = format
        self.completed = completed
        self.failure = failure
        let converter = inputFormat == format ? nil : AVAudioConverter(from: inputFormat, to: format)
        guard inputFormat == format || converter != nil else { throw CocoaError(.featureUnsupported) }
        self.converter = converter
        let (stream, continuation) = AsyncStream.makeStream(of: AnalyzerInput.self, bufferingPolicy: .bufferingNewest(16))
        self.continuation = continuation
        analyzer = SpeechAnalyzer(modules: [transcriber])
        try await analyzer.prepareToAnalyze(in: format)
        try await analyzer.start(inputSequence: stream)
        results = Task { @MainActor in
            var committed = ""
            do {
                for try await value in transcriber.results {
                    guard !Task.isCancelled else { return }
                    let text = String(value.text.characters)
                    let full = committed + text
                    if value.isFinal { committed = full }
                    // Analyzer finals are segments. Only finish() ends the bridge request.
                    result(full, false)
                }
                if !Task.isCancelled { completed() }
            } catch { if !Task.isCancelled { failure() } }
        }
    }

    func append(_ buffer: AVAudioPCMBuffer) throws {
        let output: AVAudioPCMBuffer
        if let converter {
            let capacity = AVAudioFrameCount(ceil(Double(buffer.frameLength) * format.sampleRate / buffer.format.sampleRate)) + 32
            guard let converted = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { throw CocoaError(.coderInvalidValue) }
            var supplied = false
            var error: NSError?
            let status = converter.convert(to: converted, error: &error) { _, state in
                if supplied { state.pointee = .noDataNow; return nil }
                supplied = true
                state.pointee = .haveData
                return buffer
            }
            if let error { throw error }
            guard status != .error else { throw CocoaError(.coderInvalidValue) }
            output = converted
        } else { output = buffer }
        guard output.frameLength > 0 else { return }
        if case .dropped = continuation.yield(AnalyzerInput(buffer: output)) { throw CocoaError(.coderInvalidValue) }
    }

    func finish() {
        continuation.finish()
        finalizer = Task { [analyzer, failure] in
            do { try await analyzer.finalizeAndFinishThroughEndOfInput() }
            catch { if !Task.isCancelled { failure() } }
        }
    }

    func cancel() {
        continuation.finish()
        results?.cancel()
        finalizer?.cancel()
        Task { [analyzer] in await analyzer.cancelAndFinishNow() }
    }
}
#endif
