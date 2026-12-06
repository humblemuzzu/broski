package com.muzammil.broski.feature.terminals

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.muzammil.broski.app.MuxTerminalRoute
import com.muzammil.broski.core.MachineTerminals
import com.muzammil.broski.core.PhoneSession
import com.muzammil.broski.feature.workspace.Answer
import com.muzammil.broski.feature.workspace.WorkspaceClient
import com.muzammil.broski.feature.workspace.WorkspaceFailure
import com.muzammil.broski.feature.workspace.terminal.onTerminals
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import uniffi.broski_mux_proto.MuxTerminal

/** What the tab says once an action is done or refused. */
sealed interface TerminalsNotice {
    data class Closed(val machineId: String, val terminal: MuxTerminal) : TerminalsNotice

    data class Failed(val failure: WorkspaceFailure) : TerminalsNotice
}

/** The Terminals tab: every paired Mac's terminals while the tab is shown, and what it does with them. */
class TerminalsViewModel(private val phone: PhoneSession) : ViewModel() {
    private val terminals = MachineTerminals(phone, previews = true)
    private val notices = Channel<TerminalsNotice>(Channel.BUFFERED)

    val state: StateFlow<TerminalsUiState> = combine(phone.machines, terminals.state) { machines, snapshots ->
        TerminalsUiState(machines.map { MacTerminals.of(it, snapshots[it.id]) })
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), TerminalsUiState(emptyList()))

    val notice: Flow<TerminalsNotice> = notices.receiveAsFlow()

    /** Watches the Macs' terminals, with their previews, for as long as the caller runs it. */
    suspend fun watch() = terminals.watch()

    /** A new terminal in the person's home folder on the Mac, which opens sized for this phone. */
    fun create(choice: NewTerminalChoice, open: (MuxTerminalRoute) -> Unit) {
        val machine = phone.machine(choice.machineId) ?: return
        viewModelScope.launch {
            val home = (WorkspaceClient(machine::request).info() as? Answer.Done)?.value?.roots?.firstOrNull().orEmpty()
            when (val created = machine.onTerminals { it.create(choice.provider.id, home, null) }) {
                is Answer.Done -> open(MuxTerminalRoute(choice.machineId, created.value, home.ifEmpty { null }, lead = true))
                is Answer.Failed -> notices.send(TerminalsNotice.Failed(created.failure))
            }
        }
    }

    /** Ends what runs in the terminal; a provider that can undo keeps it [UNDO_SECS] for the snackbar's Undo. */
    fun close(machineId: String, terminal: MuxTerminal, undoable: Boolean) {
        val machine = phone.machine(machineId) ?: return
        viewModelScope.launch {
            val undoSecs = if (undoable) UNDO_SECS else 0u
            when (val closed = machine.onTerminals { it.close(terminal.id, undoSecs) }) {
                is Answer.Done -> if (undoable) notices.send(TerminalsNotice.Closed(machineId, terminal))
                is Answer.Failed -> notices.send(TerminalsNotice.Failed(closed.failure))
            }
        }
    }

    fun undoClose(machineId: String, terminal: MuxTerminal) {
        val machine = phone.machine(machineId) ?: return
        viewModelScope.launch {
            val undone = machine.onTerminals { it.undoClose(terminal.id) }
            if (undone is Answer.Failed) notices.send(TerminalsNotice.Failed(undone.failure))
        }
    }

    private companion object {
        /** As long as the snackbar that offers the Undo stays. */
        const val UNDO_SECS = 10u
    }
}
