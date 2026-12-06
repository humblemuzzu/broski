package com.muzammil.broski.feature.workspace.terminal

import android.util.Log
import com.muzammil.broski.feature.workspace.Answer
import com.muzammil.broski.feature.workspace.WorkspaceFailure
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import uniffi.broski_contract.ActionResult
import uniffi.broski_core.ClientException
import uniffi.broski_core.TerminalUpdate
import uniffi.broski_core.TerminalView
import uniffi.broski_mux_proto.MuxUploaded

/**
 * A terminal the bridge runs, over the contract's `term.*` (until Phase 8 removes them): the phone
 * always sizes it, input goes one request at a time, and a prompt is typed as the keyboard would.
 */
class ContractTransport(private val view: TerminalView) : TerminalTransport {
    private var pending: TerminalEvent? = null

    override val sharesSize = false

    override val givesSizeBack = false

    override suspend fun run() = Unit

    override suspend fun next(): TerminalEvent? {
        pending?.let {
            pending = null
            return it
        }
        return when (val update = view.nextUpdate() ?: return null) {
            is TerminalUpdate.Output -> {
                val output = TerminalEvent.Output(update.data)
                if (!update.reset) return output
                pending = output
                TerminalEvent.Reset(historyBytes = update.data.size)
            }
            is TerminalUpdate.Exited -> TerminalEvent.Ended(TerminalState.Exited(update.exitCode, update.signal))
            is TerminalUpdate.Failed -> TerminalEvent.Ended(TerminalState.Failed(update.message))
        }
    }

    override suspend fun type(bytes: ByteArray): SendRefusal? {
        var offset = 0
        while (offset < bytes.size) {
            val end = minOf(bytes.size, offset + MAX_INPUT_BYTES)
            deliver(bytes.copyOfRange(offset, end))?.let { return SendRefusal.Failed(it) }
            offset = end
        }
        return null
    }

    override suspend fun answer(bytes: ByteArray) {
        type(bytes)
    }

    override suspend fun resize(size: TerminalSize) {
        try {
            view.resize(size.cols.toLong(), size.rows.toLong(), size.cellWidth.toLong(), size.cellHeight.toLong())
        } catch (error: ClientException) {
            Log.i(TAG, "resize not delivered", error)
        }
    }

    override fun focus(focused: Boolean) = Unit

    override suspend fun claim(take: Boolean): WorkspaceFailure? = null

    override suspend fun send(text: String) = SendOutcome.TypeIt

    override suspend fun interrupt() = false

    override val facts: StateFlow<TerminalFacts> = MutableStateFlow(TerminalFacts()).asStateFlow()

    override suspend fun upload(name: String, bytes: ByteArray): Answer<MuxUploaded> = Answer.Failed(UNSUPPORTED)

    override suspend fun copyToMac(text: String): WorkspaceFailure? = UNSUPPORTED

    override fun close() {
        view.detach()
        view.close()
    }

    private suspend fun deliver(bytes: ByteArray): WorkspaceFailure? = try {
        (view.input(bytes) as? ActionResult.Rejected)?.let { WorkspaceFailure.of(it.v1.rejection) }
    } catch (error: ClientException) {
        WorkspaceFailure.of(error)
    }

    private companion object {
        const val TAG = "Terminal"

        /** The contract's `MAX_TERMINAL_INPUT_BYTES`. */
        const val MAX_INPUT_BYTES = 65_536

        /** The bridge's terminals take no files and write no pasteboard. */
        val UNSUPPORTED = WorkspaceFailure(WorkspaceFailure.Reason.Unsupported, null)
    }
}
