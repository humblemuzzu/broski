package com.muzammil.broski.feature.workspace.terminal

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.muzammil.broski.R
import com.muzammil.broski.design.GlassSurface

/**
 * The keys a phone keyboard lacks, as three pieces of glass under the terminal: the terminal's
 * commands and compose on the left; the person's keys in the middle, scrolling under fading edges
 * when they outgrow it; the arrow pad and the keyboard on the right. The outer pieces stay put so the
 * thumbs learn them. Every key goes through the emulator's encoder.
 */
@OptIn(ExperimentalLayoutApi::class, ExperimentalFoundationApi::class)
@Composable
fun TerminalKeyBar(
    keyboard: TerminalKeyboard,
    preferences: TerminalPreferenceState,
    commands: TerminalCommands,
    enabled: Boolean,
    onCompose: () -> Unit,
    onPaste: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val feel = preferences.feel
    val layout = preferences.layout
    val imeVisible = WindowInsets.isImeVisible
    val keyboardController = LocalSoftwareKeyboardController.current
    Row(
        modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        GlassSurface(CircleShape, Modifier.height(KeyBarHeight)) {
            Row {
                CommandsKey(commands, preferences.settings.fontSize, feel, enabled)
                KeyButton(stringResource(R.string.terminal_compose), KeyAction(press = onCompose), feel.haptics, enabled = true) {
                    Icon(painterResource(R.drawable.ic_edit_square), contentDescription = null, modifier = Modifier.size(22.dp))
                }
            }
        }
        GlassSurface(CircleShape, Modifier.weight(1f).height(KeyBarHeight)) {
            FadingKeyRow(Modifier.fillMaxWidth()) {
                layout.items.forEach { item -> KeyItem(item, keyboard, layout, feel, enabled, onPaste) }
            }
        }
        GlassSurface(CircleShape, Modifier.height(KeyBarHeight)) {
            Row {
                TerminalJoystick(feel, enabled) { keyboard.key(it) }
                KeyButton(
                    stringResource(if (imeVisible) R.string.terminal_hide_keyboard else R.string.terminal_show_keyboard),
                    KeyAction { if (imeVisible) keyboardController?.hide() else keyboard.showKeyboard() },
                    feel.haptics,
                    enabled = true,
                ) {
                    Icon(
                        painterResource(if (imeVisible) R.drawable.ic_keyboard_hide else R.drawable.ic_keyboard),
                        contentDescription = null,
                        modifier = Modifier.size(22.dp),
                    )
                }
            }
        }
    }
}

@Composable
private fun KeyItem(item: KeyBarItem, keyboard: TerminalKeyboard, layout: KeyBarLayout, feel: KeyBarFeel, enabled: Boolean, onPaste: () -> Unit) {
    when (item) {
        is KeyBarItem.Character -> KeyButton(item.text, KeyAction { keyboard.commit(item.text) }, feel.haptics, enabled) { CharacterFace(item.text) }
        is KeyBarItem.Of -> when (val key = item.key) {
            KeyBarKey.Control -> ModifierKey(key, keyboard.ctrl, R.string.terminal_key_ctrl_hint, feel, enabled, keyboard::tapCtrl)
            KeyBarKey.Option -> ModifierKey(key, keyboard.alt, R.string.terminal_key_alt_hint, feel, enabled, keyboard::tapAlt)
            KeyBarKey.Characters, KeyBarKey.ControlKeys, KeyBarKey.FunctionKeys -> GroupKey(key, layout, feel, enabled, keyboard)
            KeyBarKey.Paste -> KeyButton(stringResource(key.title), KeyAction(press = onPaste), feel.haptics, enabled) { KeyFace(key, symbols = true) }
            else -> {
                val sent = key.key ?: return
                val every = if (key == KeyBarKey.Up || key == KeyBarKey.Down) feel.verticalInterval else feel.horizontalInterval
                val action = KeyAction(key.repeats, (feel.repeatDelay * 1000).toLong(), (every * 1000).toLong()) { keyboard.key(sent) }
                KeyButton(stringResource(key.title), action, feel.haptics, enabled) { KeyFace(key, feel.symbols) }
            }
        }
    }
}

@Composable
private fun ModifierKey(key: KeyBarKey, state: CtrlState, hint: Int, feel: KeyBarFeel, enabled: Boolean, onTap: () -> Unit) {
    val description = stringResource(
        when (state) {
            CtrlState.Off -> R.string.terminal_key_ctrl_off
            CtrlState.Armed -> R.string.terminal_key_ctrl_armed
            CtrlState.Locked -> R.string.terminal_key_ctrl_locked
        },
    )
    val cap = when (state) {
        CtrlState.Off -> KeyCapState.Idle
        CtrlState.Armed -> KeyCapState.Armed
        CtrlState.Locked -> KeyCapState.Locked
    }
    KeyButton(stringResource(key.title), KeyAction(press = onTap), feel.haptics, enabled, cap, description, stringResource(hint)) {
        KeyFace(key, feel.symbols)
    }
}
