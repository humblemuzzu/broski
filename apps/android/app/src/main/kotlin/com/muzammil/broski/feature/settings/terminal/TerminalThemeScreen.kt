package com.muzammil.broski.feature.settings.terminal

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.muzammil.broski.R
import com.muzammil.broski.design.Haptic
import com.muzammil.broski.design.IosText
import com.muzammil.broski.design.mono
import com.muzammil.broski.design.perform
import com.muzammil.broski.feature.settings.FormFooter
import com.muzammil.broski.feature.settings.FormHeader
import com.muzammil.broski.feature.settings.FormRow
import com.muzammil.broski.feature.settings.SettingsPage
import com.muzammil.broski.feature.workspace.terminal.TerminalThemeChoice
import com.muzammil.broski.feature.workspace.terminal.TerminalThemeColors
import com.muzammil.broski.feature.workspace.terminal.rememberTerminalPreferences

/** Settings › Terminal › Theme: every theme as its light and its dark palette side by side. */
@Composable
fun TerminalThemeScreen(onBack: () -> Unit) {
    val preferences by rememberTerminalPreferences()
    val haptics = LocalHapticFeedback.current
    val themes = TerminalThemeChoice.entries
    SettingsPage(stringResource(R.string.terminal_settings_theme), onBack) {
        item(key = "top") { FormHeader("") }
        itemsIndexed(themes, key = { _, theme -> theme.name }) { index, theme ->
            val chosen = theme == preferences.settings.theme
            FormRow(index, themes.size, onClick = {
                haptics.perform(Haptic.PickerStep)
                preferences.store.setTheme(theme)
            }) {
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.semantics { selected = chosen }) {
                    ThemeCard(theme.light)
                    ThemeCard(theme.dark)
                }
                Text(theme.title, style = IosText.body, modifier = Modifier.weight(1f))
                Icon(
                    painterResource(R.drawable.ic_check),
                    contentDescription = null,
                    modifier = Modifier.size(20.dp).alpha(if (chosen) 1f else 0f),
                )
            }
        }
        item(key = "footer") { FormFooter(stringResource(R.string.terminal_theme_footer)) }
    }
}

/** A palette in miniature: "Aa" and a cursor in its text colour on its page, its hues beneath. */
@Composable
private fun ThemeCard(colors: TerminalThemeColors) {
    val shape = RoundedCornerShape(10.dp)
    Column(
        Modifier
            .width(68.dp)
            .background(Color(colors.background), shape)
            .border(0.5.dp, MaterialTheme.colorScheme.onSurface.copy(alpha = 0.12f), shape)
            .padding(horizontal = 8.dp, vertical = 6.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text("Aa", style = TextStyle(fontSize = 15.sp, fontWeight = FontWeight.Medium).mono(), color = Color(colors.foreground))
            Spacer(Modifier.width(2.dp))
            Box(Modifier.size(7.dp, 14.dp).background(Color(colors.cursor), RoundedCornerShape(1.dp)))
        }
        Row(horizontalArrangement = Arrangement.spacedBy(3.dp)) {
            (1..6).forEach { index -> Box(Modifier.size(6.dp).background(Color(colors.palette[index]), CircleShape)) }
        }
    }
}
