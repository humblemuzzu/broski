package com.muzammil.broski.feature.settings.terminal

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.height
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.muzammil.broski.R
import com.muzammil.broski.app.KeyBarSettingsRoute
import com.muzammil.broski.app.Route
import com.muzammil.broski.app.TerminalThemeRoute
import com.muzammil.broski.feature.settings.FormFooter
import com.muzammil.broski.feature.settings.FormHeader
import com.muzammil.broski.feature.settings.FormLinkRow
import com.muzammil.broski.feature.settings.FormMenuRow
import com.muzammil.broski.feature.settings.FormStepperRow
import com.muzammil.broski.feature.settings.FormToggle
import com.muzammil.broski.feature.settings.SettingsPage
import com.muzammil.broski.feature.workspace.terminal.TerminalCursor
import com.muzammil.broski.feature.workspace.terminal.TerminalFontSizes
import com.muzammil.broski.feature.workspace.terminal.TerminalTypeface
import com.muzammil.broski.feature.workspace.terminal.rememberTerminalPreferences

/**
 * Settings › Terminal: the type, the colours and the cursor every terminal is drawn with, shown live
 * by the terminal's own renderer, and the key bar under it. Open terminals change in place.
 */
@Composable
fun TerminalSettingsScreen(open: (Route) -> Unit, onBack: () -> Unit) {
    val preferences by rememberTerminalPreferences()
    val store = preferences.store
    val settings = preferences.settings
    SettingsPage(stringResource(R.string.terminal_title), onBack) {
        item(key = "typography") {
            FormHeader(stringResource(R.string.terminal_settings_typography))
            FormMenuRow(0, 2, stringResource(R.string.terminal_settings_font), TerminalTypeface.entries.toList(), settings.typeface, { stringResource(it.title) }, store::setTypeface)
            FormStepperRow(
                1, 2, stringResource(R.string.terminal_settings_font_size),
                stringResource(R.string.terminal_settings_font_size_value, settings.fontSize.toInt()),
                canDecrease = settings.fontSize > TerminalFontSizes.start,
                canIncrease = settings.fontSize < TerminalFontSizes.endInclusive,
                onDecrease = { store.setFontSize(settings.fontSize - 1) },
                onIncrease = { store.setFontSize(settings.fontSize + 1) },
                decreaseLabel = stringResource(R.string.terminal_text_smaller),
                increaseLabel = stringResource(R.string.terminal_text_bigger),
            )
            Box(Modifier.height(12.dp))
        }
        item(key = "preview") {
            TerminalPreview(settings)
            FormFooter(stringResource(R.string.terminal_settings_pinch))
        }
        item(key = "colors") {
            FormHeader(stringResource(R.string.terminal_settings_colors))
            FormLinkRow(0, 2, stringResource(R.string.terminal_settings_theme), { open(TerminalThemeRoute) }, value = settings.theme.title)
            FormToggle(
                1, 2, stringResource(R.string.terminal_settings_contrast), settings.improvesContrast, store::setImprovesContrast,
                detail = stringResource(R.string.terminal_settings_contrast_detail),
            )
        }
        item(key = "cursor") {
            FormHeader(stringResource(R.string.terminal_settings_cursor))
            FormMenuRow(0, 2, stringResource(R.string.terminal_settings_cursor_style), TerminalCursor.entries.toList(), settings.cursor, { stringResource(it.title) }, store::setCursor)
            FormToggle(1, 2, stringResource(R.string.terminal_settings_blink), settings.cursorBlinks, store::setCursorBlinks)
            FormFooter(stringResource(R.string.terminal_settings_cursor_footer))
        }
        item(key = "keyboard") {
            FormHeader(stringResource(R.string.terminal_settings_keyboard))
            FormLinkRow(
                0, 1, stringResource(R.string.terminal_settings_key_bar), { open(KeyBarSettingsRoute) },
                detail = stringResource(R.string.terminal_settings_key_bar_detail),
            )
        }
    }
}
