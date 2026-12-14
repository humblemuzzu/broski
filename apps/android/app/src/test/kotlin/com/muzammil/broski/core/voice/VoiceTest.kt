package com.muzammil.broski.core.voice

import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import com.muzammil.broski.core.settings.SettingsStore
import com.muzammil.broski.core.settings.VoiceEngine
import com.muzammil.broski.core.settings.VoiceSettings
import com.muzammil.broski.core.vault.AesGcmCipher
import com.muzammil.broski.core.vault.Vault
import com.muzammil.broski.feature.settings.masked
import com.sun.net.httpserver.HttpServer
import java.io.File
import java.net.InetSocketAddress
import java.net.UnknownHostException
import java.net.SocketTimeoutException
import javax.crypto.KeyGenerator
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import uniffi.broski_core.DictationEngine
import uniffi.broski_core.DictationException
import uniffi.broski_core.dictationKeyCheck
import uniffi.broski_core.dictationRequest

/**
 * Dictation's Android side over the real core: each engine's request goes out exactly as the core
 * built it, its answers become what the person sees, and the keys and settings survive a new store.
 */
class VoiceTest {
    @get:Rule
    val folder = TemporaryFolder()

    private val scopes = mutableListOf<CoroutineScope>()
    private var server: HttpServer? = null

    @After
    fun stop() {
        server?.stop(0)
        scopes.forEach { it.cancel() }
    }

