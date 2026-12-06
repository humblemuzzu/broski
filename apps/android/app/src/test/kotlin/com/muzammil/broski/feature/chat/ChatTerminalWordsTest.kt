package com.muzammil.broski.feature.chat

import com.muzammil.broski.R
import com.muzammil.broski.app.WaitingMessage
import com.muzammil.broski.feature.workspace.WorkspaceFailure
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import uniffi.broski_core.ClientException
import uniffi.broski_mux_proto.MuxErrorKind

/** What the chat makes of the Mac's refusals about its terminals: a handoff's words, and why a message waits in the terminal. */
class ChatTerminalWordsTest {
    private fun mux(kind: MuxErrorKind) = ClientException.Mux(kind, "the hub's words")

    @Test
    fun everyRefusalOfAHandoffHasItsOwnSentence() {
        assertEquals(ChatEvent.TerminalRefused(R.string.chat_handoff_busy), handoffRefusal(mux(MuxErrorKind.AGENT_BUSY)))
        assertEquals(ChatEvent.TerminalRefused(R.string.chat_handoff_not_found), handoffRefusal(mux(MuxErrorKind.NOT_FOUND)))
        assertEquals(ChatEvent.TerminalRefused(R.string.chat_handoff_unsupported), handoffRefusal(mux(MuxErrorKind.UNSUPPORTED)))
        assertEquals(ChatEvent.TerminalRefused(R.string.chat_handoff_offline), handoffRefusal(mux(MuxErrorKind.PROVIDER_OFFLINE)))
        assertEquals(ChatEvent.TerminalRefused(R.string.chat_handoff_capacity), handoffRefusal(mux(MuxErrorKind.CAPACITY)))
        assertEquals(ChatEvent.TerminalFailed(WorkspaceFailure(WorkspaceFailure.Reason.Timeout, null)), handoffRefusal(ClientException.Timeout()))
    }

    @Test
    fun aMessageWaitsInTheTerminalOnlyForWhatItsOwnScreenCanSendPast() {
        assertEquals(WaitingMessage.Why.AgentBusy, waitingWhy(mux(MuxErrorKind.AGENT_BUSY)))
        assertEquals(WaitingMessage.Why.AgentAsking, waitingWhy(mux(MuxErrorKind.AGENT_BLOCKED)))
        assertEquals(WaitingMessage.Why.SomeoneTyping, waitingWhy(mux(MuxErrorKind.HUMAN_TYPING)))
        assertEquals("a provider with no idle gate", WaitingMessage.Why.NoIdleCheck, waitingWhy(mux(MuxErrorKind.UNSUPPORTED)))
        assertNull("a terminal gone is no reason to open it", waitingWhy(mux(MuxErrorKind.NOT_FOUND)))
        assertNull("the link's failure keeps the draft in the chat", waitingWhy(ClientException.Timeout()))
    }
}
