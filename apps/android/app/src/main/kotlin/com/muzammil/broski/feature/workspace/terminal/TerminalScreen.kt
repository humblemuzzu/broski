package com.muzammil.broski.feature.workspace.terminal

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.muzammil.broski.app.FeatureContext
import com.muzammil.broski.app.MuxTerminalRoute
import com.muzammil.broski.app.SessionRoute
import com.muzammil.broski.app.TerminalRoute
import com.muzammil.broski.app.TerminalSettingsRoute
import com.muzammil.broski.app.WaitingMessage
import com.muzammil.broski.core.MachineState
import com.muzammil.broski.core.isOnline
import com.muzammil.broski.design.Haptic
import com.muzammil.broski.design.perform
import com.muzammil.broski.feature.notifications.TerminalTarget
import com.muzammil.broski.feature.notifications.VisibleTerminal
import com.muzammil.broski.feature.promptbar.PromptBar
import com.muzammil.broski.feature.promptbar.PromptFolder
import com.muzammil.broski.feature.promptbar.rememberPromptState
import com.muzammil.broski.feature.workspace.Answer
import com.muzammil.broski.feature.workspace.MachineBanner
import com.muzammil.broski.feature.workspace.MachineGate
import com.muzammil.broski.feature.workspace.WorkspaceClient
import com.muzammil.broski.feature.workspace.sentence
import kotlinx.coroutines.launch

/** A terminal the Mac's bridge runs (the contract's `term.*`, until Phase 8 removes them). */
@Composable
fun TerminalScreen(context: FeatureContext, route: TerminalRoute) {
    MachineGate(context.phone, route.machineId) { machine, machineState ->
        val terminal = viewModel(key = "terminal:${route.machineId}:${route.terminalId}") {
            TerminalViewModel { ContractTransport(machine.terminal(route.terminalId)) }
        }
        val place = TerminalPlace(route.machineId, route.cwd, PromptFolder(machine, route.machineId, route.cwd), raiseKeyboard = true)
        TerminalContent(context, terminal, machineState, machineState.health.isOnline, place) {
            WorkspaceClient(machine::request).closeTerminal(route.terminalId)
        }
    }
}

/**
 * One of the Mac's own terminals over the link: watched at its size until this phone takes it. It
 * needs the link alone, never the bridge, and rides out the link's drops in the core.
 */
@Composable
fun MuxTerminalScreen(context: FeatureContext, route: MuxTerminalRoute) {
    VisibleTerminal(TerminalTarget(route.machineId, route.terminalId))
    MachineGate(context.phone, route.machineId, ready = MachineState::terminalsReachable) { machine, machineState ->
        val terminal = viewModel(key = "mux-terminal:${route.machineId}:${route.terminalId}") {
            TerminalViewModel { MuxTransport.open(machine, route.terminalId, route.lead) }
        }
        val folder = route.cwd?.let { PromptFolder(machine, route.machineId, it) }
        val place = TerminalPlace(route.machineId, route.cwd, folder, raiseKeyboard = route.lead, waiting = route.waiting)
        TerminalContent(context, terminal, machineState, machineState.terminalsReachable, place) {
            machine.onTerminals { it.close(route.terminalId, 0u) }
        }
    }
}

/**
 * Where a terminal runs, whether the keyboard comes up as it opens (one the person just made), and
 * what its prompt bar starts with (a chat's message the terminal did not take, and why; the chat keeps
 * it as its draft until this prompt bar sends it).
 */
class TerminalPlace(val machineId: String, val cwd: String?, val folder: PromptFolder?, val raiseKeyboard: Boolean, val waiting: WaitingMessage? = null)