    /** A local server answering every request with [status] and [body], keeping what it received. */
    private fun serve(status: Int, body: String, received: MutableList<Pair<Map<String, String>, ByteArray>>): String {
        val http = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        http.createContext("/") { exchange ->
            val headers = exchange.requestHeaders.mapValues { it.value.joinToString(",") }.mapKeys { it.key.lowercase() }
            received += headers to exchange.requestBody.readBytes()
            val bytes = body.encodeToByteArray()
            exchange.sendResponseHeaders(status, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        http.start()
        server = http
        return "http://127.0.0.1:${http.address.port}/v1beta/interactions"
    }

    @Test
    fun aGeminiRequestGoesOutAsTheCoreBuiltItAndItsTranscriptComesBack() = runBlocking {
        val received = mutableListOf<Pair<Map<String, String>, ByteArray>>()
        val url = serve(200, """{"id":"v1_test","status":"completed","object":"interaction","steps":[{"content":[{"text":"Rename isLoading in SessionView.kt","type":"text"}],"type":"model_output"}]}""", received)
        val request = dictationRequest(
            DictationEngine.GEMINI, "gemini-test", "recorded speech".encodeToByteArray(),
            "dictation.m4a", "audio/m4a", "en", listOf("isLoading"),
        )

        val transcription = VoiceTranscriber.send(VoiceEngine.Gemini, request.copy(url = url))

        assertEquals("Rename isLoading in SessionView.kt", transcription.text)
        val (headers, body) = received.single()
        assertArrayEquals(request.body, body)
        assertEquals("gemini-test", headers["x-goog-api-key"])
        assertEquals("application/json", headers["content-type"])
        val json = body.decodeToString()
        assertTrue(json.contains("\"model\":\"gemini-transcribe-1\""))
        assertTrue(json.contains("\"language_codes\":[\"en-US\"]"))
        assertTrue(json.contains("\"custom_vocabulary\":[\"isLoading\"]"))
        assertTrue(json.contains("\"mode\":{\"type\":\"verbatim\"}"))
    }

    @Test
    fun aGrokRequestGoesOutAsTheCoreBuiltItAndItsTranscriptComesBack() = runBlocking {
        val received = mutableListOf<Pair<Map<String, String>, ByteArray>>()
        val url = serve(200, """{"text":"Rename isLoading in SessionView.kt","language":"en","duration":2.5,"words":[]}""", received)
        val request = dictationRequest(
            DictationEngine.GROK, "xai-test", "recorded speech".encodeToByteArray(),
            "dictation.m4a", "audio/mp4", "en", listOf("isLoading"),
        )

        val transcription = VoiceTranscriber.send(VoiceEngine.Grok, request.copy(url = url))

        assertEquals("Rename isLoading in SessionView.kt", transcription.text)
        val (headers, body) = received.single()
        assertArrayEquals(request.body, body)
        assertEquals("Bearer xai-test", headers["authorization"])
        assertTrue(headers["content-type"].orEmpty().startsWith("multipart/form-data; boundary="))
        assertTrue(body.decodeToString().contains("name=\"keyterm\"\r\n\r\nisLoading"))
    }

    @Test
    fun aRefusedKeyAsksForVoiceSettings() = runBlocking {
        val url = serve(400, """[{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT","details":[{"reason":"API_KEY_INVALID"}]}}]""", mutableListOf())
        try {
            VoiceTranscriber.send(VoiceEngine.Gemini, dictationKeyCheck(DictationEngine.GEMINI, "gemini-wrong").copy(url = url))
            fail("a refused key is an error")
        } catch (error: DictationException.InvalidKey) {
            val problem = DictationProblem.of(error)
            assertEquals(DictationProblem.Fix.VoiceSettings, problem.fix)
            assertEquals("API key not valid. Please pass a valid API key.", problem.detail)
        }
    }

    @Test
    fun failuresSayWhetherTheRecordingCanGoAgain() {
        assertEquals(DictationProblem.Fix.Retry, DictationProblem.of(DictationException.RateLimited("")).fix)
        assertEquals(DictationProblem.Fix.Retry, DictationProblem.of(DictationException.Unavailable(503u, "down")).fix)
        assertEquals(DictationProblem.Fix.None, DictationProblem.of(DictationException.TooLarge()).fix)
        assertEquals(DictationProblem.Fix.None, DictationProblem.of(DictationException.Rejected("Failed to decode audio")).fix)
        assertEquals(DictationProblem.Fix.Retry, DictationProblem.of(UnknownHostException("generativelanguage.googleapis.com")).fix)
        assertEquals(DictationProblem.Fix.Retry, DictationProblem.of(SocketTimeoutException()).fix)
    }

    @Test
    fun dictatedTextJoinsTheDraftWithOneSpace() {
        assertEquals("run bun test", DictationState.joined("", "run bun test"))
        assertEquals("Then run bun test", DictationState.joined("Then", "run bun test"))
        assertEquals("Then\nrun bun test", DictationState.joined("Then\n", "run bun test"))
    }

    @Test
    fun eachKeyIsSealedAndTheSettingsSurviveANewStore() = runBlocking {
        val key = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        val vaultFile = File(folder.root, "vault.preferences_pb")
        val settingsFile = File(folder.root, "settings.preferences_pb")
        fun scope() = CoroutineScope(SupervisorJob() + Dispatchers.IO).also(scopes::add)

        val vault = Vault(PreferenceDataStoreFactory.create(scope = scope(), produceFile = { vaultFile }), AesGcmCipher { key })
        assertNull(vault.xaiKey())
        assertNull(vault.geminiKey())
        vault.saveXaiKey("  xai-secret\n")
        vault.saveGeminiKey("  gemini-secret\n")
        assertTrue(!vaultFile.readBytes().decodeToString().contains("xai-secret"))
        assertTrue(!vaultFile.readBytes().decodeToString().contains("gemini-secret"))
        assertEquals("xai-secret", vault.xaiKey())
        assertEquals("gemini-secret", vault.geminiKey())
        vault.deleteXaiKey()
        vault.deleteGeminiKey()
        assertNull(vault.xaiKey())
        assertNull(vault.geminiKey())

        val store = SettingsStore(PreferenceDataStoreFactory.create(scope = scope(), produceFile = { settingsFile }))
        assertEquals(VoiceSettings(), store.settings.first().voice)
        assertEquals(VoiceEngine.Gemini, store.settings.first().voice.engine)
        assertEquals("en-US", store.settings.first().voice.geminiLanguage)
        store.setVoiceEngine(VoiceEngine.Grok)
        assertEquals(VoiceEngine.Grok, store.settings.first().voice.engine)
        store.setVoiceLanguage(VoiceEngine.Gemini, "en")
        assertEquals("en-US", store.settings.first().voice.geminiLanguage)
        store.setVoiceLanguage(VoiceEngine.Grok, "hi")
        assertEquals("hi", store.settings.first().voice.language)
        store.setVoiceLanguage(VoiceEngine.Gemini, null)
        assertNull(store.settings.first().voice.geminiLanguage)
        store.setSendAfterDictating(true)
        store.setProjectWords(false)
        store.setDictionary(listOf("Broski", "Ghostty"))
        assertEquals(
            VoiceSettings(
                engine = VoiceEngine.Grok, language = "hi", geminiLanguage = null,
                sendAfterDictating = true, projectWords = false, dictionary = listOf("Broski", "Ghostty"),
            ),
            store.settings.first().voice,
        )
    }

    @Test
    fun keysShowOnlyTheirPrefixAndLastCharacters() {
        assertEquals("AIza…1234", masked("AIzaSyAbcdefghijklmnop1234"))
        assertEquals("xai-…1234", masked("xai-abcdefghijklmnop1234"))
        assertEquals("…hort", masked("short"))
    }
}
