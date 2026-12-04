package com.muzammil.broski.feature.settings

import androidx.annotation.DrawableRes
import androidx.annotation.StringRes
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.muzammil.broski.R
import com.muzammil.broski.core.AppCore
import com.muzammil.broski.design.IosText
import com.muzammil.broski.feature.screen.PointerMode
import com.muzammil.broski.feature.screen.rememberScreenPreferences

/**
 * Settings › Remote Screen: the opt-in that stays off on both phone and Mac until turned on, how the
 * pointer moves, which way two fingers scroll, and the gestures the screen answers.
 */
@Composable
fun ExperimentalSettingsScreen(core: AppCore, onBack: () -> Unit) {
    val viewModel = viewModel { SettingsViewModel(core.settingsStore, core.settings) }
    val state by viewModel.state.collectAsStateWithLifecycle()
    val screen by rememberScreenPreferences()
    SettingsPage(stringResource(R.string.settings_remote_screen), onBack) {
        item(key = "remote-screen") {
            FormHeader("")
            FormToggle(0, 1, stringResource(R.string.settings_remote_screen_title), state.settings.remoteScreen, viewModel::setRemoteScreen)
            FormFooter(stringResource(R.string.settings_remote_screen_footer))
        }
        item(key = "pointer") {
            FormHeader(stringResource(R.string.screen_settings_pointer))
            FormMenuRow(
                0, 2, stringResource(R.string.screen_settings_pointer), PointerMode.entries.toList(), screen.pointerMode,
                label = { stringResource(if (it == PointerMode.Trackpad) R.string.screen_mode_trackpad else R.string.screen_mode_touch) },
                onSelect = screen.store::setPointerMode,
            )
            FormToggle(
                1, 2, stringResource(R.string.screen_settings_natural), screen.naturalScrolling, screen.store::setNaturalScrolling,
                detail = stringResource(R.string.screen_settings_natural_detail),
            )
            FormFooter(stringResource(R.string.screen_settings_pointer_footer))
        }
        item(key = "gestures") {
            FormHeader(stringResource(R.string.screen_settings_gestures))
            Gesture(0, R.drawable.ic_trackpad, R.string.screen_gesture_one)
            Gesture(1, R.drawable.ic_touch, R.string.screen_gesture_two)
            Gesture(2, R.drawable.ic_open_in_full, R.string.screen_gesture_pinch)
            Gesture(3, R.drawable.ic_keyboard, R.string.screen_gesture_keyboard)
        }
    }
}

@Composable
private fun Gesture(index: Int, @DrawableRes icon: Int, @StringRes text: Int) {
    FormRow(index, 4) {
        Row(Modifier.fillMaxWidth().padding(vertical = 4.dp), horizontalArrangement = Arrangement.spacedBy(14.dp), verticalAlignment = Alignment.Top) {
            Icon(painterResource(icon), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(20.dp))
            Text(stringResource(text), style = IosText.subheadline, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}
