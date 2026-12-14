package com.muzammil.broski.feature.settings

import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.muzammil.broski.BuildConfig
import com.muzammil.broski.R
import com.muzammil.broski.app.AboutRoute
import com.muzammil.broski.app.AppearanceRoute
import com.muzammil.broski.app.ExperimentalRoute
import com.muzammil.broski.app.MachinesRoute
import com.muzammil.broski.app.NotificationSettingsRoute
import com.muzammil.broski.app.PairRoute
import com.muzammil.broski.app.Route
import com.muzammil.broski.app.TerminalSettingsRoute
import com.muzammil.broski.app.VoiceRoute
import com.muzammil.broski.core.AppCore
import com.muzammil.broski.core.PhoneSession
import com.muzammil.broski.core.settings.Appearance
import com.muzammil.broski.core.settings.VoiceEngine
import com.muzammil.broski.feature.notifications.NotificationStatus
import com.muzammil.broski.feature.notifications.rememberNotificationStatus
import com.muzammil.broski.feature.workspace.terminal.rememberTerminalPreferences

/** Settings: the paired Macs on top, then what the phone does, then about, with the version under all. */
@Composable
fun SettingsScreen(core: AppCore, phone: PhoneSession, open: (Route) -> Unit) {
    val machines by phone.machines.collectAsStateWithLifecycle()
    val settings by core.settings.collectAsStateWithLifecycle()
    val xaiKey by core.dictation.xaiKey.collectAsStateWithLifecycle()
    val geminiKey by core.dictation.geminiKey.collectAsStateWithLifecycle()
    val voiceEngine = settings?.voice?.engine ?: VoiceEngine.Gemini
    val voiceKey = if (voiceEngine == VoiceEngine.Grok) xaiKey else geminiKey
    val notificationsOn = rememberNotificationStatus().first == NotificationStatus.On
    val appearance = settings?.appearance ?: Appearance.System
    val terminalTheme = rememberTerminalPreferences().value.settings.theme

    SettingsPage(stringResource(R.string.settings_title), onBack = null) {
        val macRows = machines.size + 1
        itemsIndexed(machines, key = { _, machine -> "mac:${machine.id}" }) { index, machine ->
            LinkCard(machine, phone, index, macRows) { open(MachinesRoute) }
        }
        item(key = "pair") {
            SettingsLink(
                index = machines.size,
                count = macRows,
                title = stringResource(if (machines.isEmpty()) R.string.settings_pair else R.string.settings_pair_another),
                icon = R.drawable.ic_add,
                onClick = { open(PairRoute) },
            )
        }
        item(key = "phone") {
            Spacer(Modifier.height(20.dp))
            SettingsLink(
                0, 3, stringResource(R.string.settings_notifications), R.drawable.ic_notifications,
                onClick = { open(NotificationSettingsRoute) },
                value = stringResource(if (notificationsOn) R.string.settings_on else R.string.settings_off),
            )
            SettingsLink(
                1, 3, stringResource(R.string.settings_appearance), R.drawable.ic_palette,
                onClick = { open(AppearanceRoute) },
                value = stringResource(appearance.label),
            )
            SettingsLink(
                2, 3, stringResource(R.string.voice_title), R.drawable.ic_graphic_eq,
                onClick = { open(VoiceRoute) },
                value = stringResource(
                    when {
                        voiceKey == null -> R.string.settings_voice_device
                        voiceEngine == VoiceEngine.Grok -> R.string.settings_voice_grok
                        else -> R.string.settings_voice_gemini
                    },
                ),
            )
        }
        item(key = "mac") {
            Spacer(Modifier.height(20.dp))
            SettingsLink(
                0, 2, stringResource(R.string.terminal_title), R.drawable.ic_terminal,
                onClick = { open(TerminalSettingsRoute) },
                value = terminalTheme.title,
            )
            SettingsLink(
                1, 2, stringResource(R.string.settings_remote_screen), R.drawable.ic_computer,
                onClick = { open(ExperimentalRoute) },
                value = stringResource(if (settings?.remoteScreen == true) R.string.settings_on else R.string.settings_off),
            )
        }
        item(key = "about") {
            Spacer(Modifier.height(20.dp))
            SettingsLink(0, 1, stringResource(R.string.settings_about), R.drawable.ic_info, onClick = { open(AboutRoute) }, value = BuildConfig.VERSION_NAME)
        }
    }
}

private val Appearance.label: Int
    get() = when (this) {
        Appearance.System -> R.string.settings_appearance_system
        Appearance.Light -> R.string.settings_appearance_light
        Appearance.Dark -> R.string.settings_appearance_dark
    }
