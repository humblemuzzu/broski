package com.muzammil.broski.feature.workspace.terminal

import android.util.Log
import com.muzammil.broski.feature.workspace.Answer
import com.muzammil.broski.feature.workspace.WorkspaceFailure
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import uniffi.broski_contract.SessionRef
import uniffi.broski_core.ClientException
import uniffi.broski_core.Machine
import uniffi.broski_core.MuxSnapshot
import uniffi.broski_core.MuxTerminalUpdate
import uniffi.broski_core.MuxTerminalView
import uniffi.broski_core.MuxWorkspace
import uniffi.broski_core.muxFeatureClipboard
import uniffi.broski_core.muxFeatureUpload
import uniffi.broski_mux_proto.MuxAttachMode
import uniffi.broski_mux_proto.MuxErrorKind
import uniffi.broski_mux_proto.MuxProviderCaps
import uniffi.broski_mux_proto.MuxSendGate
import uniffi.broski_mux_proto.MuxUploaded

/**
 * One of the Mac's own terminals (herdr-core, Rex, tmux, Broski's) over the link. Keystrokes and
 * sizes go out at once; what the provider can do comes from its caps in the workspace's state, which
 * is subscribed before the attach so the caps are known before the terminal's first byte, and what
 * the Mac takes from the phone (files, its pasteboard) from the features its hub said.
 */
class MuxTransport(
    private val view: MuxTerminalView,
    private val workspace: MuxWorkspace,
    private val terminal: String,
) : TerminalTransport {
    private val provider = terminal.substringBefore('/')

    /** The attach's answer comes as its first size; the title and status before it are the workspace's. */
    private val attached = CompletableDeferred<Unit>()

    @Volatile
    private var caps: MuxProviderCaps? = capsIn(workspace.snapshot())

    private val mutableFacts = MutableStateFlow(factsIn(workspace.snapshot()))

    override val sharesSize = true

    override val givesSizeBack: Boolean get() = caps?.sizeRelease == true

    override val facts: StateFlow<TerminalFacts> = mutableFacts.asStateFlow()

    override suspend fun run() {
        while (true) {
            val snapshot = workspace.nextChange() ?: return
            caps = capsIn(snapshot) ?: caps
            mutableFacts.value = factsIn(snapshot)
        }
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
                MuxTerminalUpdate.Reattaching -> TerminalEvent.Reattaching
                is MuxTerminalUpdate.Title -> TerminalEvent.Title(update.title)
                is MuxTerminalUpdate.Clipboard -> TerminalEvent.Copied(update.text)
                is MuxTerminalUpdate.Status -> continue
                is MuxTerminalUpdate.Closed -> TerminalEvent.Ended(ended(update))
                is MuxTerminalUpdate.Failed -> TerminalEvent.Ended(TerminalState.Failed(update.message))
            }
        }
    }

    /** Held until the attach answers; refused, never dropped unseen, while the view attaches again and has no channel. */
    override suspend fun type(bytes: ByteArray): SendRefusal? {
        attached.await()
        return try {
            view.sendInput(bytes)
            null
        } catch (error: ClientException.InvalidRequest) {
            SendRefusal.Reconnecting
        } catch (error: ClientException) {
            SendRefusal.Failed(WorkspaceFailure.of(error))
        }
    }

    /**
     * A provider whose caps say no answers its programs' queries itself: a reply from here would reach
     * them twice. A reply the view cannot carry (it is attaching again) answers a stream about to be repainted.
     */
    override suspend fun answer(bytes: ByteArray) {
        attached.await()
        if (caps?.automaticInput == true) failureOf { view.sendAutomaticInput(bytes) }?.let { Log.i(TAG, "an answer was not sent: $it") }
    }

    /** The core keeps the size for the next attach whether or not the view has a channel now. */
    override suspend fun resize(size: TerminalSize) {
        failureOf { view.resize(size.cols.toUShort(), size.rows.toUShort(), size.cellWidth.toUShort(), size.cellHeight.toUShort()) }
            ?.let { Log.i(TAG, "a resize was not sent: $it") }
    }

    override fun focus(focused: Boolean) {
        failureOf { view.focus(focused) }?.let { Log.i(TAG, "focus was not sent: $it") }
    }

    override suspend fun claim(take: Boolean): WorkspaceFailure? = failureOf { view.claim(take) }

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

    /** `false` when the provider did not stop the program, so the screen types Ctrl+C instead. */
    override suspend fun interrupt(): Boolean = failureOf { view.interrupt() } == null

    override suspend fun upload(name: String, bytes: ByteArray): Answer<MuxUploaded> = try {
        Answer.Done(workspace.upload(terminal, name, bytes))
    } catch (error: ClientException) {
        Answer.Failed(WorkspaceFailure.of(error))
    }

    override suspend fun copyToMac(text: String): WorkspaceFailure? = failureOf { workspace.clipboardSet(text) }

    override fun close() {
        view.detach()
        workspace.stop()
        view.close()
        workspace.close()
    }

    private fun capsIn(snapshot: MuxSnapshot): MuxProviderCaps? = snapshot.providers.firstOrNull { it.id == provider }?.caps

    private fun factsIn(snapshot: MuxSnapshot): TerminalFacts {
        val features = workspace.features()
        val linked = snapshot.terminals.firstOrNull { it.id == terminal }?.linked
        return TerminalFacts(
            upload = muxFeatureUpload() in features,
            clipboard = muxFeatureClipboard() in features,
            linked = linked?.let { SessionRef(it.backend, it.sessionId) },
        )
    }

    private inline fun failureOf(call: () -> Unit): WorkspaceFailure? = try {
        call()
        null
    } catch (error: ClientException) {
        WorkspaceFailure.of(error)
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
            return MuxTransport(view, workspace, terminal)
        }

        private fun ended(closed: MuxTerminalUpdate.Closed): TerminalState = when (closed.reason) {
            "exited" -> TerminalState.Exited(closed.exitCode?.toLong(), signal = null, signalNumber = closed.signal)
            "closed" -> TerminalState.Closed
            "unsupported" -> TerminalState.Unsupported
            else -> TerminalState.ProviderGone
        }
    }
}
