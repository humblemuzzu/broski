package com.muzammil.broski.feature.machines

import android.util.Log
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.muzammil.broski.core.MachineState
import com.muzammil.broski.core.MachineTerminals
import com.muzammil.broski.core.PhoneSession
import com.muzammil.broski.feature.workspace.Answer
import com.muzammil.broski.feature.workspace.terminal.onTerminals
import java.io.IOException
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import uniffi.broski_core.ClientException
import uniffi.broski_core.MuxSnapshot
import uniffi.broski_core.MuxWorkspace

data class MachinesUiState(
    val machines: List<MachineState>,
    val unreadable: List<String>,
    /** Each Mac's terminal apps, while the screen shows; by machine id. */
    val terminals: Map<String, MuxSnapshot> = emptyMap(),
)

class MachinesViewModel(private val phone: PhoneSession) : ViewModel() {
    private val terminals = MachineTerminals(phone, previews = false)

    val state: StateFlow<MachinesUiState> = combine(phone.machines, phone.unreadableMachines, terminals.state) { machines, unreadable, snapshots ->
        MachinesUiState(machines, unreadable.sorted(), snapshots)
    }.stateIn(
        viewModelScope,
        SharingStarted.WhileSubscribed(5_000),
        MachinesUiState(phone.machines.value, phone.unreadableMachines.value.sorted()),
    )

    private val restartFailures = Channel<String>(Channel.BUFFERED)
    private val terminalFailures = Channel<Unit>(Channel.BUFFERED)

    /** The id of each machine whose bridge restart the link would not send. */
    val restartFailed: Flow<String> = restartFailures.receiveAsFlow()

    /** A switch or a scan of a Mac's terminal apps that did not go through; the switch stays as the Mac has it. */
    val terminalFailed: Flow<Unit> = terminalFailures.receiveAsFlow()

    /** Watches every Mac's terminal apps for as long as the caller runs it. */
    suspend fun watchTerminals() = terminals.watch()

    fun setProviderEnabled(machineId: String, provider: String, enabled: Boolean) = onTerminals(machineId) { it.setProviderEnabled(provider, enabled) }

    fun rescan(machineId: String) = onTerminals(machineId) { it.rescan() }

    private fun onTerminals(machineId: String, call: suspend (MuxWorkspace) -> Unit) {
        val machine = phone.machine(machineId) ?: return
        viewModelScope.launch {
            if (machine.onTerminals(call) is Answer.Failed) terminalFailures.send(Unit)
        }
    }

    fun forget(id: String) {
        viewModelScope.launch {
            try {
                phone.forget(id)
            } catch (error: IOException) {
                Log.e(TAG, "the forgotten machine's record could not be deleted", error)
            }
        }
    }

    fun restartBridge(id: String) {
        try {
            phone.restartBridge(id)
        } catch (_: ClientException) {
            restartFailures.trySend(id)
        }
    }

    private companion object {
        const val TAG = "Machines"
    }
}
