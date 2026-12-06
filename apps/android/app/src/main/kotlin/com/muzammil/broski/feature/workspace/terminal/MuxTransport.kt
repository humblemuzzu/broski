package com.muzammil.broski.feature.workspace.terminal

import android.util.Log
import com.muzammil.broski.feature.workspace.WorkspaceFailure
import kotlinx.coroutines.CompletableDeferred
import uniffi.broski_core.ClientException
import uniffi.broski_core.Machine
import uniffi.broski_core.MuxSnapshot
import uniffi.broski_core.MuxTerminalUpdate
import uniffi.broski_core.MuxTerminalView
import uniffi.broski_core.MuxWorkspace
import uniffi.broski_mux_proto.MuxAttachMode
import uniffi.broski_mux_proto.MuxErrorKind
import uniffi.broski_mux_proto.MuxProviderCaps
import uniffi.broski_mux_proto.MuxSendGate

/**
 * One of the Mac's own terminals (herdr-core, Rex, tmux, Broski's) over the link. Keystrokes and
 * sizes go out at once; what the provider can do comes from its caps in the workspace's state, which
 * is subscribed before the attach so the caps are known before the terminal's first byte.
 */
class MuxTransport(
    private val view: MuxTerminalView,
    private val workspace: MuxWorkspace,
    private val provider: String,
) : TerminalTransport {
    /** The attach's answer comes as its first size; the title and status before it are the workspace's. */
    private val attached = CompletableDeferred<Unit>()

    @Volatile
    private var caps: MuxProviderCaps? = capsIn(workspace.snapshot())

    override val sharesSize = true

    override suspend fun run() {
        while (true) caps = capsIn(workspace.nextChange() ?: return) ?: caps
    }

    override suspend fun next(): TerminalEvent? {
        while (true) {
            return when (val update = view.nextUpdate() ?: return null) {
                is MuxTerminalUpdate.Output -> TerminalEvent.Output(update.data)
                is MuxTerminalUpdate.Reset -> TerminalEvent.Reset(update.historyBytes.toInt())
                is MuxTerminalUpdate.SizeControl -> {
                    attached.complete(Unit)
                    TerminalEvent.Size(update.cols.toInt(), update.rows.toInt(), update.leads)
                }
                is MuxTerminalUpdate.Title -> TerminalEvent.Title(update.title)
                is MuxTerminalUpdate.Status -> continue
                is MuxTerminalUpdate.Closed -> TerminalEvent.Ended(ended(update))
                is MuxTerminalUpdate.Failed -> TerminalEvent.Ended(TerminalState.Failed(update.message))
            }
        }
    }

    override suspend fun type(bytes: ByteArray) {
        attached.await()
        frame("input") { view.sendInput(bytes) }
    }

    /** A provider whose caps say no answers its programs' queries itself: a reply from here would reach them twice. */
    override suspend fun answer(bytes: ByteArray) {
        attached.await()
        if (caps?.automaticInput == true) frame("an answer") { view.sendAutomaticInput(bytes) }
    }

    override suspend fun resize(size: TerminalSize) = frame("a resize") {
        view.resize(size.cols.toUShort(), size.rows.toUShort(), size.cellWidth.toUShort(), size.cellHeight.toUShort())
    }

    override fun focus(focused: Boolean) = frame("focus") { view.focus(focused) }

    override suspend fun claim(take: Boolean) {
        try {
            view.claim(take)
        } catch (error: ClientException) {
            Log.i(TAG, "the claim was not taken", error)
        }
    }

    /**
     * The person at the Mac is never typed over: the prompt goes only through the provider's
     * human-typing gate. A provider with no such gate (or no one-step send) gets it typed instead.
     */
    override suspend fun send(text: String): SendOutcome {
        if (caps?.atomicSend != true) return SendOutcome.TypeIt
        return try {
            view.send(text, true, MuxSendGate.RESPECT_HUMAN)
            SendOutcome.Sent
        } catch (error: ClientException.Mux) {
            when (error.kind) {
                MuxErrorKind.UNSUPPORTED -> SendOutcome.TypeIt
                MuxErrorKind.HUMAN_TYPING -> SendOutcome.Refused(SendRefusal.HumanTyping)
                MuxErrorKind.AGENT_BUSY -> SendOutcome.Refused(SendRefusal.AgentBusy)
                MuxErrorKind.AGENT_BLOCKED -> SendOutcome.Refused(SendRefusal.AgentBlocked)
                else -> SendOutcome.Refused(SendRefusal.Failed(WorkspaceFailure.of(error)))
            }
        } catch (error: ClientException) {
            SendOutcome.Refused(SendRefusal.Failed(WorkspaceFailure.of(error)))
        }
    }

    override suspend fun interrupt(): Boolean {
        try {
            view.interrupt()
        } catch (error: ClientException) {
            Log.i(TAG, "the interrupt was not sent", error)
        }
        return true
    }

    override fun close() {
        view.detach()
        workspace.stop()
        view.close()
        workspace.close()
    }

    private fun capsIn(snapshot: MuxSnapshot): MuxProviderCaps? = snapshot.providers.firstOrNull { it.id == provider }?.caps

    /** A frame while the view attaches again (a new link session) has no channel to go on; it is dropped. */
    private inline fun frame(what: String, send: () -> Unit) {
        try {
            send()
        } catch (error: ClientException) {
            Log.i(TAG, "$what was not sent", error)
        }
    }

    companion object {
        private const val TAG = "Terminal"

        /** The classic grid the attach asks for until the screen measures its own. */
        private const val INITIAL_COLS = 80
        private const val INITIAL_ROWS = 24

        /** Subscribes to the machine's terminals before attaching, then attaches at a first guess of the phone's grid. */
        fun open(machine: Machine, terminal: String, lead: Boolean): MuxTransport {
            val workspace = machine.watchTerminals()
            val mode = if (lead) MuxAttachMode.ACTIVE else MuxAttachMode.PASSIVE
            val view = try {
                machine.attachTerminal(terminal, mode, INITIAL_COLS.toUShort(), INITIAL_ROWS.toUShort(), 0u, 0u)
            } catch (error: ClientException) {
                workspace.stop()
                workspace.close()
                throw error
            }
            return MuxTransport(view, workspace, terminal.substringBefore('/'))
        }

        private fun ended(closed: MuxTerminalUpdate.Closed): TerminalState = when (closed.reason) {
            "exited" -> TerminalState.Exited(closed.exitCode?.toLong(), signal = null, signalNumber = closed.signal)
            "closed" -> TerminalState.Closed
            else -> TerminalState.ProviderGone
        }
    }
}
