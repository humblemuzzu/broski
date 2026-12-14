import BroskiCore
import SwiftUI
import ThinkingOrbsKit

/// Dictation: the speech model and its key, the spoken language, sending after dictating, the
/// session's names, and the person's own words.
struct VoiceSettingsScreen: View {
    /// Shown in a sheet from the composer, with a Done button.
    var closes = false
    @State private var key = VoiceKeyModel()
    @AppStorage(VoicePreference.engine) private var engineRaw = VoiceEngine.gemini.rawValue
    @AppStorage(VoicePreference.language) private var grokLanguage = VoiceLanguage.standard
    @AppStorage(VoicePreference.geminiLanguage) private var geminiLanguage = VoiceLanguage.geminiStandard
    @AppStorage(VoicePreference.sendAfterDictating) private var sendAfter = false
    @AppStorage(VoicePreference.projectWords) private var projectWords = true
    @AppStorage(VoicePreference.dictionary) private var dictionary = ""
    @Environment(\.dismiss) private var dismiss

    private var engine: VoiceEngine { VoiceEngine(rawValue: engineRaw) ?? .gemini }
    private var languages: [DictationLanguage] { dictationLanguages(engine: engine.core) }
    private var language: String { engine == .gemini ? geminiLanguage : grokLanguage }

    private var languageSelection: Binding<String> {
        Binding(
            get: { engine == .gemini ? geminiLanguage : grokLanguage },
            set: { selected in
                if engine == .gemini { geminiLanguage = selected } else { grokLanguage = selected }
            })
    }

    var body: some View {
        Form {
            Section {
                Picker("Model", selection: $engineRaw) {
                    ForEach(VoiceEngine.allCases, id: \.rawValue) { engine in
                        Text(engine.title).tag(engine.rawValue)
                    }
                }
            }
            VoiceKeySection(key: key, engine: engine)
            Section {
                Picker("Language", selection: languageSelection) {
                    Text("Detect Automatically").tag(VoiceLanguage.detect)
                    ForEach(languages, id: \.code) { language in
                        Text(language.name).tag(language.code)
                    }
                }
                Toggle("Send After Dictating", isOn: $sendAfter)
                Toggle("Use Project Words", isOn: $projectWords)
            } header: {
                Text("Dictation")
            } footer: {
                Text(dictationFooter)
            }
            DictionarySection(stored: $dictionary)
        }
        .headerProminence(.increased)
        .navigationTitle("Voice")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if closes {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .task(id: engineRaw) {
            normalizeLanguages()
            key.load(engine: engine)
        }
    }

    private func normalizeLanguages() {
        for requested in VoiceEngine.allCases {
            let stored = requested == .gemini ? geminiLanguage : grokLanguage
            guard stored != VoiceLanguage.detect else { continue }
            let resolved = dictationLanguageCode(engine: requested.core, code: stored)
            if resolved != stored {
                if requested == .gemini {
                    geminiLanguage = resolved ?? VoiceLanguage.detect
                } else {
                    grokLanguage = resolved ?? VoiceLanguage.detect
                }
            }
        }
    }

    private var dictationFooter: String {
        let formats = languages.first { $0.code == language }?.formats ?? false
        let formatted = formats
            ? "Numbers, paths and code are written the way you'd type them."
            : "Pick English, or another language that formats them, to get paths and code written the way you'd type them."
        return "\(formatted) Project words send up to 100 names from the session, like files, identifiers and commands, so they come out spelled right."
    }
}

/// The chosen engine's key: paste, check with the service, save to this phone's keychain; or remove.
private struct VoiceKeySection: View {
    let key: VoiceKeyModel
    let engine: VoiceEngine
    @State private var entry = ""
    @FocusState private var editing: Bool

    var body: some View {
        Section {
            if let saved = key.saved {
                LabeledContent(engine.keyName, value: VoiceKeyStore.masked(saved))
                Button("Remove Key", role: .destructive) { key.remove(engine: engine) }
            } else {
                SecureField(placeholder, text: $entry)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .focused($editing)
                    .submitLabel(.done)
                    .onSubmit(save)
                Button(action: save) {
                    if key.isChecking {
                        HStack { Orb(.connecting); Text("Checking with \(engine.service)…") }
                    } else {
                        Text("Save Key")
                    }
                }
                .disabled(entry.trimmed.isEmpty || key.isChecking)
                Link(linkTitle, destination: URL(string: linkURL)!)
            }
            if let problem = key.problem {
                Banner(style: .error, message: problem.message, detail: problem.detail)
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
            } else if let note = key.note {
                Text(note).font(.footnote).foregroundStyle(.secondary)
            }
        } header: {
            Text(engine == .gemini ? "Google AI" : "xAI")
        } footer: {
            Text(footer)
        }
    }

