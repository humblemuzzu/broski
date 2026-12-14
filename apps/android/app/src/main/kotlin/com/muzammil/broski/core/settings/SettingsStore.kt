package com.muzammil.broski.core.settings

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.intPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.core.emptyPreferences
import com.muzammil.broski.core.InboxFilter
import java.io.IOException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.map
import uniffi.broski_core.DictationEngine
import uniffi.broski_core.dictationLanguageCode

enum class Appearance { System, Light, Dark }

enum class KeepScreenAwake { DictationOnly, WhileWorking, Always }

/**
 * The kinds of notification the person can turn off. They are kept on this phone and handed to each
 * Mac, which then never sends what is off, so they hold with the app closed.
 */
enum class NotificationKind { NeedsYou, Done, Failures }

/** Which speech model turns a recording into text. */
enum class VoiceEngine(val stored: String) {
    Grok("grok"),
    Gemini("gemini");

    companion object {
        fun of(stored: String?): VoiceEngine? = entries.firstOrNull { it.stored == stored }
    }
}

data class AppSettings(
    val appearance: Appearance = Appearance.System,
    val dynamicColor: Boolean = false,
    val keepScreenAwake: KeepScreenAwake = KeepScreenAwake.DictationOnly,
    val notifications: Set<NotificationKind> = NotificationKind.entries.toSet(),
    /** Whether agents at work may show as a Live Update. */
    val liveUpdates: Boolean = true,
    val voice: VoiceSettings = VoiceSettings(),
    val reading: ReadingSettings = ReadingSettings(),
    /** A turn's reasoning, calls and notes folded under "Worked for 2m", so a reply opens on its answer. */
    val collapsesWork: Boolean = true,
    val models: ModelPreferences = ModelPreferences(),
    /** The inbox's agent, Mac and folder filter; never its state. */
    val inbox: InboxFilter = InboxFilter(),
    /** Experimental Remote Mac Screen opt-in; off by default on both phone and Mac. */
    val remoteScreen: Boolean = false,
)

enum class ReadingDensity { Compact, Balanced, Airy }

enum class ReadingFont { Sans, Serif, Mono }

enum class InlineCodeStyle { Plain, Tinted }

/** The chat's page in dark: pure black for OLED contrast, or a charcoal a step above it. */
enum class DarkCanvas { PureBlack, Charcoal }

data class ReadingSettings(
    val sizeSteps: Int = 0,
    val density: ReadingDensity = ReadingDensity.Balanced,
    val font: ReadingFont = ReadingFont.Sans,
    val inlineCode: InlineCodeStyle = InlineCodeStyle.Plain,
    val darkCanvas: DarkCanvas = DarkCanvas.PureBlack,
    val wrapsCode: Boolean = false,
    val underlinesLinks: Boolean = false,
) {
    val compact: Boolean get() = density == ReadingDensity.Compact

    companion object {
        val SIZE_STEPS = -2..4
    }
}

/**
 * What a dictation goes out with: the speech model, each model's spoken language (`null` lets it
 * detect the language), whether the composer sends once the text is in, whether the session's names
 * go with the recording, and the person's own words. The API keys themselves are in the vault.
 */
data class VoiceSettings(
    val engine: VoiceEngine = VoiceEngine.Gemini,
    /** xAI's language code; `null` lets xAI detect it. */
    val language: String? = DEFAULT_LANGUAGE,
    /** Gemini's BCP-47 locale; `null` lets Gemini detect it. */
    val geminiLanguage: String? = GEMINI_DEFAULT_LANGUAGE,
    val sendAfterDictating: Boolean = false,
    val projectWords: Boolean = true,
    val dictionary: List<String> = emptyList(),
) {
    companion object {
        const val DEFAULT_LANGUAGE = "en"
        const val GEMINI_DEFAULT_LANGUAGE = "en-US"
    }
}

/** The person's local preferences, unencrypted: nothing in them is secret. */
class SettingsStore(private val store: DataStore<Preferences>) {

