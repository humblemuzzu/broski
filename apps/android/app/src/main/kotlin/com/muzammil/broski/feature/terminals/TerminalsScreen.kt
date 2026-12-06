package com.muzammil.broski.feature.terminals

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.SnackbarResult
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.muzammil.broski.R
import com.muzammil.broski.app.FeatureContext
import com.muzammil.broski.app.MuxTerminalRoute
import com.muzammil.broski.core.isOnline
import com.muzammil.broski.design.Grouped
import com.muzammil.broski.design.Haptic
import com.muzammil.broski.design.LocalTabBarClearance
import com.muzammil.broski.design.MachineStatusChip
import com.muzammil.broski.design.SoftTopBar
import com.muzammil.broski.design.perform
import com.muzammil.broski.feature.inbox.InboxSectionHeader
import com.muzammil.broski.feature.terminals.TerminalsNotice.Closed
import com.muzammil.broski.feature.terminals.TerminalsNotice.Failed
import com.muzammil.broski.feature.usage.ScreenTitleBar
import com.muzammil.broski.feature.usage.titleBarInset
import com.muzammil.broski.feature.workspace.sentence
import com.muzammil.broski.feature.workspace.terminal.CloseTerminalDialog
import uniffi.broski_mux_proto.MuxTerminal

/**
 * The Terminals tab: every terminal open on the paired Macs, by the app that runs it, then by its
 * space or session, each a row that opens it; New Terminal in the bar. Its Macs' terminals are
 * watched, previews and all, only while the tab is on screen.
 */
@Composable
fun TerminalsScreen(context: FeatureContext) {
    val viewModel = viewModel { TerminalsViewModel(context.phone) }
    val state by viewModel.state.collectAsStateWithLifecycle()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(viewModel, lifecycle) { lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) { viewModel.watch() } }
    val snackbar = remember { SnackbarHostState() }
    Notices(viewModel, snackbar)
    var confirming by rememberSaveable { mutableStateOf<Pair<String, String>?>(null) }
    val actions = TerminalsActions(
        open = { machineId, terminal -> context.navigate(MuxTerminalRoute(machineId, terminal.id, terminal.cwd)) },
        close = { mac, terminal ->
            val undoable = mac.snapshot?.providers?.firstOrNull { it.id == terminal.provider }?.caps?.undoClose == true
            if (undoable) viewModel.close(mac.machine.id, terminal, undoable = true) else confirming = mac.machine.id to terminal.id
        },
    )
    val top = titleBarInset()
    val clearance = LocalTabBarClearance.current
    Box(Modifier.fillMaxSize().background(Grouped.screen)) {
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(top = top + 4.dp, bottom = clearance + 24.dp)) {
            state.macs.forEach { mac -> macSection(mac, showsName = state.macs.size > 1, actions) }
        }
        TerminalsEmptyState(state, onCreate = { viewModel.create(it, context.navigate) }, Modifier.align(Alignment.Center))
        SoftTopBar(Grouped.screen) {
            ScreenTitleBar(stringResource(R.string.terminals_title)) {
                NewTerminalButton(state.choices) { viewModel.create(it, context.navigate) }
            }
        }
        SnackbarHost(snackbar, Modifier.align(Alignment.BottomCenter).padding(bottom = clearance))
    }
    confirming?.let { (machineId, terminalId) ->
        CloseTerminalDialog(
            onClose = {
                confirming = null
                state.macs.firstOrNull { it.machine.id == machineId }?.snapshot?.terminals?.firstOrNull { it.id == terminalId }?.let {
                    viewModel.close(machineId, it, undoable = false)
                }
            },
            onDismiss = { confirming = null },
        )
    }
}

private class TerminalsActions(
    val open: (machineId: String, terminal: MuxTerminal) -> Unit,
    val close: (MacTerminals, MuxTerminal) -> Unit,
)

private fun LazyListScope.macSection(mac: MacTerminals, showsName: Boolean, actions: TerminalsActions) {
    val id = mac.machine.id
    val online = mac.machine.health.isOnline
    if (showsName && (mac.count > 0 || mac.needsUpdate || !online)) {
        item(key = "mac:$id", contentType = "mac") { MacHeader(mac.machine.name) }
    }
    if (showsName && mac.needsUpdate) {
        item(key = "update:$id", contentType = "notice") { UpdateRow(mac.machine.name) }
    }
    if (!online && (showsName || mac.count > 0)) {
        item(key = "health:$id", contentType = "chip") {
            MachineStatusChip(mac.machine.health, mac.machine.name, Modifier.padding(horizontal = Grouped.margin, vertical = 8.dp))
        }
    }
    mac.providers.forEach { provider ->
        item(key = "provider:$id:${provider.provider.id}", contentType = "header") {
            InboxSectionHeader(provider.provider.label, provider.cards.sumOf { it.terminals.size }, Modifier.animateItem())
        }
        provider.cards.forEach { card -> cardItems(mac, card, actions) }
    }
}

private fun LazyListScope.cardItems(mac: MacTerminals, card: TerminalCard, actions: TerminalsActions) {
    val id = mac.machine.id
    card.label?.let { label ->
        item(key = "group:$id:${card.key}", contentType = "group") { GroupLabel(label, Modifier.animateItem()) }
    }
    itemsIndexed(card.terminals, key = { _, terminal -> "terminal:$id:${terminal.id}" }, contentType = { _, _ -> "terminal" }) { index, terminal ->
        val motion = MaterialTheme.motionScheme
        TerminalRowItem(
            terminal = terminal,
            preview = mac.previews[terminal.id],
            index = index,
            count = card.terminals.size,
            onOpen = { actions.open(id, terminal) },
            onClose = { actions.close(mac, terminal) },
            modifier = Modifier.animateItem(fadeInSpec = motion.defaultEffectsSpec(), placementSpec = motion.defaultSpatialSpec(), fadeOutSpec = motion.fastEffectsSpec()),
        )
    }
    item(key = "gap:$id:${card.key}", contentType = "gap") { Spacer(Modifier.height(12.dp)) }
}

/** A close's Undo, while the app that ran the terminal keeps it; a refusal in plain words. */
@Composable
private fun Notices(viewModel: TerminalsViewModel, snackbar: SnackbarHostState) {
    val resources = LocalResources.current
    val haptics = LocalHapticFeedback.current
    LaunchedEffect(viewModel) {
        viewModel.notice.collect { notice ->
            when (notice) {
                is Closed -> {
                    haptics.perform(Haptic.Warning)
                    val result = snackbar.showSnackbar(
                        resources.getString(R.string.terminals_closed, notice.terminal.title),
                        actionLabel = resources.getString(R.string.terminals_undo),
                        duration = SnackbarDuration.Long,
                    )
                    if (result == SnackbarResult.ActionPerformed) viewModel.undoClose(notice.machineId, notice.terminal)
                }
                is Failed -> {
                    haptics.perform(Haptic.Failure)
                    snackbar.showSnackbar(notice.failure.sentence(resources))
                }
            }
        }
    }
}
