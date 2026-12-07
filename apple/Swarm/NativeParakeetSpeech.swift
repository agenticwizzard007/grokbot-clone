import AVFoundation
import FluidAudio
import Foundation

#if compiler(<6.2)
#error("Parakeet requires Xcode 26.4 or later with package traits enabled.")
#endif

// Nothing loads or downloads at launch. installModels is the explicit opt in for
// this app session; subsequent sessions reuse the downloaded Application Support files.
@MainActor
final class NativeParakeetModels {
    private(set) var models: AsrModels?
    private var installation: Task<Void, Never>?
    private var generation = UUID()
    private var progress = NativeVoiceModelProgress()
    private var lastReportedProgress = 0.0

    func install(report: @escaping (String, Double) -> Void) {
        if models != nil { report("ready", 1); return }
        if installation != nil { report("downloading", progress.value); return }
        generation = UUID()
        let token = generation
        progress = NativeVoiceModelProgress()
        lastReportedProgress = 0
        report("downloading", 0)
        installation = Task { [weak self] in
            do {
                let loaded = try await NativeParakeetLoader().load { update in
                    let fraction = update.fractionCompleted
                    let compiling: String?
                    if case .compiling(let name) = update.phase { compiling = name } else { compiling = nil }
                    Task { @MainActor [weak self] in
                        guard let self, self.generation == token, self.installation != nil else { return }
                        let next = self.progress.update(fraction: fraction, compiling: compiling)
                        if next - self.lastReportedProgress >= 0.005 {
                            self.lastReportedProgress = next
                            report("downloading", next)
                        }
                    }
                }
                guard let self, self.generation == token, !Task.isCancelled else { return }
                self.models = loaded
                self.installation = nil
                report("ready", 1)
            } catch {
                guard let self, self.generation == token else { return }
                self.installation = nil
                report("failed", self.progress.value)
            }
        }
    }

    @discardableResult
    func cancelInstallation() -> Bool {
        let wasInstalling = installation != nil
        generation = UUID()
        installation?.cancel()
        installation = nil
        return wasInstalling
    }

    deinit { installation?.cancel() }
}

// Core ML loading stays off the main actor. Local reload never contacts a server.
private actor NativeParakeetLoader {
    func load(progress: @escaping ProgressHandler) async throws -> AsrModels {
        var root = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent("Swarm/Voice", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try root.setResourceValues(values)
        let directory = root.appendingPathComponent(Repo.parakeetV3.folderName, isDirectory: true)
        try Task.checkCancellation()
        if !AsrModels.modelsExist(at: directory, version: .v3, encoderPrecision: .int8) {
            try await AsrModels.download(to: directory, version: .v3, encoderPrecision: .int8, progressHandler: progress)
        }
        try Task.checkCancellation()
        let models = try AsrModels.loadLocal(from: directory, version: .v3, encoderPrecision: .int8)
        try Task.checkCancellation()
        return models
    }
}

@MainActor
final class NativeParakeetSpeech: NativeSpeechSession {
    private let manager: SlidingWindowAsrManager
    private let continuation: AsyncStream<AVAudioPCMBuffer>.Continuation
    private var audio: Task<Void, Never>?
    private var updates: Task<Void, Never>?
    private var closed = false
    private var capturedSeconds = 0.0

    // Slow devices must finish decoding before a final is sent. A timeout is an
    // error, never a fabricated final containing only an early partial transcript.
    let finalizationTimeout: UInt64 = 30_000_000_000
    let allowsPartialFinal = false

    init(models: AsrModels, locale: Locale, result: @escaping (String, Bool) -> Void,
         failure: @escaping () -> Void) async throws {
        let hint = NativeParakeetPolicy.language(for: locale).flatMap(Language.init(rawValue:))
        let manager = SlidingWindowAsrManager(config: SlidingWindowAsrConfig.streaming.applying(language: hint))
        self.manager = manager
        let (stream, continuation) = AsyncStream.makeStream(of: AVAudioPCMBuffer.self, bufferingPolicy: .bufferingOldest(16))
        self.continuation = continuation
        try await manager.loadModels(models)
        let messages = await manager.transcriptionUpdates
        try await manager.startStreaming()
        updates = Task { @MainActor in
            for await update in messages {
                guard !Task.isCancelled else { return }
                let text = [update.confirmedTranscript, update.volatileTranscript].filter { !$0.isEmpty }.joined(separator: " ")
                result(text, false)
            }
        }
        audio = Task { @MainActor in
            for await buffer in stream {
                guard !Task.isCancelled else { return }
                await manager.streamAudio(buffer)
            }
            guard !Task.isCancelled else { return }
            do {
                let text = try await manager.finish()
                guard !Task.isCancelled else { return }
                result(text, true)
            } catch { if !Task.isCancelled { failure() } }
        }
    }

    func append(_ buffer: AVAudioPCMBuffer) throws {
        guard !closed else { return }
        // Bound queued audio even on a device that decodes slower than real time.
        capturedSeconds += Double(buffer.frameLength) / buffer.format.sampleRate
        guard capturedSeconds <= 300 else { throw CocoaError(.coderInvalidValue) }
        if case .dropped = continuation.yield(buffer) { throw CocoaError(.coderInvalidValue) }
    }

    func finish() { closed = true; continuation.finish() }

    func cancel() {
        closed = true
        continuation.finish()
        audio?.cancel()
        updates?.cancel()
        Task { [manager] in await manager.cleanup() }
    }
}
