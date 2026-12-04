package com.muzammil.broski.feature.settings.terminal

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
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.muzammil.broski.R
import com.muzammil.broski.app.KeyBarLayoutRoute
import com.muzammil.broski.app.Route
import com.muzammil.broski.design.IosText
import com.muzammil.broski.feature.settings.FormFooter
import com.muzammil.broski.feature.settings.FormHeader
import com.muzammil.broski.feature.settings.FormLinkRow
import com.muzammil.broski.feature.settings.FormRow
import com.muzammil.broski.feature.settings.FormStepperRow
import com.muzammil.broski.feature.settings.FormToggle
import com.muzammil.broski.feature.settings.SettingsPage
import com.muzammil.broski.feature.workspace.terminal.KeyBarFeel
import com.muzammil.broski.feature.workspace.terminal.rememberTerminalPreferences

/** Settings › Terminal › Key Bar: which keys the bar carries, how they look and feel, and how fast the arrow pad repeats. */
@Composable
fun KeyBarSettingsScreen(open: (Route) -> Unit, onBack: () -> Unit) {
    val preferences by rememberTerminalPreferences()
    val store = preferences.store
    val feel = preferences.feel
    SettingsPage(stringResource(R.string.terminal_settings_key_bar), onBack) {
        item(key = "bar") {
            FormHeader("")
            FormLinkRow(
                0, 3, stringResource(R.string.key_bar_layout), { open(KeyBarLayoutRoute) },
                detail = pluralStringResource(R.plurals.key_bar_layout_detail, preferences.layout.items.size, preferences.layout.items.size),
            )
            FormToggle(1, 3, stringResource(R.string.key_bar_symbols), feel.symbols, store::setSymbols)
            FormToggle(2, 3, stringResource(R.string.key_bar_haptics), feel.haptics, store::setHaptics)
            FormFooter(stringResource(R.string.key_bar_symbols_footer))
        }
        item(key = "pad") {
            FormHeader(stringResource(R.string.key_bar_arrow_pad))
            Seconds(0, R.string.key_bar_repeat_delay, feel.repeatDelay, KeyBarFeel.DELAY_RANGE, 0.05, store::setRepeatDelay)
            Seconds(1, R.string.key_bar_vertical, feel.verticalInterval, KeyBarFeel.INTERVAL_RANGE, 0.01, store::setVerticalInterval)
            Seconds(2, R.string.key_bar_horizontal, feel.horizontalInterval, KeyBarFeel.INTERVAL_RANGE, 0.01, store::setHorizontalInterval)
            FormFooter(stringResource(R.string.key_bar_arrow_pad_footer))
        }
        item(key = "notes") {
            FormHeader("")
            Note(0, R.drawable.ic_key_control, R.string.key_bar_note_modifiers)
            Note(1, R.drawable.ic_key_command, R.string.key_bar_note_commands)
            Note(2, R.drawable.ic_edit_square, R.string.key_bar_note_compose)
            Note(3, R.drawable.ic_keyboard, R.string.key_bar_note_keyboard)
        }
    }
}

/** A time in seconds with its own stepper, two decimals, for the arrow pad. */
@Composable
private fun Seconds(index: Int, @StringRes title: Int, seconds: Double, range: ClosedFloatingPointRange<Double>, step: Double, set: (Double) -> Unit) {
    fun snapped(value: Double) = (Math.round(value / step) * step).coerceIn(range)
    FormStepperRow(
        index, 3, stringResource(title), stringResource(R.string.key_bar_seconds, seconds),
        canDecrease = seconds > range.start + step / 2,
        canIncrease = seconds < range.endInclusive - step / 2,
        onDecrease = { set(snapped(seconds - step)) },
        onIncrease = { set(snapped(seconds + step)) },
        decreaseLabel = stringResource(R.string.terminal_text_smaller),
        increaseLabel = stringResource(R.string.terminal_text_bigger),
    )
}

@Composable
private fun Note(index: Int, @DrawableRes icon: Int, @StringRes text: Int) {
    FormRow(index, 4) {
        Row(Modifier.fillMaxWidth().padding(vertical = 4.dp), horizontalArrangement = Arrangement.spacedBy(14.dp), verticalAlignment = Alignment.Top) {
            Icon(painterResource(icon), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(20.dp))
            Text(stringResource(text), style = IosText.subheadline, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}
