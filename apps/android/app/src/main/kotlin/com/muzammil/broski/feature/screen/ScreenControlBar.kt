package com.muzammil.broski.feature.screen

import androidx.annotation.DrawableRes
import androidx.annotation.StringRes
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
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
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.muzammil.broski.R
import com.muzammil.broski.design.GlassSurface
import com.muzammil.broski.feature.workspace.terminal.FadingKeyRow
import com.muzammil.broski.feature.workspace.terminal.KeyAction
import com.muzammil.broski.feature.workspace.terminal.KeyBarFeel
import com.muzammil.broski.feature.workspace.terminal.KeyBarHeight
import com.muzammil.broski.feature.workspace.terminal.KeyButton
import com.muzammil.broski.feature.workspace.terminal.KeyCapState
import uniffi.broski_core.ScreenShortcut

/** A key of the screen's bar: its name, its icon, its X11 keysym and whether it repeats. */
private class ScreenKey(@param:StringRes val title: Int, @param:DrawableRes val icon: Int, val keysym: UInt, val repeats: Boolean = false)

private val Keys = listOf(
    ScreenKey(R.string.terminal_key_escape, R.drawable.ic_key_escape, 0xff1bU),
    ScreenKey(R.string.terminal_key_tab, R.drawable.ic_keyboard_tab, 0xff09U),
    ScreenKey(R.string.terminal_key_backspace, R.drawable.ic_key_backspace, 0xff08U, repeats = true),
    ScreenKey(R.string.terminal_key_return, R.drawable.ic_key_return, 0xff0dU),
    ScreenKey(R.string.terminal_key_left, R.drawable.ic_keyboard_arrow_left, 0xff51U, repeats = true),
    ScreenKey(R.string.terminal_key_up, R.drawable.ic_keyboard_arrow_up, 0xff52U, repeats = true),
    ScreenKey(R.string.terminal_key_down, R.drawable.ic_keyboard_arrow_down, 0xff54U, repeats = true),
    ScreenKey(R.string.terminal_key_right, R.drawable.ic_keyboard_arrow_right, 0xff53U, repeats = true),
)

private val ModifierIcons = mapOf(
    ModifierKey.Command to R.drawable.ic_key_command,
    ModifierKey.Option to R.drawable.ic_key_option,
    ModifierKey.Control to R.drawable.ic_key_control,
    ModifierKey.Shift to R.drawable.ic_key_shift,
)

private val ModifierNames = mapOf(
    ModifierKey.Command to R.string.screen_key_command,
    ModifierKey.Option to R.string.terminal_key_option,
    ModifierKey.Control to R.string.terminal_key_ctrl,
    ModifierKey.Shift to R.string.screen_key_shift,
)

/** What the bar's outer keys do. */
class ScreenBarActions(
    val typeText: () -> Unit,
    val typePassword: () -> Unit,
    val paste: () -> Unit,
    val toggleKeyboard: () -> Unit,
)

/**
 * The Mac's keys and controls as three pieces of glass under its screen, laid out as the terminal's
 * key bar is: the Mac's commands and Type Text on the left; held modifiers, keys, arrows, scrolling,
 * right click and paste in the middle, scrolling under fading edges; the pointer's mode and the live
 * keyboard on the right. A modifier is held down on the Mac until the next key lets it go.
 */
