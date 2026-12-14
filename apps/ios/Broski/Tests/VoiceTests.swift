import BroskiCore
import Foundation
import Testing

@testable import Broski

/// Dictation's iOS side: each engine's request goes out exactly as the core built it, its answers
/// become what the person sees, and text lands in the draft as typed.
struct VoiceTests {
    private static let audio = Data("\u{0}\u{0}\u{0}\u{1C}ftypM4A recorded speech".utf8)

    @Test(.timeLimit(.minutes(1)))
    func aGeminiUploadGoesOutAsTheCoreBuiltItAndItsTranscriptComesBack() async throws {
        let answer = #"{"id":"v1_test","status":"completed","object":"interaction","steps":[{"content":[{"text":"Rename isLoading in SessionView.swift","type":"text"}],"type":"model_output"}]}"#
        let server = try LocalHTTPServer(status: 200, body: Data(answer.utf8))
        let port = try await server.start()
        defer { server.stop() }
        var request = dictationRequest(
            engine: .gemini, apiKey: "gemini-test", audio: Self.audio, fileName: "dictation.m4a",
            mimeType: "audio/m4a", language: "en", terms: ["isLoading", "SessionView.swift"])
        request.url = "http://127.0.0.1:\(port)/v1beta/interactions"

        let transcription = try await VoiceTranscriber.shared.send(request, engine: .gemini)

        #expect(transcription.text == "Rename isLoading in SessionView.swift")
        let received = try #require(server.requests.first)
        #expect(received.method == "POST")
        #expect(received.path == "/v1beta/interactions")
        #expect(received.body == request.body)
        #expect(received.headers["x-goog-api-key"] == "gemini-test")
        #expect(received.headers["content-type"] == "application/json")
        let body = String(decoding: received.body, as: UTF8.self)
        #expect(body.contains("\"model\":\"gemini-transcribe-1\""))
        #expect(body.contains("\"language_codes\":[\"en-US\"]"))
        #expect(body.contains("isLoading"))
        #expect(body.contains("\"mode\":{\"type\":\"verbatim\"}"))
    }

    @Test(.timeLimit(.minutes(1)))
    func aGrokUploadGoesOutAsTheCoreBuiltItAndItsTranscriptComesBack() async throws {
        let answer = #"{"text":"Rename isLoading in SessionView.swift","language":"en","duration":2.5,"words":[]}"#
        let server = try LocalHTTPServer(status: 200, body: Data(answer.utf8))
        let port = try await server.start()
        defer { server.stop() }
        var request = dictationRequest(
            engine: .grok, apiKey: "xai-test", audio: Self.audio, fileName: "dictation.m4a",
            mimeType: "audio/mp4", language: "en", terms: ["isLoading", "SessionView.swift"])
        request.url = "http://127.0.0.1:\(port)/v1/stt"

        let transcription = try await VoiceTranscriber.shared.send(request, engine: .grok)

        #expect(transcription.text == "Rename isLoading in SessionView.swift")
        let received = try #require(server.requests.first)
        #expect(received.body == request.body)
        #expect(received.headers["authorization"] == "Bearer xai-test")
        #expect(received.headers["content-type"]?.hasPrefix("multipart/form-data; boundary=") == true)
        let form = String(decoding: received.body, as: UTF8.self)
        #expect(form.contains("grok-voice-transcribe-2.0"))
        #expect(form.contains("name=\"keyterm\"\r\n\r\nisLoading"))
    }

    @Test(.timeLimit(.minutes(1)))
    func aRefusedKeyAsksForVoiceSettings() async throws {
        let refusal = #"[{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT","details":[{"reason":"API_KEY_INVALID"}]}}]"#
        let server = try LocalHTTPServer(status: 400, body: Data(refusal.utf8))
        let port = try await server.start()
        defer { server.stop() }
        var request = dictationKeyCheck(engine: .gemini, apiKey: "gemini-wrong")
        request.url = "http://127.0.0.1:\(port)/v1beta/interactions"

        let error = await #expect(throws: DictationError.self) {
            try await VoiceTranscriber.shared.send(request, engine: .gemini)
        }

        let problem = DictationProblem(try #require(error))
        #expect(problem.fix == .voiceSettings)
        #expect(problem.detail == "API key not valid. Please pass a valid API key.")
    }

    @Test
    func failuresSayWhetherTheRecordingCanGoAgain() {
        #expect(DictationProblem(.RateLimited(detail: "")).fix == .retry)
        #expect(DictationProblem(.Unavailable(status: 503, detail: "down")).fix == .retry)
        #expect(DictationProblem(.TooLarge).fix == .none)
        #expect(DictationProblem(.Rejected(detail: "corrupt base64")).fix == .none)
        #expect(DictationProblem(transport: URLError(.notConnectedToInternet)).fix == .retry)
        #expect(DictationProblem.isOffline(URLError(.notConnectedToInternet)))
        #expect(!DictationProblem.isOffline(URLError(.timedOut)))
    }

    @Test
    func dictatedTextJoinsTheDraftWithOneSpace() {
        #expect(Dictation.joined("", "run bun test") == "run bun test")
        #expect(Dictation.joined("Then", "run bun test") == "Then run bun test")
        #expect(Dictation.joined("Then\n", "run bun test") == "Then\nrun bun test")
        #expect(Dictation.joined("Then ", "run bun test") == "Then run bun test")
    }

    @Test
    func settingsReadTheirDefaultsAndTheStoredWords() throws {
        let suite = "com.muzammil.broski.tests.voice.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        let fresh = VoiceSettings.current(defaults)
        #expect(fresh == VoiceSettings(
            engine: .gemini, language: "en", geminiLanguage: "en-US", sendAfterDictating: false,
            projectWords: true, dictionary: []))

        defaults.set(VoiceEngine.grok.rawValue, forKey: VoicePreference.engine)
        defaults.set("en", forKey: VoicePreference.geminiLanguage)
        #expect(VoiceSettings.current(defaults).engine == .grok)
        #expect(VoiceSettings.current(defaults).geminiLanguage == "en-US")

        defaults.set(VoiceLanguage.detect, forKey: VoicePreference.language)
        defaults.set(false, forKey: VoicePreference.projectWords)
        defaults.set("Broski\n  Ghostty \n\n", forKey: VoicePreference.dictionary)
        let stored = VoiceSettings.current(defaults)
        #expect(stored.language == nil)
        #expect(!stored.projectWords)
        #expect(stored.dictionary == ["Broski", "Ghostty"])
    }

    @Test
    func aKeyShowsOnlyItsPrefixAndLastCharacters() {
        #expect(VoiceKeyStore.masked("xai-abcdefghijklmnop1234") == "xai-…1234")
        #expect(VoiceKeyStore.masked("AIzaSyAbcdefghijklmnop1234") == "AIza…1234")
        #expect(VoiceKeyStore.masked("short") == "…hort")
    }
}
