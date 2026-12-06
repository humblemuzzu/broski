package com.muzammil.broski.feature.workspace.terminal

import com.muzammil.broski.feature.workspace.WorkspaceFailure

/**
 * What a terminal screen talks to, whoever carries its bytes: the bridge's terminals over the
 * contract ([ContractTransport]) or the Mac's own over the link ([MuxTransport]).
 */
interface TerminalTransport {
    /** The terminal starts at the size another screen sets, until this phone takes it. */
    val sharesSize: Boolean

    suspend fun run()

    /** `null` once nothing more comes. */
    suspend fun next(): TerminalEvent?

    suspend fun type(bytes: ByteArray)

    /** The emulator's answers to the program's queries: never typing, never a claim. */
    suspend fun answer(bytes: ByteArray)

    suspend fun resize(size: TerminalSize)

    fun focus(focused: Boolean)

    suspend fun claim(take: Boolean)

    suspend fun send(text: String): SendOutcome

    /** `false` when the transport has no stop of its own and Ctrl+C is the way. */
    suspend fun interrupt(): Boolean

    fun close()
}

sealed interface TerminalEvent {
    class Output(val data: ByteArray) : TerminalEvent

    /** Its first [historyBytes] bytes of output were printed before this phone was there: nobody answers them. */
    data class Reset(val historyBytes: Int) : TerminalEvent

    data class Size(val cols: Int, val rows: Int, val leads: Boolean) : TerminalEvent

    data class Title(val title: String) : TerminalEvent

    data class Ended(val state: TerminalState) : TerminalEvent
}

sealed interface SendOutcome {
    data object Sent : SendOutcome

    /** No one-step send here: the screen types it, as the keyboard would. */
    data object TypeIt : SendOutcome

    data class Refused(val refusal: SendRefusal) : SendOutcome
}

sealed interface SendRefusal {
    data object HumanTyping : SendRefusal

    data object AgentBusy : SendRefusal

    data object AgentBlocked : SendRefusal

    data class Failed(val failure: WorkspaceFailure) : SendRefusal
}
