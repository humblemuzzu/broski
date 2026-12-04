package com.muzammil.broski.feature.screen

import android.text.InputType
import android.view.KeyEvent
import android.view.View
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusEventModifierNode
import androidx.compose.ui.focus.FocusState
import androidx.compose.ui.node.ModifierNodeElement
import androidx.compose.ui.platform.InspectorInfo
import androidx.compose.ui.platform.PlatformTextInputMethodRequest
import androidx.compose.ui.platform.PlatformTextInputModifierNode
import androidx.compose.ui.platform.establishTextInputSession
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

/** Where the live keyboard's typing goes: text as typed, Backspace, Return. */
class ScreenTyping(val type: (String) -> Unit, val backspace: () -> Unit, val enter: () -> Unit)

/**
 * The soft keyboard typing straight into the Mac while this node has focus: each committed
 * character goes over as it is typed, with no suggestions or composing to rewrite what was sent.
 * `showRequests` reopens the keyboard each time it changes; put it after a focus target.
 */
fun Modifier.screenInput(typing: ScreenTyping, showRequests: Int): Modifier = this then ScreenInputElement(typing, showRequests)

private data class ScreenInputElement(val typing: ScreenTyping, val showRequests: Int) : ModifierNodeElement<ScreenInputNode>() {
    override fun create() = ScreenInputNode(typing, showRequests)

    override fun update(node: ScreenInputNode) = node.update(typing, showRequests)

    override fun InspectorInfo.inspectableProperties() {
        name = "screenInput"
    }
}

private class ScreenInputNode(var typing: ScreenTyping, private var showRequests: Int) :
    Modifier.Node(), PlatformTextInputModifierNode, FocusEventModifierNode {
    private var session: Job? = null
    private var focused = false

    fun update(typing: ScreenTyping, showRequests: Int) {
        this.typing = typing
        if (showRequests != this.showRequests && focused) restart()
        this.showRequests = showRequests
    }

    override fun onFocusEvent(focusState: FocusState) {
        if (focusState.isFocused == focused) return
        focused = focusState.isFocused
        if (focused) restart() else stop()
    }

    override fun onDetach() = stop()

    private fun restart() {
        session?.cancel()
        session = coroutineScope.launch {
            establishTextInputSession {
                startInputMethod(PlatformTextInputMethodRequest { info -> connection(view, info) })
            }
        }
    }

    private fun stop() {
        session?.cancel()
        session = null
    }

    private fun connection(view: View, info: EditorInfo): BaseInputConnection {
        info.inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
        info.imeOptions = EditorInfo.IME_ACTION_NONE or EditorInfo.IME_FLAG_NO_EXTRACT_UI or EditorInfo.IME_FLAG_NO_FULLSCREEN
        return ScreenInputConnection(view) { typing }
    }
}

private class ScreenInputConnection(view: View, private val typing: () -> ScreenTyping) : BaseInputConnection(view, false) {
    override fun commitText(text: CharSequence?, newCursorPosition: Int): Boolean {
        val typed = text?.toString().orEmpty()
        typed.split('\n').forEachIndexed { index, part ->
            if (index > 0) typing().enter()
            if (part.isNotEmpty()) typing().type(part)
        }
        return true
    }

    override fun setComposingText(text: CharSequence?, newCursorPosition: Int): Boolean = commitText(text, newCursorPosition)

    override fun deleteSurroundingText(beforeLength: Int, afterLength: Int): Boolean {
        repeat(beforeLength.coerceAtLeast(1)) { typing().backspace() }
        return true
    }

    override fun sendKeyEvent(event: KeyEvent): Boolean {
        if (event.action != KeyEvent.ACTION_DOWN) return true
        when (event.keyCode) {
            KeyEvent.KEYCODE_DEL -> typing().backspace()
            KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> typing().enter()
            else -> event.unicodeChar.takeIf { it > 0 }?.let { typing().type(String(Character.toChars(it))) }
        }
        return true
    }

    override fun performEditorAction(actionCode: Int): Boolean {
        typing().enter()
        return true
    }

    override fun getTextBeforeCursor(length: Int, flags: Int): CharSequence = ""

    override fun getTextAfterCursor(length: Int, flags: Int): CharSequence = ""
}