/**
 * One terminal of a Mac, full size, under its title. While the keyboard is up for the terminal the
 * key bar rides on it; otherwise the chat's composer waits under the terminal, to write or dictate a
 * command and send it whole. Settings › Terminal changes how it looks, in place.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun TerminalContent(
    context: FeatureContext,
    terminal: TerminalViewModel,
    machineState: MachineState,
    reachable: Boolean,
    place: TerminalPlace,
    close: suspend () -> Answer<Unit>,
) {
    val state by terminal.state.collectAsStateWithLifecycle()
    val facts by terminal.facts.collectAsStateWithLifecycle()
    val refusal by terminal.refusal.collectAsStateWithLifecycle()
    val sizeReturns by terminal.sizeReturns.collectAsStateWithLifecycle()
    val focusManager = LocalFocusManager.current
    val keyboard = remember(terminal) { TerminalKeyboard(terminal) }
    val preferences by rememberTerminalPreferences()
    val snackbar = remember { SnackbarHostState() }
    val clipboard = rememberTerminalClipboard(terminal, snackbar)
    val scope = rememberCoroutineScope()
    val resources = LocalResources.current
    val haptics = LocalHapticFeedback.current
    var closing by rememberSaveable { mutableStateOf(false) }
    var writing by remember { mutableStateOf(false) }
    val prompt = rememberPromptState(place.waiting?.text.orEmpty())
    var waiting by rememberSaveable { mutableStateOf(place.waiting?.why) }
    val typing = WindowInsets.isImeVisible && !writing
    val background = Color(preferences.settings.theme.current().background)
    val commands = TerminalCommands(
        clear = terminal::clearScreen,
        scrollToBottom = terminal::scrollToBottom,
        copyAll = clipboard.copyAll,
        resize = preferences.store::setFontSize,
        reset = terminal::resetScreen,
        interrupt = terminal::interrupt,
        settings = { context.navigate(TerminalSettingsRoute) },
        close = { closing = true },
    )
    LaunchedEffect(refusal) { if (refusal != null) haptics.perform(Haptic.Warning) }
    terminal.exchange?.let { UploadEnds(it, prompt, snackbar) }
    LaunchedEffect(sizeReturns) { if (sizeReturns > 0 && !writing) focusManager.clearFocus() }
    Scaffold(
        containerColor = background,
        topBar = {
            val reader = facts.linked?.let { session -> { context.navigate(SessionRoute.of(place.machineId, session)) } }
            TerminalTopBar(terminal, place.cwd, state == TerminalState.Live, context.back, reader)
        },
        snackbarHost = { SnackbarHost(snackbar) },
    ) { padding ->
        Column(Modifier.padding(padding).consumeWindowInsets(padding).imePadding().fillMaxSize()) {
            MachineBanner(machineState, reachable = reachable)
            TerminalNote(state)
            RefusalNote(refusal)
            waiting?.let { WaitingNote(it) }
            TerminalBody(terminal, keyboard, clipboard, state, preferences, place.raiseKeyboard, Modifier.weight(1f))
            if (typing) {
                TerminalKeyBar(
                    keyboard = keyboard,
                    preferences = preferences,
                    commands = commands,
                    enabled = state == TerminalState.Live,
                    onPaste = clipboard.paste,
                )
            } else {
                PromptBar(
                    id = "terminal:${place.machineId}",
                    state = prompt,
                    enabled = state == TerminalState.Live,
                    folder = place.folder,
                    onSend = { text ->
                        terminal.send(text).also { taken ->
                            if (taken && waiting != null) {
                                place.waiting?.let { context.phone.draftDelivered(place.machineId, it.chat, it.text) }
                                waiting = null
                            }
                        }
                    },
                    modifier = Modifier.padding(start = 12.dp, end = 12.dp, bottom = 4.dp).onFocusChanged { writing = it.hasFocus },
                    attach = sendToMac(terminal, facts, clipboard),
                )
            }
        }
    }
    if (closing) {
        CloseTerminalDialog(
            onClose = {
                closing = false
                scope.launch {
                    when (val answer = close()) {
                        is Answer.Done -> context.back()
                        is Answer.Failed -> snackbar.showSnackbar(answer.failure.sentence(resources))
                    }
                }
            },
            onDismiss = { closing = false },
        )
    }
    clipboard.UnsafePasteDialog()
}

@Composable
private fun TerminalBody(
    terminal: TerminalViewModel,
    keyboard: TerminalKeyboard,
    clipboard: TerminalClipboard,
    state: TerminalState,
    preferences: TerminalPreferenceState,
    raiseKeyboard: Boolean,
    modifier: Modifier,
) {
    val context = LocalContext.current
    val settings = preferences.settings
    val typeface = remember(settings.typeface) { settings.typeface.load(context) }
    var selecting by rememberSaveable { mutableStateOf(false) }
    val screen by terminal.screen.collectAsStateWithLifecycle()
    LaunchedEffect(state) {
        if (raiseKeyboard && (state == TerminalState.Live || state == TerminalState.Opening)) keyboard.focus.requestFocus()
    }
    Box(modifier.fillMaxSize().background(Color(settings.theme.current().background))) {
        TerminalCanvas(
            terminal = terminal,
            keyboard = keyboard,
            typeface = typeface,
            settings = settings,
            callbacks = TerminalCanvasCallbacks(onFontSize = preferences.store::setFontSize, onSelected = { selecting = true }),
            modifier = Modifier.fillMaxSize().padding(horizontal = 10.dp, vertical = 6.dp),
        )
        Column(Modifier.align(Alignment.TopCenter).padding(top = 12.dp), verticalArrangement = Arrangement.spacedBy(8.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            SelectionBar(
                visible = selecting,
                onCopy = {
                    selecting = false
                    clipboard.copySelection()
                },
                onCancel = {
                    selecting = false
                    terminal.clearSelection()
                },
            )
            terminal.exchange?.let { exchange -> Exchanges(exchange, clipboard) }
        }
        if (!screen.scrollback.atBottom) {
            JumpToBottom(terminal::scrollToBottom, Modifier.align(Alignment.BottomEnd).padding(16.dp))
        }
    }
}
