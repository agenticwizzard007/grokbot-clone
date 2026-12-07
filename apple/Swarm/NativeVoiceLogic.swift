import Foundation
import CoreFoundation

/// Audio-session notifications may originate off the main thread.
@MainActor
final class NativeVoiceNotifications {
    private let center: NotificationCenter
    private var observers: [NSObjectProtocol] = []
    private var active = true

    init(center: NotificationCenter = .default, names: [Notification.Name], receive: @escaping @MainActor (Notification) -> Void) {
        self.center = center
        for name in names {
            observers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] notification in
                Task { @MainActor [weak self] in
                    guard self?.active == true else { return }
                    receive(notification)
                }
            })
        }
    }

    func invalidate() {
        active = false
        observers.forEach { center.removeObserver($0) }
        observers.removeAll()
    }

    deinit { observers.forEach { center.removeObserver($0) } }
}

enum NativeVoiceCapabilities {
    static func detail(appleSTT: Bool, parakeetLoaded: Bool, locale: Locale, appleTTS: Bool) -> [String: Any] {
        let stt: Any = appleSTT ? "apple" : NSNull()
        let dictation: Any
        if parakeetLoaded, NativeParakeetPolicy.language(for: locale) != nil { dictation = "parakeet" }
        else { dictation = stt }
        return ["type": "capabilities", "stt": stt, "sttReady": appleSTT,
                "dictation": dictation, "tts": appleTTS ? "apple" : NSNull(), "ttsReady": appleTTS]
    }
}

enum NativeVoiceCommand: Equatable {
    enum Mode: String { case dictation, talk }
    case capabilities
    case installParakeet
    case listenStart(id: String, mode: Mode, locale: String?)
    case listenStop(id: String)
    case listenCancel(id: String)
    case speak(id: String, text: String, voice: String?, rate: Double)
    case speakStop

    init?(body: Any) {
        guard let data = body as? [String: Any], let op = data["op"] as? String else { return nil }
        func string(_ key: String, limit: Int) -> String? {
            guard let value = data[key] as? String, !value.isEmpty, value.count <= limit else { return nil }
            return value
        }
        switch op {
        case "capabilities": self = .capabilities
        case "installModels":
            guard data["engine"] as? String == "parakeet" else { return nil }
            self = .installParakeet
        case "speakStop": self = .speakStop
        case "listenStart":
            guard let id = string("id", limit: 128), let value = data["mode"] as? String,
                  let mode = Mode(rawValue: value),
                  data["locale"] == nil || string("locale", limit: 100) != nil else { return nil }
            self = .listenStart(id: id, mode: mode, locale: data["locale"] as? String)
        case "listenStop", "listenCancel":
            guard let id = string("id", limit: 128) else { return nil }
            self = op == "listenStop" ? .listenStop(id: id) : .listenCancel(id: id)
        case "speak":
            guard let id = string("id", limit: 128), let text = string("text", limit: 32_768),
                  !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  data["voice"] == nil || string("voice", limit: 256) != nil else { return nil }
            var rate = 1.0
            if let value = data["rate"] {
                guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
                      number.doubleValue.isFinite, (0.1...3).contains(number.doubleValue) else { return nil }
                rate = number.doubleValue
            }
            self = .speak(id: id, text: text, voice: data["voice"] as? String, rate: rate)
        default: return nil
        }
    }
}

struct NativeVoiceModelProgress {
    private var compiled: Set<String> = []
    private(set) var value = 0.0

    // The library reports progress for each component separately. Reserve the last
    // five percent for vocabulary validation and loading all four Core ML models.
    mutating func update(fraction: Double, compiling: String? = nil) -> Double {
        guard fraction.isFinite else { return value }
        if let compiling { compiled.insert(compiling) }
        let current = compiling == nil ? min(1, max(0, fraction)) : 0
        value = max(value, min(0.95, (Double(compiled.count) + current) / 4 * 0.95))
        return value
    }
}

enum NativeParakeetPolicy {
    // Published Parakeet TDT v3 language coverage. Other locales keep Apple speech.
    static let languages: Set<String> = ["en", "es", "fr", "de", "bg", "hr", "cs", "da", "nl", "et", "fi", "el", "hu", "it", "lv", "lt", "mt", "pl", "pt", "ro", "sk", "sl", "sv", "ru", "uk"]

    static func language(for locale: Locale) -> String? {
        let code = locale.language.languageCode?.identifier ?? ""
        return languages.contains(code) ? code : nil
    }
}

struct NativeVoiceActivity {
    enum Event: Equatable { case speechStart, endOfTurn }
    private(set) var speaking = false
    private var lastSpeech: TimeInterval?
    private var ended = false
    let threshold: Float = 0.015
    let silence: TimeInterval = 0.7

    // Use monotonic capture time, not wall time or the number of callbacks.
    mutating func update(rms: Float, at time: TimeInterval) -> Event? {
        guard rms.isFinite, time.isFinite, !ended else { return nil }
        if rms >= threshold {
            lastSpeech = time
            if !speaking { speaking = true; return .speechStart }
        } else if speaking, let lastSpeech, time - lastSpeech >= silence {
            ended = true
            return .endOfTurn
        }
        return nil
    }

    static func level(rms: Float) -> Float {
        guard rms.isFinite else { return 0 }
        return min(1, max(0, rms * 5))
    }
}

struct NativeVoiceChoice: Equatable {
    let id: String
    let language: String
    let quality: Int

    static func best(in voices: [Self], locale: String, requested: String?) -> Self? {
        if let requested, let exact = voices.first(where: { $0.id == requested }) { return exact }
        func normalized(_ value: String) -> String { value.replacingOccurrences(of: "_", with: "-").lowercased() }
        let language = normalized(requested ?? locale)
        let candidates = voices.filter { normalized($0.language) == language }
        let matching = candidates.isEmpty ? voices.filter {
            normalized($0.language).split(separator: "-").first == language.split(separator: "-").first
        } : candidates
        return matching.sorted {
            $0.quality == $1.quality ? $0.id < $1.id : $0.quality > $1.quality
        }.first
    }
}

enum NativeVoiceJavaScript {
    static func event(_ detail: [String: Any]) -> String? {
        guard JSONSerialization.isValidJSONObject(detail),
              let data = try? JSONSerialization.data(withJSONObject: detail, options: [.sortedKeys]),
              let json = String(data: data, encoding: .utf8) else { return nil }
        return "window.dispatchEvent(new CustomEvent('swarm-voice', { detail: \(json) }));"
    }

    static func bootstrap(server: URL) -> String {
        // URL is validated by ServerAddress. JSON still handles all JS escaping.
        let data = try! JSONSerialization.data(withJSONObject: [server.absoluteString])
        let json = String(data: data, encoding: .utf8)!
        return "if (window === window.top && location.origin === new URL(\(json)[0]).origin) { window.__swarmNativeVoice = { version: 1 }; }"
    }
}
