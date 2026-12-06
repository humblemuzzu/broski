package com.muzammil.broski.feature.workspace.terminal

import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import com.muzammil.broski.app.MuxTerminalRoute
import com.muzammil.broski.app.Route
import com.muzammil.broski.feature.workspace.Answer
import com.muzammil.broski.feature.workspace.WorkspaceFailure
import kotlinx.coroutines.launch
import uniffi.broski_core.Machine

/**
 * Opens a new terminal in a folder on the Mac's terminal hub, in the app the person runs (herdr-core,
 * Rex, tmux, else Broski's), and shows it, sized for this phone.
 */
@Composable
fun rememberTerminalOpener(
    machine: Machine,
    machineId: String,
    navigate: (Route) -> Unit,
    onFailure: (WorkspaceFailure) -> Unit,
): (cwd: String) -> Unit {
    val scope = rememberCoroutineScope()
    val currentNavigate = rememberUpdatedState(navigate)
    val currentFailure = rememberUpdatedState(onFailure)
    return remember(machine, machineId) {
        { cwd ->
            scope.launch {
                when (val answer = openTerminal(machine, machineId, cwd)) {
                    is Answer.Done -> currentNavigate.value(answer.value)
                    is Answer.Failed -> currentFailure.value(answer.failure)
                }
            }
        }
    }
}

private suspend fun openTerminal(machine: Machine, machineId: String, cwd: String): Answer<Route> =
    when (val created = machine.onTerminals { it.create(null, cwd, null) }) {
        is Answer.Done -> Answer.Done(MuxTerminalRoute(machineId, created.value, cwd, lead = true))
        is Answer.Failed -> created
    }
