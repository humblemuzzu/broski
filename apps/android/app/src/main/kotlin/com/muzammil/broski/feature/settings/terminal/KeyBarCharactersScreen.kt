package com.muzammil.broski.feature.settings.terminal

import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.muzammil.broski.R
import com.muzammil.broski.design.Haptic
import com.muzammil.broski.design.IosText
import com.muzammil.broski.design.mono
import com.muzammil.broski.design.perform
import com.muzammil.broski.feature.settings.FormHeader
import com.muzammil.broski.feature.settings.FormRow
import com.muzammil.broski.feature.settings.FormToggle
import com.muzammil.broski.feature.settings.SettingsPage
import com.muzammil.broski.feature.workspace.terminal.KeyBarKey
import com.muzammil.broski.feature.workspace.terminal.KeyBarLayout
import com.muzammil.broski.feature.workspace.terminal.rememberTerminalPreferences

/** The characters group: shown or not, as its own keys or one menu, and which characters it has. */
@Composable
fun KeyBarCharactersScreen(onBack: () -> Unit) {
    val preferences by rememberTerminalPreferences()
    val store = preferences.store
    val layout = preferences.layout
    val haptics = LocalHapticFeedback.current
    val all = KeyBarLayout.ALL_CHARACTERS
    SettingsPage(stringResource(R.string.terminal_key_characters), onBack) {
        item(key = "group") {
            FormHeader("")
            FormToggle(0, 2, stringResource(R.string.key_bar_characters_show), layout.shows(KeyBarKey.Characters), { store.setLayout(layout.with(KeyBarKey.Characters, it)) })
            FormToggle(
                1, 2, stringResource(R.string.key_bar_characters_expand), layout.expandsCharacters,
                { store.setLayout(layout.copy(expandsCharacters = it)) },
                detail = stringResource(R.string.key_bar_characters_expand_detail),
            )
        }
        item(key = "characters") {
            FormHeader(stringResource(R.string.terminal_key_characters))
            all.forEachIndexed { index, character ->
                val shown = character in layout.characters
                FormRow(index, all.size, onClick = {
                    haptics.perform(Haptic.PickerStep)
                    store.setLayout(layout.with(character, !shown))
                }) {
                    Text(character, style = IosText.body.mono(), modifier = Modifier.weight(1f).semantics { selected = shown })
                    Icon(painterResource(R.drawable.ic_check), contentDescription = null, modifier = Modifier.size(20.dp).alpha(if (shown) 1f else 0f))
                }
            }
        }
    }
}
