import BroskiCore
import Foundation

/// Sends a recording to the chosen speech engine exactly as the core built the request, and reads
/// the answer with the core. Its own session: no cookies, no cache, nothing kept on disk.
struct VoiceTranscriber {
    let session: URLSession

    static let shared = VoiceTranscriber(session: URLSession(configuration: configuration))

    private static var configuration: URLSessionConfiguration {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 30
        configuration.timeoutIntervalForResource = 180
        configuration.waitsForConnectivity = false
        return configuration
    }

    /// - Throws: `URLError` when no answer came, `DictationError` when the service said no.
    func transcribe(
        engine: VoiceEngine, audio: Data, key: String, language: String?, terms: [String]
    ) async throws -> Transcription {
        let request = dictationRequest(
            engine: engine.core, apiKey: key, audio: audio, fileName: "dictation.m4a",
            mimeType: engine == .gemini ? "audio/m4a" : "audio/mp4", language: language, terms: terms)
        return try await send(request, engine: engine)
    }

    /// Whether `key` can transcribe, by sending a quarter second of silence.
    func check(engine: VoiceEngine, key: String) async throws {
        _ = try await send(dictationKeyCheck(engine: engine.core, apiKey: key), engine: engine)
    }

    func send(_ request: HttpRequest, engine: VoiceEngine) async throws -> Transcription {
        guard let url = URL(string: request.url) else { throw URLError(.badURL) }
        var urlRequest = URLRequest(url: url)
        urlRequest.httpMethod = "POST"
        for header in request.headers {
            urlRequest.setValue(header.value, forHTTPHeaderField: header.name)
        }
        let (body, response) = try await session.upload(for: urlRequest, from: request.body)
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        return try dictationResult(engine: engine.core, status: UInt16(clamping: http.statusCode), body: body)
    }
}
