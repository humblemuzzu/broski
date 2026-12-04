package com.muzammil.broski.feature.workspace.terminal

import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.focus.FocusRequester
import com.muzammil.broski.terminal.Key
import com.muzammil.broski.terminal.Mods

/** Ctrl or alt on the key bar: off, on for the next key, or kept on until it is tapped again. */
enum class CtrlState { Off, Armed, Locked }

/**
 * What the soft keyboard, a hardware keyboard and the key bar type, on its way to the terminal:
 * ctrl and alt from the key bar hold for the next key, or for every key once tapped twice; the IME's
 * composing text is shown at the cursor and sent only once committed. It also holds the terminal's
 * focus and its requests for the keyboard, which a tap on the terminal and the bar's keyboard key share.
 */
@Stable
class TerminalKeyboard(private val terminal: TerminalViewModel) {
    var ctrl by mutableStateOf(CtrlState.Off)
    var alt by mutableStateOf(CtrlState.Off)
    var composing by mutableStateOf("")
    val focus = FocusRequester()

    /** Each new value reopens the keyboard on the focused terminal. */
    var showRequests by mutableIntStateOf(0)
        private set

    fun showKeyboard() {
        focus.requestFocus()
        showRequests++
    }

    /** Off arms it, armed keeps it on, locked lets it go. */
    fun tapCtrl() {
        ctrl = ctrl.next()
    }

    fun tapAlt() {
        alt = alt.next()
    }

    fun commit(text: String) {
        composing = ""
        val key = text.singleOrNull()?.let(Key::of)
        if ((ctrl != CtrlState.Off || alt != CtrlState.Off) && key != null) {
            val lower = text.lowercase()
            press(KeyInput.Press(key, Mods.NONE, lower, lower[0].code))
        } else if (text.isNotEmpty()) {
            terminal.type(text)
        }
    }

    fun press(input: KeyInput) {
        when (input) {
            is KeyInput.Press -> terminal.key(input.key, input.mods or heldMods(), input.text, input.unshifted)
            is KeyInput.Type -> terminal.type(input.text)
        }
        if (ctrl == CtrlState.Armed) ctrl = CtrlState.Off
        if (alt == CtrlState.Armed) alt = CtrlState.Off
    }

    /** A key with its modifiers fixed, as a menu of control keys sends it, past any held ctrl or alt. */
    fun chord(key: Key, mods: Int) = terminal.key(key, mods)

    private fun heldMods(): Int =
        (if (ctrl != CtrlState.Off) Mods.CTRL else Mods.NONE) or (if (alt != CtrlState.Off) Mods.ALT else Mods.NONE)

    private fun CtrlState.next() = when (this) {
        CtrlState.Off -> CtrlState.Armed
        CtrlState.Armed -> CtrlState.Locked
        CtrlState.Locked -> CtrlState.Off
    }

    fun key(key: Key) = press(KeyInput.Press(key, Mods.NONE, null, 0))

    fun backspace(count: Int) = repeat(count) { key(Key.Backspace) }
}