@Composable
fun ScreenControlBar(
    state: ScreenUiState,
    viewModel: ScreenViewModel,
    feel: KeyBarFeel,
    keyboardShown: Boolean,
    actions: ScreenBarActions,
    modifier: Modifier = Modifier,
) {
    val delay = (feel.repeatDelay * 1000).toLong()
    val every = (feel.horizontalInterval * 1000).toLong()
    Row(
        modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        GlassSurface(CircleShape, Modifier.height(KeyBarHeight)) {
            Row {
                MacCommandsKey(state, viewModel, feel, actions.typePassword)
                IconKey(R.string.screen_action_type, R.drawable.ic_text_fields, feel, KeyAction(press = actions.typeText))
            }
        }
        GlassSurface(CircleShape, Modifier.weight(1f).height(KeyBarHeight)) {
            FadingKeyRow(Modifier.fillMaxWidth()) {
                ModifierKey.entries.forEach { modifier ->
                    val held = modifier in state.activeModifiers
                    KeyButton(
                        stringResource(ModifierNames.getValue(modifier)),
                        KeyAction { viewModel.toggleModifier(modifier) },
                        feel.haptics,
                        enabled = true,
                        state = if (held) KeyCapState.Armed else KeyCapState.Idle,
                    ) { Icon(painterResource(ModifierIcons.getValue(modifier)), contentDescription = null, modifier = Modifier.size(22.dp)) }
                }
                Keys.forEach { key ->
                    IconKey(key.title, key.icon, feel, KeyAction(key.repeats, delay, every) { viewModel.tapKey(key.keysym) })
                }
                IconKey(R.string.screen_scroll_up, R.drawable.ic_key_page_up, feel, KeyAction(true, delay, every) { viewModel.scroll(0, 3) })
                IconKey(R.string.screen_scroll_down, R.drawable.ic_key_page_down, feel, KeyAction(true, delay, every) { viewModel.scroll(0, -3) })
                IconKey(R.string.screen_action_right_click, R.drawable.ic_right_click, feel, KeyAction { viewModel.click(4U) })
                IconKey(R.string.screen_action_paste, R.drawable.ic_content_paste, feel, KeyAction(press = actions.paste))
            }
        }
        GlassSurface(CircleShape, Modifier.height(KeyBarHeight)) {
            Row {
                val trackpad = state.pointerMode == PointerMode.Trackpad
                IconKey(
                    if (trackpad) R.string.screen_mode_trackpad else R.string.screen_mode_touch,
                    if (trackpad) R.drawable.ic_trackpad else R.drawable.ic_touch,
                    feel,
                    KeyAction { viewModel.setPointerMode(if (trackpad) PointerMode.DirectTouch else PointerMode.Trackpad) },
                )
                IconKey(
                    if (keyboardShown) R.string.terminal_hide_keyboard else R.string.screen_type_live,
                    if (keyboardShown) R.drawable.ic_keyboard_hide else R.drawable.ic_keyboard,
                    feel,
                    KeyAction(press = actions.toggleKeyboard),
                )
            }
        }
    }
}

@Composable
private fun IconKey(@StringRes title: Int, @DrawableRes icon: Int, feel: KeyBarFeel, action: KeyAction) {
    KeyButton(stringResource(title), action, feel.haptics, enabled = true) {
        Icon(painterResource(icon), contentDescription = null, modifier = Modifier.size(22.dp))
    }
}

/** The Mac's own commands, behind the bar's first key: its shortcuts, sending a password, and the screen itself. */
@Composable
private fun MacCommandsKey(state: ScreenUiState, viewModel: ScreenViewModel, feel: KeyBarFeel, typePassword: () -> Unit) {
    var open by remember { mutableStateOf(false) }
    fun run(action: () -> Unit) {
        open = false
        action()
    }
    Box {
        IconKey(R.string.screen_commands, R.drawable.ic_computer, feel, KeyAction { open = true })
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            Command(R.string.screen_spotlight, R.drawable.ic_search) { run { viewModel.sendShortcut(ScreenShortcut.Spotlight) } }
            Command(R.string.screen_mission_control, R.drawable.ic_mission_control) { run { viewModel.sendShortcut(ScreenShortcut.MissionControl) } }
            Command(R.string.screen_space_left, R.drawable.ic_key_page_left) { run { viewModel.sendShortcut(ScreenShortcut.SpaceLeft) } }
            Command(R.string.screen_space_right, R.drawable.ic_key_page_right) { run { viewModel.sendShortcut(ScreenShortcut.SpaceRight) } }
            HorizontalDivider()
            Command(R.string.screen_copy_to_phone, R.drawable.ic_content_copy) { run { viewModel.sendShortcut(ScreenShortcut.Copy) } }
            Command(R.string.screen_select_all, R.drawable.ic_select_all) { run { viewModel.sendShortcut(ScreenShortcut.SelectAll) } }
            Command(R.string.screen_undo, R.drawable.ic_undo) { run { viewModel.sendShortcut(ScreenShortcut.Undo) } }
            HorizontalDivider()
            Command(R.string.screen_action_password, R.drawable.ic_lock) { run(typePassword) }
            Command(R.string.screen_refresh, R.drawable.ic_restart_alt) { run(viewModel::refresh) }
            if (state.hasSavedCredentials) {
                Command(R.string.screen_forget_login, R.drawable.ic_key_off, MaterialTheme.colorScheme.error) { run(viewModel::forgetSavedCredentials) }
            }
            HorizontalDivider()
            Command(R.string.screen_force_quit, R.drawable.ic_close) { run { viewModel.sendShortcut(ScreenShortcut.ForceQuit) } }
        }
    }
}

@Composable
private fun Command(@StringRes title: Int, @DrawableRes icon: Int, tint: Color = Color.Unspecified, onClick: () -> Unit) {
    DropdownMenuItem(
        text = { Text(stringResource(title), color = tint) },
        leadingIcon = { Icon(painterResource(icon), contentDescription = null, tint = if (tint == Color.Unspecified) MaterialTheme.colorScheme.onSurface else tint) },
        onClick = onClick,
    )
}