    /** Unreadable settings are the defaults: nothing in them is worth refusing to start over. */
    val settings: Flow<AppSettings> = store.data.catch { error ->
        if (error !is IOException) throw error
        emit(emptyPreferences())
    }.map { preferences ->
        AppSettings(
            appearance = preferences[APPEARANCE]
                ?.let { stored -> Appearance.entries.firstOrNull { it.name == stored } }
                ?: Appearance.System,
            dynamicColor = preferences[DYNAMIC_COLOR] ?: false,
            keepScreenAwake = preferences[KEEP_SCREEN_AWAKE]
                ?.let { stored -> KeepScreenAwake.entries.firstOrNull { it.name == stored } }
                ?: KeepScreenAwake.DictationOnly,
            notifications = NotificationKind.entries.filterTo(mutableSetOf()) { preferences[notifyKey(it)] ?: true },
            liveUpdates = preferences[LIVE_UPDATES] ?: true,
            voice = VoiceSettings(
                engine = VoiceEngine.of(preferences[VOICE_ENGINE]) ?: VoiceEngine.Gemini,
                language = language(preferences, VOICE_LANGUAGE, VoiceSettings.DEFAULT_LANGUAGE, DictationEngine.GROK),
                geminiLanguage = language(preferences, VOICE_GEMINI_LANGUAGE, VoiceSettings.GEMINI_DEFAULT_LANGUAGE, DictationEngine.GEMINI),
                sendAfterDictating = preferences[VOICE_SEND_AFTER] ?: false,
                projectWords = preferences[VOICE_PROJECT_WORDS] ?: true,
                dictionary = words(preferences[VOICE_DICTIONARY].orEmpty()),
            ),
            reading = reading(preferences),
            collapsesWork = preferences[COLLAPSES_WORK] ?: true,
            models = ModelPreferences.decoded(preferences[MODELS]),
            inbox = InboxFilter(
                backend = preferences[INBOX_AGENT],
                machineId = preferences[INBOX_MACHINE],
                folder = preferences[INBOX_FOLDER],
            ),
            remoteScreen = preferences[REMOTE_SCREEN] ?: false,
        )
    }

    suspend fun setInboxFilter(filter: InboxFilter) {
        store.edit { stored ->
            listOf(INBOX_AGENT to filter.backend, INBOX_MACHINE to filter.machineId, INBOX_FOLDER to filter.folder)
                .forEach { (key, value) -> if (value == null) stored.remove(key) else stored[key] = value }
        }
    }

    suspend fun updateModels(change: (ModelPreferences) -> ModelPreferences) {
        store.edit { it[MODELS] = change(ModelPreferences.decoded(it[MODELS])).encoded() }
    }

    suspend fun setAppearance(appearance: Appearance) {
        store.edit { it[APPEARANCE] = appearance.name }
    }

    suspend fun setDynamicColor(enabled: Boolean) {
        store.edit { it[DYNAMIC_COLOR] = enabled }
    }

    suspend fun setKeepScreenAwake(mode: KeepScreenAwake) {
        store.edit { it[KEEP_SCREEN_AWAKE] = mode.name }
    }

    suspend fun setNotification(kind: NotificationKind, enabled: Boolean) {
        store.edit { it[notifyKey(kind)] = enabled }
    }

    suspend fun setLiveUpdates(enabled: Boolean) {
        store.edit { it[LIVE_UPDATES] = enabled }
    }

    suspend fun setVoiceEngine(engine: VoiceEngine) {
        store.edit { it[VOICE_ENGINE] = engine.stored }
    }

    /** `null` lets the chosen engine detect the language. */
    suspend fun setVoiceLanguage(engine: VoiceEngine, code: String?) {
        val key = if (engine == VoiceEngine.Gemini) VOICE_GEMINI_LANGUAGE else VOICE_LANGUAGE
        store.edit { it[key] = code ?: DETECT }
    }

    suspend fun setSendAfterDictating(enabled: Boolean) {
        store.edit { it[VOICE_SEND_AFTER] = enabled }
    }

    suspend fun setProjectWords(enabled: Boolean) {
        store.edit { it[VOICE_PROJECT_WORDS] = enabled }
    }

    suspend fun setDictionary(words: List<String>) {
        store.edit { it[VOICE_DICTIONARY] = words.joinToString("\n") }
    }

    suspend fun setCollapsesWork(enabled: Boolean) {
        store.edit { it[COLLAPSES_WORK] = enabled }
    }

    suspend fun setRemoteScreen(enabled: Boolean) {
        store.edit { it[REMOTE_SCREEN] = enabled }
    }

