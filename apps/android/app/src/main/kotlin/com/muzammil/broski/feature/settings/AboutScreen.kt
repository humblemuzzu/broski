package com.muzammil.broski.feature.settings

import android.content.ClipData
import android.os.Build
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.muzammil.broski.BuildConfig
import com.muzammil.broski.R
import com.muzammil.broski.core.PhoneSession
import com.muzammil.broski.design.IosText
import com.muzammil.broski.design.label
import kotlinx.coroutines.launch
import uniffi.broski_core.coreVersion

private const val SOURCE_URL = "https://github.com/humblemuzzu/broski"

/**
 * Settings › About: the version, where the source lives, its licence, protocol versions, how the link is
 * kept private, and the version and debug details to paste into a report.
 */
@Composable
fun AboutScreen(phone: PhoneSession, onBack: () -> Unit) {
    val uri = LocalUriHandler.current
    val machines by phone.machines.collectAsStateWithLifecycle()
    val core = remember { coreVersion() }
    val coreDescription = stringResource(R.string.settings_core_version, core.library, core.protocol.major, core.protocol.minor)
    val versionInfo = "Broski ${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE}) · $coreDescription · Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT}) · ${Build.MANUFACTURER} ${Build.MODEL}"
    val macLines = machines.map { machine ->
        val bridge = machine.bridgeVersion?.let { "bridge $it" } ?: "no bridge"
        "- ${machine.name}: $bridge · ${machine.health.label(machine.name)}"
    }
    val debugInfo = (listOf(versionInfo, "Macs:") + macLines.ifEmpty { listOf("- none paired") }).joinToString("\n")
    SettingsPage(stringResource(R.string.settings_about), onBack) {
        item(key = "app") { AppMark() }
        item(key = "source") {
            FormValueRow(0, 2, stringResource(R.string.settings_source), "", onClick = { uri.openUri(SOURCE_URL) }) {
                Icon(painterResource(R.drawable.ic_arrow_outward), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(18.dp))
            }
            FormValueRow(1, 2, stringResource(R.string.settings_license), stringResource(R.string.settings_license_mit))
        }
        item(key = "privacy") {
            Row(
                Modifier.padding(start = 36.dp, end = 36.dp, top = 12.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    painterResource(R.drawable.ic_lock),
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(top = 2.dp).size(14.dp),
                )
                Text(stringResource(R.string.settings_privacy), style = IosText.footnote, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        item(key = "versions") {
            val count = 1 + machines.size
            FormHeader(stringResource(R.string.settings_versions))
            FormValueRow(0, count, stringResource(R.string.settings_version_core), coreDescription)
            machines.forEachIndexed { index, machine ->
                FormValueRow(
                    index + 1,
                    count,
                    machine.name,
                    machine.bridgeVersion?.let { stringResource(R.string.machines_bridge_version, it) } ?: stringResource(R.string.settings_bridge_unknown),
                )
            }
        }
        item(key = "report") { ReportSection(versionInfo, debugInfo) }
    }
}

@Composable
private fun ReportSection(versionInfo: String, debugInfo: String) {
    val clipboard = LocalClipboard.current
    val haptics = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()
    val copy = { text: String ->
        haptics.performHapticFeedback(HapticFeedbackType.Confirm)
        scope.launch { clipboard.setClipEntry(ClipEntry(ClipData.newPlainText("Broski", text))) }
        Unit
    }
    FormHeader(stringResource(R.string.settings_report))
    FormButtonRow(0, 2, stringResource(R.string.settings_copy_version), { copy(versionInfo) }, leading = { ReportIcon(R.drawable.ic_info) })
    FormButtonRow(1, 2, stringResource(R.string.settings_copy_debug), { copy(debugInfo) }, leading = { ReportIcon(R.drawable.ic_content_copy) })
    FormFooter(stringResource(R.string.settings_report_footer))
}

@Composable
private fun ReportIcon(icon: Int) {
    Icon(painterResource(icon), contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(22.dp))
}

@Composable
private fun AppMark() {
    Column(
        Modifier.fillMaxWidth().padding(top = 12.dp, bottom = 28.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Image(
            painterResource(R.drawable.broski_icon),
            contentDescription = null,
            modifier = Modifier.size(72.dp).clip(RoundedCornerShape(16.2.dp)),
        )
        Text(
            stringResource(R.string.settings_version_app),
            fontSize = 22.sp,
            lineHeight = 28.sp,
            fontWeight = FontWeight.SemiBold,
            modifier = Modifier.padding(top = 12.dp),
        )
        Text(
            stringResource(R.string.settings_version_label, BuildConfig.VERSION_NAME, BuildConfig.VERSION_CODE),
            style = IosText.subheadline,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.padding(top = 2.dp),
        )
    }
}
