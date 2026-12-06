package com.muzammil.broski.feature.workspace.files

import androidx.compose.runtime.Immutable
import com.muzammil.broski.app.MuxTerminalRoute
import com.muzammil.broski.feature.workspace.Answer
import com.muzammil.broski.feature.workspace.WorkspaceFailure
import com.muzammil.broski.feature.workspace.terminal.TerminalState
import com.muzammil.broski.feature.workspace.terminal.answered
import uniffi.broski_core.ClientException
import uniffi.broski_core.Machine
import uniffi.broski_core.MuxWorkspace

/** A terminal a folder lists, and the screen it opens. */
@Immutable
data class FolderTerminal(
    val id: String,
    val cwd: String,
    /** How it ended; `null` while it runs. */
    val ended: TerminalState.Exited?,
    val cols: Int,
    val rows: Int,
    val route: MuxTerminalRoute,
)

/**
 * The Mac's terminals through one workspace for the folder screen's life, newest first (the hub lists
 * them in the order they appeared, and says nothing of when); a close it offers is final.
 */
class FolderTerminals(private val workspace: MuxWorkspace, private val machineId: String) {
    suspend fun list(): Answer<List<FolderTerminal>> = mux {
        workspace.answered()?.terminals.orEmpty().asReversed().mapNotNull { terminal ->
            val cwd = terminal.cwd ?: return@mapNotNull null
            if (terminal.undoUntilMs != null) return@mapNotNull null
            FolderTerminal(
                id = terminal.id,
                cwd = cwd,
                ended = terminal.exited?.let { TerminalState.Exited(it.code?.toLong(), signal = null, signalNumber = it.signal) },
                cols = terminal.cols.toInt(),
                rows = terminal.rows.toInt(),
                route = MuxTerminalRoute(machineId, terminal.id, cwd),
            )
        }
    }

    suspend fun close(id: String): Answer<Unit> = mux { workspace.close(id, 0u) }

    fun stop() {
        workspace.stop()
        workspace.close()
    }

    private suspend fun <T> mux(call: suspend () -> T): Answer<T> = try {
        Answer.Done(call())
    } catch (error: ClientException) {
        Answer.Failed(WorkspaceFailure.of(error))
    }

    companion object {
        fun of(machine: Machine, machineId: String) = FolderTerminals(machine.watchTerminals(), machineId)
    }
}
