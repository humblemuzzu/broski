package com.muzammil.broski.feature.workspace.terminal

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.imePadding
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
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.unit.dp
import androidx.core.content.res.ResourcesCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.muzammil.broski.R
import com.muzammil.broski.app.FeatureContext
import com.muzammil.broski.app.TerminalRoute
import com.muzammil.broski.app.TerminalSettingsRoute
import com.muzammil.broski.terminal.Key
import com.muzammil.broski.feature.workspace.Answer
import com.muzammil.broski.feature.workspace.MachineBanner
import com.muzammil.broski.feature.workspace.MachineGate
import com.muzammil.broski.feature.workspace.PathTopBar
import com.muzammil.broski.feature.workspace.WorkspaceClient
import com.muzammil.broski.feature.workspace.lastComponent
import com.muzammil.broski.feature.workspace.sentence
import kotlinx.coroutines.launch

/**
 * One terminal of a Mac, full size, under the folder it runs in, with the key bar docked above the
 * keyboard. Settings › Terminal changes how it looks, in place.
 */
@Composable
fun TerminalScreen(context: FeatureContext, route: TerminalRoute) {
    MachineGate(context.phone, route.machineId) { machine, machineState ->
        val terminal = viewModel(key = "terminal:${route.machineId}:${route.terminalId}") {
            TerminalViewModel { machine.terminal(route.terminalId) }
        }
        val client = remember(machine) { WorkspaceClient(machine::request) }
        val state by terminal.state.collectAsStateWithLifecycle()
        val keyboard = remember(terminal) { TerminalKeyboard(terminal) }
        val preferences by rememberTerminalPreferences()
        val snackbar = remember { SnackbarHostState() }
        val clipboard = rememberTerminalClipboard(terminal, snackbar)
        val scope = rememberCoroutineScope()
        val resources = LocalResources.current
        var closing by rememberSaveable { mutableStateOf(false) }
        var composing by rememberSaveable { mutableStateOf(false) }
        val theme = preferences.settings.theme.current()
        val background = Color(theme.background)
        val commands = TerminalCommands(
            clear = terminal::clearScreen,
            scrollToBottom = terminal::scrollToBottom,
            copyAll = clipboard.copyAll,
            resize = preferences.store::setFontSize,
            reset = terminal::resetScreen,
            settings = { context.navigate(TerminalSettingsRoute) },
            close = { closing = true },
        )
        Scaffold(
            containerColor = background,
            topBar = { PathTopBar(lastComponent(route.cwd), route.cwd, context.back, containerColor = Color.Transparent) },
            snackbarHost = { SnackbarHost(snackbar) },
        ) { padding ->
            Column(Modifier.padding(padding).consumeWindowInsets(padding).imePadding().fillMaxSize()) {
                MachineBanner(machineState)
                TerminalNote(state)
                TerminalBody(terminal, keyboard, clipboard, state, preferences, Modifier.weight(1f))
                TerminalKeyBar(
                    keyboard = keyboard,
                    preferences = preferences,
                    commands = commands,
                    enabled = state == TerminalState.Live,
                    onCompose = { composing = true },
                    onPaste = clipboard.paste,
                )
            }
        }
        if (composing) {
            TerminalComposeSheet(
                preferences = preferences.store,
                onSend = { text, pressReturn ->
                    composing = false
                    terminal.paste(text)
                    if (pressReturn) keyboard.key(Key.Enter)
                },
                onDismiss = { composing = false },
            )
        }
        if (closing) {
            CloseTerminalDialog(
                onClose = {
                    closing = false
                    scope.launch {
                        when (val answer = client.closeTerminal(route.terminalId)) {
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
}

@Composable
private fun TerminalBody(
    terminal: TerminalViewModel,
    keyboard: TerminalKeyboard,
    clipboard: TerminalClipboard,
    state: TerminalState,
    preferences: TerminalPreferenceState,
    modifier: Modifier,
) {
    val context = LocalContext.current
    val settings = preferences.settings
    val typeface = remember(settings.typeface) { settings.typeface.load(context) }
    var selecting by rememberSaveable { mutableStateOf(false) }
    val screen by terminal.screen.collectAsStateWithLifecycle()
    LaunchedEffect(state) { if (state == TerminalState.Live || state == TerminalState.Opening) keyboard.focus.requestFocus() }
    Box(modifier.fillMaxSize().background(Color(settings.theme.current().background))) {
        TerminalCanvas(
            terminal = terminal,
            keyboard = keyboard,
            typeface = typeface,
            settings = settings,
            callbacks = TerminalCanvasCallbacks(onFontSize = preferences.store::setFontSize, onSelected = { selecting = true }),
            modifier = Modifier.fillMaxSize().padding(horizontal = 10.dp, vertical = 6.dp),
        )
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
            modifier = Modifier.align(Alignment.TopCenter).padding(top = 12.dp),
        )
        if (!screen.scrollback.atBottom) {
            JumpToBottom(terminal::scrollToBottom, Modifier.align(Alignment.BottomEnd).padding(16.dp))
        }
    }
}