    private var placeholder: String {
        engine == .gemini ? "Paste your Gemini API key" : "Paste your xAI API key"
    }

    private var linkTitle: String {
        engine == .gemini ? "Get a Key at aistudio.google.com" : "Get a Key at console.x.ai"
    }

    private var linkURL: String {
        engine == .gemini
            ? "https://aistudio.google.com/app/apikey"
            : "https://console.x.ai/team/default/api-keys"
    }

    private var footer: String {
        switch engine {
        case .gemini:
            "Your voice goes straight from this iPhone to Google's Gemini Transcribe 1, about $0.19 per hour of speech, billed to your Google AI account. Your Mac never hears it. Without a key, this iPhone transcribes by itself: free and private, but weaker with code."
        case .grok:
            "Your voice goes straight from this iPhone to xAI's Grok Voice Transcribe 2.0, about $0.10 per hour of speech, billed to your xAI account. Your Mac never hears it. Without a key, this iPhone transcribes by itself: free and private, but weaker with code."
        }
    }

    private func save() {
        editing = false
        Task {
            if await key.save(entry, engine: engine) { entry = "" }
        }
    }
}

/// The person's own words, always sent first: names the model should spell their way.
private struct DictionarySection: View {
    @Binding var stored: String
    @State private var entry = ""

    private var words: [String] { VoiceSettings.words(stored) }

    var body: some View {
        Section {
            ForEach(words, id: \.self) { word in
                Text(word)
            }
            .onDelete { offsets in
                var kept = words
                kept.remove(atOffsets: offsets)
                stored = kept.joined(separator: "\n")
            }
            HStack {
                TextField("Add a word or name", text: $entry)
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
                    .submitLabel(.done)
                    .onSubmit(add)
                Button("Add", action: add)
                    .disabled(!canAdd)
            }
        } header: {
            Text("Your Words")
        } footer: {
            Text("People, products and your own tools, up to 50 characters each. They go with every recording.")
        }
    }

    private var canAdd: Bool {
        let word = entry.trimmed
        return !word.isEmpty && word.count <= 50 && !words.contains { $0.caseInsensitiveCompare(word) == .orderedSame }
    }

    private func add() {
        guard canAdd else { return }
        stored = (words + [entry.trimmed]).joined(separator: "\n")
        entry = ""
    }
}

/// The saved key and checking a new one with the chosen service before it is kept.
@Observable
final class VoiceKeyModel {
    private(set) var saved: String?
    private(set) var isChecking = false
    private(set) var problem: DictationProblem?
    private(set) var note: String?
    private(set) var engine: VoiceEngine = .gemini
    @ObservationIgnored private let store = VoiceKeyStore()

    func load(engine: VoiceEngine) {
        self.engine = engine
        saved = store.key(for: engine)
        problem = nil
        note = nil
    }

    /// Checks `entry` with the chosen service and keeps it when the service takes it, or when the
    /// service cannot be reached to say.
    func save(_ entry: String, engine: VoiceEngine) async -> Bool {
        let candidate = entry.trimmed
        guard !candidate.isEmpty else { return false }
        self.engine = engine
        isChecking = true
        problem = nil
        note = nil
        defer { isChecking = false }
        do {
            try await VoiceTranscriber.shared.check(engine: engine, key: candidate)
        } catch let error as DictationError {
            problem = DictationProblem(error)
            return false
        } catch let error as URLError {
            note = "Saved without checking: \(engine.service) couldn't be reached (\(error.code.rawValue))."
        } catch {
            note = "Saved without checking: \(error.localizedDescription)"
        }
        do throws(Keychain.Failure) {
            try store.save(candidate, for: engine)
        } catch {
            problem = DictationProblem(message: "The key couldn't be saved to this iPhone's keychain.", detail: "OSStatus \(error.status)", fix: .none)
            return false
        }
        saved = candidate
        if note == nil { note = "\(engine.service) took the key. Dictation now uses \(engine.model)." }
        return true
    }

    func remove(engine: VoiceEngine) {
        do throws(Keychain.Failure) {
            try store.remove(for: engine)
            saved = nil
            note = nil
            problem = nil
        } catch {
            problem = DictationProblem(message: "The key couldn't be removed.", detail: "OSStatus \(error.status)", fix: .none)
        }
    }
}
