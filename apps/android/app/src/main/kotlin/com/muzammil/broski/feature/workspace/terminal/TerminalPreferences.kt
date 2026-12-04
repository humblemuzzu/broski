package com.muzammil.broski.feature.workspace.terminal

import android.content.Context
import android.content.SharedPreferences
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalContext
import androidx.core.content.edit
import kotlinx.serialization.SerializationException
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.Json

/**
 * The terminal's look and its key bar, in their own preferences file: the app's settings store is
 * not reachable from a screen of the workspace, and Settings › Terminal writes here too. Every
 * terminal reads them when it opens and again whenever one changes.
 */
class TerminalPreferences(private val preferences: SharedPreferences) {
    val settings: TerminalSettings
        get() = TerminalSettings(
            typeface = enumOf(TYPEFACE, TerminalTypeface.JetBrainsMono),
            fontSize = preferences.getFloat(FONT_SIZE, DEFAULT_FONT_SIZE).coerceIn(TerminalFontSizes),
            theme = enumOf(THEME, TerminalThemeChoice.Broski),
            cursor = enumOf(CURSOR, TerminalCursor.Block),
            cursorBlinks = preferences.getBoolean(CURSOR_BLINKS, true),
            improvesContrast = preferences.getBoolean(IMPROVES_CONTRAST, true),
        )

    val layout: KeyBarLayout get() = KeyBarLayout.decoded(preferences.getString(KEY_BAR, null))

    val feel: KeyBarFeel
        get() = KeyBarFeel(
            symbols = preferences.getBoolean(KEY_SYMBOLS, true),
            haptics = preferences.getBoolean(KEY_HAPTICS, true),
            repeatDelay = seconds(REPEAT_DELAY, KeyBarFeel.STANDARD_DELAY, KeyBarFeel.DELAY_RANGE),
            verticalInterval = seconds(VERTICAL_INTERVAL, KeyBarFeel.STANDARD_VERTICAL, KeyBarFeel.INTERVAL_RANGE),
            horizontalInterval = seconds(HORIZONTAL_INTERVAL, KeyBarFeel.STANDARD_HORIZONTAL, KeyBarFeel.INTERVAL_RANGE),
        )

    /** The compose sheet's last commands, newest first. */
    val recentCommands: List<String>
        get() = preferences.getString(RECENT_COMMANDS, null)?.let(::commandsOf).orEmpty()

    val composeReturns: Boolean get() = preferences.getBoolean(COMPOSE_RETURNS, true)

    fun setTypeface(typeface: TerminalTypeface) = preferences.edit { putString(TYPEFACE, typeface.name) }

    fun setFontSize(size: Float) = preferences.edit { putFloat(FONT_SIZE, size.coerceIn(TerminalFontSizes)) }

    fun setTheme(theme: TerminalThemeChoice) = preferences.edit { putString(THEME, theme.name) }

    fun setCursor(cursor: TerminalCursor) = preferences.edit { putString(CURSOR, cursor.name) }

    fun setCursorBlinks(blinks: Boolean) = preferences.edit { putBoolean(CURSOR_BLINKS, blinks) }

    fun setImprovesContrast(improves: Boolean) = preferences.edit { putBoolean(IMPROVES_CONTRAST, improves) }

    fun setLayout(layout: KeyBarLayout) = preferences.edit { putString(KEY_BAR, layout.encoded()) }

    fun setSymbols(symbols: Boolean) = preferences.edit { putBoolean(KEY_SYMBOLS, symbols) }

    fun setHaptics(haptics: Boolean) = preferences.edit { putBoolean(KEY_HAPTICS, haptics) }

    fun setRepeatDelay(seconds: Double) = preferences.edit { putFloat(REPEAT_DELAY, seconds.toFloat()) }

    fun setVerticalInterval(seconds: Double) = preferences.edit { putFloat(VERTICAL_INTERVAL, seconds.toFloat()) }

    fun setHorizontalInterval(seconds: Double) = preferences.edit { putFloat(HORIZONTAL_INTERVAL, seconds.toFloat()) }

    fun setComposeReturns(returns: Boolean) = preferences.edit { putBoolean(COMPOSE_RETURNS, returns) }

    /** Keeps [command] first among the recent ones, at most [KEPT_COMMANDS]. */
    fun remember(command: String) = setRecentCommands((listOf(command) + recentCommands.filter { it != command }).take(KEPT_COMMANDS))

    fun setRecentCommands(commands: List<String>) =
        preferences.edit { putString(RECENT_COMMANDS, Json.encodeToString(Commands, commands)) }

    fun listen(listener: SharedPreferences.OnSharedPreferenceChangeListener) =
        preferences.registerOnSharedPreferenceChangeListener(listener)

    fun stopListening(listener: SharedPreferences.OnSharedPreferenceChangeListener) =
        preferences.unregisterOnSharedPreferenceChangeListener(listener)

    private inline fun <reified T : Enum<T>> enumOf(key: String, fallback: T): T =
        preferences.getString(key, null)?.let { name -> enumValues<T>().firstOrNull { it.name == name } } ?: fallback

    private fun seconds(key: String, fallback: Double, range: ClosedFloatingPointRange<Double>): Double {
        val stored = preferences.getFloat(key, 0f).toDouble()
        return if (stored > 0) stored.coerceIn(range) else fallback
    }

    companion object {
        private const val FILE = "terminal"
        private const val FONT_SIZE = "font_size"
        private const val TYPEFACE = "typeface"
        private const val THEME = "theme"
        private const val CURSOR = "cursor"
        private const val CURSOR_BLINKS = "cursor_blinks"
        private const val IMPROVES_CONTRAST = "improves_contrast"
        private const val KEY_BAR = "key_bar"
        private const val KEY_SYMBOLS = "key_symbols"
        private const val KEY_HAPTICS = "key_haptics"
        private const val REPEAT_DELAY = "repeat_delay"
        private const val VERTICAL_INTERVAL = "vertical_interval"
        private const val HORIZONTAL_INTERVAL = "horizontal_interval"
        private const val RECENT_COMMANDS = "recent_commands"
        private const val COMPOSE_RETURNS = "compose_returns"
        private const val KEPT_COMMANDS = 8

        fun of(context: Context) = TerminalPreferences(context.getSharedPreferences(FILE, Context.MODE_PRIVATE))

        private val Commands = ListSerializer(String.serializer())

        private fun commandsOf(stored: String): List<String> = try {
            Json.decodeFromString(Commands, stored)
        } catch (_: SerializationException) {
            emptyList()
        } catch (_: IllegalArgumentException) {
            emptyList()
        }
    }
}

/** Everything the terminal's preferences say, read again whenever one changes. */
class TerminalPreferenceState(val store: TerminalPreferences, val settings: TerminalSettings, val layout: KeyBarLayout, val feel: KeyBarFeel)

@Composable
fun rememberTerminalPreferences(): State<TerminalPreferenceState> {
    val context = LocalContext.current
    val store = remember(context) { TerminalPreferences.of(context) }
    val state = remember(store) { mutableStateOf(TerminalPreferenceState(store, store.settings, store.layout, store.feel)) }
    DisposableEffect(store) {
        val listener = SharedPreferences.OnSharedPreferenceChangeListener { _, _ ->
            state.value = TerminalPreferenceState(store, store.settings, store.layout, store.feel)
        }
        store.listen(listener)
        onDispose { store.stopListening(listener) }
    }
    return state
}
