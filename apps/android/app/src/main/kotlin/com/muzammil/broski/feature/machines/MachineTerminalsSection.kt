package com.muzammil.broski.feature.machines

import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.muzammil.broski.R
import com.muzammil.broski.core.MachineState
import com.muzammil.broski.feature.settings.FormButtonRow
import com.muzammil.broski.feature.settings.FormFooter
import com.muzammil.broski.feature.settings.FormHeader
import com.muzammil.broski.feature.settings.FormToggle
import com.muzammil.broski.feature.settings.FormValueRow
import uniffi.broski_core.MuxSnapshot
import uniffi.broski_mux_proto.MuxProvider
import uniffi.broski_mux_proto.MuxProviderState

/**
 * A Mac's terminal apps (herdr-core, Rex, tmux, Broski's own), each with how it is and a switch
 * that has the Mac leave it alone, and a scan for apps started since; or, on a Mac whose Broski is
 * too old to serve its terminals, the word to update it.
 */
fun LazyListScope.terminalsSection(
    machine: MachineState,
    snapshot: MuxSnapshot?,
    onEnabled: (provider: String, enabled: Boolean) -> Unit,
    onRescan: () -> Unit,
) {
    val providers = snapshot?.takeIf { it.live && machine.servesTerminals }?.providers
    if (providers == null && !machine.linkConnected) return
    item(key = "terminals:${machine.id}") {
        FormHeader(stringResource(R.string.machines_terminals_header, machine.name), prominent = false)
        if (providers == null) {
            val words = if (machine.servesTerminals) R.string.terminals_loading else R.string.terminals_update_short
            FormValueRow(0, 1, stringResource(words), "")
            return@item
        }
        val count = providers.size + 1
        providers.forEachIndexed { index, provider ->
            FormToggle(
                index,
                count,
                provider.label,
                provider.enabled,
                { onEnabled(provider.id, it) },
                enabled = machine.terminalsReachable,
                detail = providerState(provider),
            )
        }
        FormButtonRow(providers.size, count, stringResource(R.string.machines_terminals_rescan), onRescan, enabled = machine.terminalsReachable, leading = {
            Icon(painterResource(R.drawable.ic_sync), contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(20.dp))
        })
        FormFooter(stringResource(R.string.machines_terminals_footer))
    }
}

/** How the app is, and the app's own words on why when it has them. */
@Composable
private fun providerState(provider: MuxProvider): String {
    val state = stringResource(
        when (provider.state) {
            MuxProviderState.CONNECTED -> R.string.machines_terminals_connected
            MuxProviderState.NOT_RUNNING -> R.string.machines_terminals_not_running
            MuxProviderState.DISABLED -> R.string.machines_terminals_off
            MuxProviderState.ERROR -> R.string.machines_terminals_error
        },
    )
    return provider.detail?.takeIf { it.isNotBlank() }?.let { stringResource(R.string.machines_terminals_state_detail, state, it) } ?: state
}
