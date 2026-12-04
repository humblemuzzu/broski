package com.muzammil.broski.feature.screen

import android.content.Context
import android.content.SharedPreferences
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalContext
import androidx.core.content.edit

/**
 * How a Mac's screen behaves, in its own preferences file as the terminal's are: the pointer mode it
 * opens in (the one last picked on its bar), and whether two fingers move the content their way.
 */
class ScreenPreferences(private val preferences: SharedPreferences) {
    val pointerMode: PointerMode
        get() = preferences.getString(POINTER, null)?.let { name -> PointerMode.entries.firstOrNull { it.name == name } } ?: PointerMode.Trackpad

    val naturalScrolling: Boolean get() = preferences.getBoolean(NATURAL_SCROLLING, true)

    fun setPointerMode(mode: PointerMode) = preferences.edit { putString(POINTER, mode.name) }

    fun setNaturalScrolling(natural: Boolean) = preferences.edit { putBoolean(NATURAL_SCROLLING, natural) }

    fun listen(listener: SharedPreferences.OnSharedPreferenceChangeListener) = preferences.registerOnSharedPreferenceChangeListener(listener)

    fun stopListening(listener: SharedPreferences.OnSharedPreferenceChangeListener) =
        preferences.unregisterOnSharedPreferenceChangeListener(listener)

    companion object {
        private const val FILE = "screen"
        private const val POINTER = "pointer"
        private const val NATURAL_SCROLLING = "natural_scrolling"

        fun of(context: Context) = ScreenPreferences(context.getSharedPreferences(FILE, Context.MODE_PRIVATE))
    }
}

class ScreenPreferenceState(val store: ScreenPreferences, val pointerMode: PointerMode, val naturalScrolling: Boolean)

@Composable
fun rememberScreenPreferences(): State<ScreenPreferenceState> {
    val context = LocalContext.current
    val store = remember(context) { ScreenPreferences.of(context) }
    val state = remember(store) { mutableStateOf(ScreenPreferenceState(store, store.pointerMode, store.naturalScrolling)) }
    DisposableEffect(store) {
        val listener = SharedPreferences.OnSharedPreferenceChangeListener { _, _ ->
            state.value = ScreenPreferenceState(store, store.pointerMode, store.naturalScrolling)
        }
        store.listen(listener)
        onDispose { store.stopListening(listener) }
    }
    return state
}
