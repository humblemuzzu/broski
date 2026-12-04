package com.muzammil.broski.feature.workspace.terminal

import androidx.annotation.StringRes
import com.muzammil.broski.R
import com.muzammil.broski.terminal.CursorStyle

/** A typeface the terminal draws in: the one the app carries, or one of the system's own. */
enum class TerminalTypeface(@param:StringRes val title: Int) {
    JetBrainsMono(R.string.terminal_typeface_jetbrains),
    SystemMono(R.string.terminal_typeface_system),
    Typewriter(R.string.terminal_typeface_typewriter),
}

enum class TerminalCursor(@param:StringRes val title: Int, val style: CursorStyle) {
    Block(R.string.terminal_cursor_block, CursorStyle.Block),
    Bar(R.string.terminal_cursor_bar, CursorStyle.Bar),
    Underline(R.string.terminal_cursor_underline, CursorStyle.Underline),
}

/** One palette of a theme, ARGB: the page, the text, the cursor, a selection and the sixteen colours programs name. */
class TerminalThemeColors(
    val background: Int,
    val foreground: Int,
    val cursor: Int,
    val cursorText: Int,
    val selection: Int,
    val onSelection: Int,
    val palette: IntArray,
)

/** What a terminal is drawn with. */
data class TerminalSettings(
    val typeface: TerminalTypeface = TerminalTypeface.JetBrainsMono,
    val fontSize: Float = DEFAULT_FONT_SIZE,
    val theme: TerminalThemeChoice = TerminalThemeChoice.Broski,
    val cursor: TerminalCursor = TerminalCursor.Block,
    val cursorBlinks: Boolean = true,
    val improvesContrast: Boolean = true,
)

/** How the key bar behaves: its labels, its haptics and the arrow pad's timing, in seconds. */
data class KeyBarFeel(
    val symbols: Boolean = true,
    val haptics: Boolean = true,
    val repeatDelay: Double = STANDARD_DELAY,
    val verticalInterval: Double = STANDARD_VERTICAL,
    val horizontalInterval: Double = STANDARD_HORIZONTAL,
) {
    companion object {
        const val STANDARD_DELAY = 0.45
        const val STANDARD_VERTICAL = 0.22
        const val STANDARD_HORIZONTAL = 0.08
        val DELAY_RANGE = 0.2..1.0
        val INTERVAL_RANGE = 0.03..0.5
    }
}

/** The terminal's font size range, in sp, that pinching and Settings move through. */
val TerminalFontSizes = 8f..28f

const val DEFAULT_FONT_SIZE = 13f
