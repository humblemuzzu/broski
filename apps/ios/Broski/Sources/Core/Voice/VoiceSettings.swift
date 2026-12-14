import BroskiCore
import Foundation
import os

/// Dictation's settings: each engine's API key in the app's keychain, the rest in `UserDefaults`
/// (`@AppStorage`) under these keys.
nonisolated enum VoicePreference {
    /// The speech model: `VoiceEngine`'s raw value.
    static let engine = "voice.engine"
    /// xAI's language code, or `VoiceLanguage.detect`.
    static let language = "voice.language"
    /// Gemini's BCP-47 locale, or `VoiceLanguage.detect`.
    static let geminiLanguage = "voice.geminiLanguage"
    static let sendAfterDictating = "voice.sendAfterDictating"
    static let projectWords = "voice.projectWords"
    /// The person's own words, one per line.
    static let dictionary = "voice.dictionary"
}

/// Which speech model turns a recording into text.
nonisolated enum VoiceEngine: String, CaseIterable, Sendable {
    case grok
    case gemini

    var title: String {
        switch self {
        case .grok: "Grok Voice Transcribe 2.0"
        case .gemini: "Gemini Transcribe 1"
        }
    }

    var service: String {
        switch self {
        case .grok: "xAI"
        case .gemini: "Google"
        }
    }

    var model: String {
        switch self {
        case .grok: "Grok"
        case .gemini: "Gemini"
        }
    }

    var keyName: String {
        switch self {
        case .grok: "xAI Key"
        case .gemini: "Gemini API Key"
        }
    }

    var core: DictationEngine {
        switch self {
        case .grok: .grok
        case .gemini: .gemini
        }
    }
}

nonisolated enum VoiceLanguage {
    static let detect = "detect"
    /// xAI's default language code.
    static let standard = "en"
    /// Gemini's default BCP-47 locale.
    static let geminiStandard = "en-US"
}

/// What a recording goes out with, read when it does.
nonisolated struct VoiceSettings: Equatable, Sendable {
    var engine: VoiceEngine
    /// xAI's language code; `nil` lets xAI detect it.
    var language: String?
    /// Gemini's BCP-47 locale; `nil` lets Gemini detect it.
    var geminiLanguage: String?
    var sendAfterDictating: Bool
    var projectWords: Bool
    var dictionary: [String]

    var activeLanguage: String? { engine == .gemini ? geminiLanguage : language }

    static func current(_ defaults: UserDefaults = .standard) -> VoiceSettings {
        let engine = defaults.string(forKey: VoicePreference.engine).flatMap(VoiceEngine.init(rawValue:)) ?? .gemini
        let grokStored = defaults.string(forKey: VoicePreference.language) ?? VoiceLanguage.standard
        let geminiStored = defaults.string(forKey: VoicePreference.geminiLanguage) ?? VoiceLanguage.geminiStandard
        return VoiceSettings(
            engine: engine,
            language: grokStored == VoiceLanguage.detect ? nil : dictationLanguageCode(engine: .grok, code: grokStored),
            geminiLanguage: geminiStored == VoiceLanguage.detect ? nil : dictationLanguageCode(engine: .gemini, code: geminiStored),
            sendAfterDictating: defaults.bool(forKey: VoicePreference.sendAfterDictating),
            projectWords: defaults.object(forKey: VoicePreference.projectWords) as? Bool ?? true,
            dictionary: words(defaults.string(forKey: VoicePreference.dictionary) ?? ""))
    }

    static func words(_ stored: String) -> [String] {
        stored.split(separator: "\n").map { String($0).trimmed }.filter { !$0.isEmpty }
    }
}

/// Each engine's API key, kept only in this phone's keychain and sent only to that service.
struct VoiceKeyStore {
    let keychain: Keychain

    init(keychain: Keychain = Keychain(service: PhoneStorage.service, accessGroup: nil)) {
        self.keychain = keychain
    }

    private static func account(for engine: VoiceEngine) -> String {
        switch engine {
        case .grok: "xai-api-key"
        case .gemini: "gemini-api-key"
        }
    }

    /// `nil` when none is saved; a keychain that cannot be read counts as none, and is logged.
    func key(for engine: VoiceEngine) -> String? {
        do throws(Keychain.Failure) {
            guard let data = try keychain.data(for: Self.account(for: engine)) else { return nil }
            return String(data: data, encoding: .utf8).map(\.trimmed).flatMap { $0.isEmpty ? nil : $0 }
        } catch {
            Logger.core.error("the \(engine.service, privacy: .public) key was not read: \(error.status)")
            return nil
        }
    }

    func save(_ key: String, for engine: VoiceEngine) throws(Keychain.Failure) {
        try keychain.set(Data(key.trimmed.utf8), for: Self.account(for: engine))
    }

    func remove(for engine: VoiceEngine) throws(Keychain.Failure) {
        try keychain.remove(Self.account(for: engine))
    }

    /// `AIza…7Q2f`, or `xai-…7Q2f`: enough to tell keys apart, never the key.
    static func masked(_ key: String) -> String {
        if key.hasPrefix("xai-"), key.count > 8 {
            return "xai-…\(key.suffix(4))"
        }
        return key.count > 8 ? "\(key.prefix(4))…\(key.suffix(4))" : "…\(key.suffix(4))"
    }
}
