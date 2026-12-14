package com.muzammil.broski.core.voice

import com.muzammil.broski.core.settings.VoiceEngine
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import uniffi.broski_core.DictationEngine
import uniffi.broski_core.HttpRequest
import uniffi.broski_core.Transcription
import uniffi.broski_core.dictationKeyCheck
import uniffi.broski_core.dictationRequest
import uniffi.broski_core.dictationResult

/**
 * Sends a recording to the chosen speech engine exactly as the core built the request, and reads
 * the answer with the core: an [IOException] when no answer came, a `DictationException` when the
 * service said no.
 */
object VoiceTranscriber {
    suspend fun transcribe(engine: VoiceEngine, audio: ByteArray, key: String, language: String?, terms: List<String>): Transcription =
        send(
            engine,
            dictationRequest(
                core(engine), key, audio, "dictation.m4a",
                if (engine == VoiceEngine.Gemini) "audio/m4a" else "audio/mp4", language, terms,
            ),
        )

    /** Whether [key] can transcribe with [engine], by sending a quarter second of silence. */
    suspend fun check(engine: VoiceEngine, key: String) {
        send(engine, dictationKeyCheck(core(engine), key))
    }

    suspend fun send(engine: VoiceEngine, request: HttpRequest): Transcription = withContext(Dispatchers.IO) {
        val connection = URL(request.url).openConnection() as HttpURLConnection
        try {
            connection.requestMethod = "POST"
            connection.connectTimeout = CONNECT_TIMEOUT_MS
            connection.readTimeout = READ_TIMEOUT_MS
            connection.doOutput = true
            connection.useCaches = false
            connection.setFixedLengthStreamingMode(request.body.size)
            request.headers.forEach { connection.setRequestProperty(it.name, it.value) }
            connection.outputStream.use { it.write(request.body) }
            val status = connection.responseCode
            val body = (if (status < 400) connection.inputStream else connection.errorStream)?.use { it.readBytes() } ?: ByteArray(0)
            dictationResult(core(engine), status.toUShort(), body)
        } finally {
            connection.disconnect()
        }
    }

    private fun core(engine: VoiceEngine): DictationEngine = when (engine) {
        VoiceEngine.Grok -> DictationEngine.GROK
        VoiceEngine.Gemini -> DictationEngine.GEMINI
    }

    private const val CONNECT_TIMEOUT_MS = 15_000
    private const val READ_TIMEOUT_MS = 60_000
}
