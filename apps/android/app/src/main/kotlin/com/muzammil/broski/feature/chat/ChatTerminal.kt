package com.muzammil.broski.feature.chat

import android.util.Log
import androidx.annotation.StringRes
import com.muzammil.broski.R
import com.muzammil.broski.app.MuxTerminalRoute
import com.muzammil.broski.app.WaitingMessage
import com.muzammil.broski.feature.workspace.WorkspaceFailure
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import uniffi.broski_contract.SessionRef
import uniffi.broski_core.ClientException
import uniffi.broski_core.Machine
import uniffi.broski_core.MuxSnapshot
import uniffi.broski_core.MuxWorkspace
import uniffi.broski_core.muxFeatureHandoff
import uniffi.broski_mux_proto.MuxAttachMode
import uniffi.broski_mux_proto.MuxErrorKind
import uniffi.broski_mux_proto.MuxSendGate

/** The Mac terminal whose program runs the chat's conversation, and the folder it runs in. */
data class LiveTerminal(val id: String, val cwd: String?)

/**
 * The chat's side of the Mac's terminals, followed while the chat is open: the terminal whose program
 * runs the conversation (Open Live Terminal, and where a message goes while there is one), whether the
 * Mac continues a conversation in a terminal, and doing so. Nothing is answered for the person: a
 * message the terminal does not take opens the terminal with it waiting in the prompt bar.
 */
class ChatTerminal(
    private val machine: Machine,
    private val machineId: String,
    private val session: () -> SessionRef,
    private val scope: CoroutineScope,
    private val events: MutableSharedFlow<ChatEvent>,
) {
    private val mutableLive = MutableStateFlow<LiveTerminal?>(null)
    private val mutableOffersHandoff = MutableStateFlow(false)
    private val mutableMoving = MutableStateFlow(false)

    val live: StateFlow<LiveTerminal?> = mutableLive.asStateFlow()

    /** The Mac can continue a conversation in a new terminal. */
    val offersHandoff: StateFlow<Boolean> = mutableOffersHandoff.asStateFlow()

    /** The conversation is on its way to a terminal. */
    val moving: StateFlow<Boolean> = mutableMoving.asStateFlow()

    init {
        scope.launch { follow() }
    }

    /**
     * The person's message, pasted into the live terminal with Enter only while its agent is idle;
     * `true` once it left the chat, into the terminal or into its screen's prompt bar.
     */
    suspend fun send(text: String): Boolean {
        val terminal = live.value ?: return false
        return when (val delivery = sendInto(terminal.id, text)) {
            Delivery.Sent -> true
            is Delivery.Waiting -> {
                val waiting = WaitingMessage(text, delivery.why)
                events.emit(ChatEvent.OpenTerminal(MuxTerminalRoute(machineId, terminal.id, terminal.cwd, waiting = waiting)))
                true
            }
            Delivery.Failed -> false
        }
    }

    /** Moves the conversation from the bridge into a new terminal on the Mac, then opens it. */
    fun continueInTerminal(cwd: String?) {
        if (!mutableMoving.compareAndSet(expect = false, update = true)) return
        scope.launch {
            val current = session()
            val event = try {
                val terminal = onWorkspace { it.handoff(current.backend, current.sessionId, null) }
                ChatEvent.OpenTerminal(MuxTerminalRoute(machineId, terminal, cwd, lead = true))
            } catch (error: ClientException) {
                handoffRefusal(error)
            } finally {
                mutableMoving.value = false
            }
            events.emit(event)
        }
    }

    /**
     * Sends through a view that only observes, so nothing is sized or typed beyond the one paste. The
     * facade sends only through a view, whose attach also starts the terminal's stream; it is let go at once.
     */
    private suspend fun sendInto(terminal: String, text: String): Delivery {
        val view = try {
            machine.attachTerminal(terminal, MuxAttachMode.OBSERVE, OBSERVED_COLS, OBSERVED_ROWS, 0u, 0u)
        } catch (error: ClientException) {
            events.emit(ChatEvent.TerminalFailed(WorkspaceFailure.of(error)))
            return Delivery.Failed
        }
        return try {
            view.send(text, true, MuxSendGate.REQUIRE_IDLE)
            Delivery.Sent
        } catch (error: ClientException) {
            waitingWhy(error)?.let { return Delivery.Waiting(it) }
            events.emit(ChatEvent.TerminalFailed(WorkspaceFailure.of(error)))
            Delivery.Failed
        } finally {
            view.detach()
            view.close()
        }
    }

    private sealed interface Delivery {
        data object Sent : Delivery

        /** Not now: the terminal's own screen can send it once [why] passes. */
        data class Waiting(val why: WaitingMessage.Why) : Delivery

        data object Failed : Delivery
    }

    private suspend fun follow() {
        val workspace = try {
            machine.watchTerminals()
        } catch (error: ClientException) {
            Log.i(TAG, "the terminals of $machineId cannot be followed", error)
            return
        }
        try {
            var snapshot: MuxSnapshot? = workspace.snapshot()
            while (snapshot != null) {
                val live = machine.liveTerminal(session())
                mutableLive.value = live?.let { id -> LiveTerminal(id, snapshot.terminals.firstOrNull { it.id == id }?.cwd) }
                mutableOffersHandoff.value = muxFeatureHandoff() in workspace.features()
                snapshot = workspace.nextChange()
            }
        } finally {
            workspace.stop()
            workspace.close()
        }
    }

    private suspend fun <T> onWorkspace(call: suspend (MuxWorkspace) -> T): T {
        val workspace = machine.watchTerminals()
        return try {
            call(workspace)
        } finally {
            workspace.stop()
            workspace.close()
        }
    }

    private companion object {
        const val TAG = "ChatTerminal"

        /** An observing view never sizes the terminal: its grid is a placeholder. */
        const val OBSERVED_COLS: UShort = 80u
        const val OBSERVED_ROWS: UShort = 24u
    }
}

/** Why a terminal would not take a chat's message now, when its own screen can send it later; `null` for a failure it cannot help with. */
fun waitingWhy(error: ClientException): WaitingMessage.Why? = when ((error as? ClientException.Mux)?.kind) {
    MuxErrorKind.AGENT_BUSY -> WaitingMessage.Why.AgentBusy
    MuxErrorKind.AGENT_BLOCKED -> WaitingMessage.Why.AgentAsking
    MuxErrorKind.HUMAN_TYPING -> WaitingMessage.Why.SomeoneTyping
    MuxErrorKind.UNSUPPORTED -> WaitingMessage.Why.NoIdleCheck
    else -> null
}

/** Why the Mac did not continue the conversation in a terminal, in plain words. */
fun handoffRefusal(error: ClientException): ChatEvent {
    @StringRes val words = when ((error as? ClientException.Mux)?.kind) {
        MuxErrorKind.AGENT_BUSY -> R.string.chat_handoff_busy
        MuxErrorKind.NOT_FOUND -> R.string.chat_handoff_not_found
        MuxErrorKind.UNSUPPORTED -> R.string.chat_handoff_unsupported
        MuxErrorKind.PROVIDER_OFFLINE -> R.string.chat_handoff_offline
        MuxErrorKind.CAPACITY -> R.string.chat_handoff_capacity
        else -> return ChatEvent.TerminalFailed(WorkspaceFailure.of(error))
    }
    return ChatEvent.TerminalRefused(words)
}