    suspend fun setReading(reading: ReadingSettings) {
        store.edit {
            it[READING_SIZE] = reading.sizeSteps.coerceIn(ReadingSettings.SIZE_STEPS)
            it[READING_COMPACT] = reading.compact
            it[READING_DENSITY] = reading.density.name
            it[READING_FONT] = reading.font.name
            it[READING_INLINE_CODE] = reading.inlineCode.name
            it[READING_DARK_CANVAS] = reading.darkCanvas.name
            it[READING_WRAPS_CODE] = reading.wrapsCode
            it[READING_UNDERLINES_LINKS] = reading.underlinesLinks
        }
    }

    private companion object {
        val COLLAPSES_WORK = booleanPreferencesKey("chat.collapsesWork")
        val READING_SIZE = intPreferencesKey("reading.size")
        val READING_COMPACT = booleanPreferencesKey("reading.compact")
        val READING_DENSITY = stringPreferencesKey("reading.density")
        val READING_FONT = stringPreferencesKey("reading.font")
        val READING_INLINE_CODE = stringPreferencesKey("reading.inlineCode")
        val READING_DARK_CANVAS = stringPreferencesKey("reading.darkCanvas")
        val READING_WRAPS_CODE = booleanPreferencesKey("reading.wrapsCode")
        val READING_UNDERLINES_LINKS = booleanPreferencesKey("reading.underlinesLinks")

        fun reading(preferences: Preferences): ReadingSettings {
            val density = preferences[READING_DENSITY]
                ?.let { name -> ReadingDensity.entries.firstOrNull { it.name == name } }
                ?: if (preferences[READING_COMPACT] == true) ReadingDensity.Compact else ReadingDensity.Balanced
            val font = preferences[READING_FONT]
                ?.let { name -> ReadingFont.entries.firstOrNull { it.name == name } }
                ?: ReadingFont.Sans
            val inlineCode = preferences[READING_INLINE_CODE]
                ?.let { name -> InlineCodeStyle.entries.firstOrNull { it.name == name } }
                ?: InlineCodeStyle.Plain
            return ReadingSettings(
                sizeSteps = (preferences[READING_SIZE] ?: 0).coerceIn(ReadingSettings.SIZE_STEPS),
                density = density,
                font = font,
                inlineCode = inlineCode,
                darkCanvas = preferences[READING_DARK_CANVAS]
                    ?.let { name -> DarkCanvas.entries.firstOrNull { it.name == name } }
                    ?: DarkCanvas.PureBlack,
                wrapsCode = preferences[READING_WRAPS_CODE] ?: false,
                underlinesLinks = preferences[READING_UNDERLINES_LINKS] ?: false,
            )
        }

        fun language(preferences: Preferences, key: Preferences.Key<String>, fallback: String, engine: DictationEngine): String? =
            preferences[key].let { stored ->
                when (stored) {
                    null -> fallback
                    DETECT -> null
                    else -> dictationLanguageCode(engine, stored)
                }
            }

        const val DETECT = "detect"
        val APPEARANCE = stringPreferencesKey("appearance")
        val DYNAMIC_COLOR = booleanPreferencesKey("appearance.dynamicColor")
        val KEEP_SCREEN_AWAKE = stringPreferencesKey("display.keepScreenAwake")
        val VOICE_ENGINE = stringPreferencesKey("voice.engine")
        val VOICE_LANGUAGE = stringPreferencesKey("voice.language")
        val VOICE_GEMINI_LANGUAGE = stringPreferencesKey("voice.geminiLanguage")
        val VOICE_SEND_AFTER = booleanPreferencesKey("voice.sendAfterDictating")
        val VOICE_PROJECT_WORDS = booleanPreferencesKey("voice.projectWords")
        val VOICE_DICTIONARY = stringPreferencesKey("voice.dictionary")
        val MODELS = stringPreferencesKey("models")
        val INBOX_AGENT = stringPreferencesKey("inbox.agent")
        val INBOX_MACHINE = stringPreferencesKey("inbox.machine")
        val INBOX_FOLDER = stringPreferencesKey("inbox.folder")
        val REMOTE_SCREEN = booleanPreferencesKey("experimental.remoteScreen")

        fun words(stored: String) = stored.split('\n').map { it.trim() }.filter { it.isNotEmpty() }

        val LIVE_UPDATES = booleanPreferencesKey("notify.liveUpdates")

        fun notifyKey(kind: NotificationKind) = booleanPreferencesKey("notify.${kind.name}")
    }
}
