package com.muzammil.broski.feature.workspace.terminal

import androidx.annotation.DrawableRes
import androidx.annotation.StringRes
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.muzammil.broski.R
import com.muzammil.broski.design.mono
import com.muzammil.broski.terminal.Key
import com.muzammil.broski.terminal.Mods

/** The control chords shells and editors read, by what they do. */
enum class ControlChord(@param:StringRes val title: Int, val key: Key) {
    Interrupt(R.string.terminal_chord_interrupt, Key.C),
    EndOfInput(R.string.terminal_chord_end_of_input, Key.D),
    Suspend(R.string.terminal_chord_suspend, Key.Z),
    SearchHistory(R.string.terminal_chord_search_history, Key.R),
    Clear(R.string.terminal_chord_clear, Key.L),
    LineStart(R.string.terminal_chord_line_start, Key.A),
    LineEnd(R.string.terminal_chord_line_end, Key.E),
    DeleteWord(R.string.terminal_chord_delete_word, Key.W),
    DeleteLine(R.string.terminal_chord_delete_line, Key.U),
    DeleteToEnd(R.string.terminal_chord_delete_to_end, Key.K),
}

private val FunctionKeys = listOf(Key.F1, Key.F2, Key.F3, Key.F4, Key.F5, Key.F6, Key.F7, Key.F8, Key.F9, Key.F10, Key.F11, Key.F12)

/** A shortcut group folded into one key: a tap opens its keys as a menu. */
@Composable
fun GroupKey(group: KeyBarKey, layout: KeyBarLayout, feel: KeyBarFeel, enabled: Boolean, keyboard: TerminalKeyboard) {
    var open by remember { mutableStateOf(false) }
    Box {
        KeyButton(stringResource(group.title), KeyAction { open = true }, feel.haptics, enabled) { KeyFace(group, feel.symbols) }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            when (group) {
                KeyBarKey.Characters -> layout.characters.ifEmpty { KeyBarLayout.ALL_CHARACTERS }.forEach { character ->
                    DropdownMenuItem(
                        text = { Text(character, style = MaterialTheme.typography.bodyLarge.mono()) },
                        onClick = {
                            open = false
                            keyboard.commit(character)
                        },
                    )
                }
                KeyBarKey.ControlKeys -> ControlChord.entries.forEach { chord ->
                    DropdownMenuItem(
                        text = { Text(stringResource(chord.title)) },
                        trailingIcon = { Text("⌃${chord.key.name}", style = MaterialTheme.typography.bodyMedium.mono(), color = MaterialTheme.colorScheme.onSurfaceVariant) },
                        onClick = {
                            open = false
                            keyboard.chord(chord.key, Mods.CTRL)
                        },
                    )
                }
                else -> FunctionKeys.forEach { key ->
                    DropdownMenuItem(
                        text = { Text(key.name, style = MaterialTheme.typography.bodyLarge.mono()) },
                        onClick = {
                            open = false
                            keyboard.key(key)
                        },
                    )
                }
            }
        }
    }
}

/** What the terminal's commands key does. */
class TerminalCommands(
    val clear: () -> Unit,
    val scrollToBottom: () -> Unit,
    val copyAll: () -> Unit,
    val resize: (Float) -> Unit,
    val reset: () -> Unit,
    val interrupt: () -> Unit,
    val settings: () -> Unit,
    val close: () -> Unit,
)

/**
 * The terminal's own commands, behind the bar's first key: what it shows and how big, copying it,
 * stopping its program, its settings, and closing it.
 */
@Composable
fun CommandsKey(commands: TerminalCommands, fontSize: Float, feel: KeyBarFeel, enabled: Boolean) {
    var open by remember { mutableStateOf(false) }
    fun run(action: () -> Unit) {
        open = false
        action()
    }
    Box {
        KeyButton(stringResource(R.string.terminal_commands), KeyAction { open = true }, feel.haptics, enabled = true) {
            Icon(painterResource(R.drawable.ic_key_command), contentDescription = null, modifier = Modifier.size(22.dp))
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            CommandItem(R.string.terminal_clear_screen, R.drawable.ic_clear_all, enabled) { run(commands.clear) }
            CommandItem(R.string.terminal_scroll_to_bottom, R.drawable.ic_key_end, enabled) { run(commands.scrollToBottom) }
            CommandItem(R.string.terminal_copy_all, R.drawable.ic_content_copy, enabled = true) { run(commands.copyAll) }
            HorizontalDivider()
            CommandItem(R.string.terminal_text_smaller, R.drawable.ic_text_decrease, fontSize > TerminalFontSizes.start) {
                commands.resize((fontSize - 1).coerceIn(TerminalFontSizes))
            }
            CommandItem(R.string.terminal_text_standard, R.drawable.ic_format_size, fontSize != DEFAULT_FONT_SIZE) {
                commands.resize(DEFAULT_FONT_SIZE)
            }
            CommandItem(R.string.terminal_text_bigger, R.drawable.ic_text_increase, fontSize < TerminalFontSizes.endInclusive) {
                commands.resize((fontSize + 1).coerceIn(TerminalFontSizes))
            }
            HorizontalDivider()
            CommandItem(R.string.terminal_stop_program, R.drawable.ic_stop, enabled) { run(commands.interrupt) }
            CommandItem(R.string.terminal_reset, R.drawable.ic_restart_alt, enabled) { run(commands.reset) }
            CommandItem(R.string.terminal_settings, R.drawable.ic_settings, enabled = true) { run(commands.settings) }
            HorizontalDivider()
            CommandItem(R.string.terminal_close, R.drawable.ic_close, enabled = true, tint = MaterialTheme.colorScheme.error) { run(commands.close) }
        }
    }
}

@Composable
private fun CommandItem(@StringRes title: Int, @DrawableRes icon: Int, enabled: Boolean, tint: Color = Color.Unspecified, onClick: () -> Unit) {
    DropdownMenuItem(
        text = { Text(stringResource(title), color = tint) },
        leadingIcon = { Icon(painterResource(icon), contentDescription = null, tint = if (tint == Color.Unspecified) MaterialTheme.colorScheme.onSurface else tint) },
        enabled = enabled,
        onClick = onClick,
    )
}
