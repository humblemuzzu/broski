package com.muzammil.broski.feature.workspace.terminal

import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import uniffi.broski_core.ClientException
import uniffi.broski_core.MuxSnapshot
import uniffi.broski_core.MuxTerminalUpdate
import uniffi.broski_core.MuxTerminalView
import uniffi.broski_core.MuxWorkspace
import uniffi.broski_core.NoHandle
import uniffi.broski_mux_proto.MuxErrorKind
import uniffi.broski_mux_proto.MuxProvider
import uniffi.broski_mux_proto.MuxProviderCaps
import uniffi.broski_mux_proto.MuxProviderKind
import uniffi.broski_mux_proto.MuxProviderState
import uniffi.broski_mux_proto.MuxSendGate

/** The link's transport over a scripted terminal view and workspace, as the facade's fakes allow. */
class MuxTransportTest {
    @Test
    fun theViewsUpdatesBecomeTheScreensEventsInOrderAndItsStatusIsLeftToTheList() = runBlocking {
        val view = ScriptedView()
        val transport = MuxTransport(view, ScriptedWorkspace(caps()), TERMINAL)
        view.updates.send(MuxTerminalUpdate.Title("zsh"))
        view.updates.send(MuxTerminalUpdate.SizeControl(120u, 40u, false))
        view.updates.send(MuxTerminalUpdate.Status(null))
        view.updates.send(MuxTerminalUpdate.Reset(12u))
        view.updates.send(MuxTerminalUpdate.Output("hi".toByteArray()))
        view.updates.send(MuxTerminalUpdate.Closed("exited", 3, null))
        val events = List(5) { transport.next() }
        assertEquals(TerminalEvent.Title("zsh"), events[0])
        assertEquals(TerminalEvent.Size(120, 40, leads = false), events[1])
        assertEquals(TerminalEvent.Reset(12), events[2])
        assertEquals("hi", (events[3] as TerminalEvent.Output).data.decodeToString())
        assertEquals(TerminalEvent.Ended(TerminalState.Exited(3, signal = null, signalNumber = null)), events[4])
    }

    @Test
    fun answersGoAsAutomaticInputOnlyToAProviderThatTakesThem() = runBlocking {
        val takes = ScriptedView()
        answerOnceAttached(takes, caps(automaticInput = true))
        assertEquals(listOf("answer"), takes.automatic)

        val answersItself = ScriptedView()
        answerOnceAttached(answersItself, caps(automaticInput = false))
        assertTrue("its own server answers the program; a reply from here would reach it twice", answersItself.automatic.isEmpty())
        assertTrue(answersItself.input.isEmpty())
    }

    @Test
    fun typingWaitsForTheAttachNotForTheTitleTheWorkspaceGivesFirst() = runBlocking {
        val view = ScriptedView()
        val transport = MuxTransport(view, ScriptedWorkspace(caps()), TERMINAL)
        view.updates.send(MuxTerminalUpdate.Title("zsh"))
        transport.next()
        val typing = launch { transport.type("ls".toByteArray()) }
        yield()
        assertTrue("a keystroke before the attach has no channel to go on", view.input.isEmpty())
        view.updates.send(MuxTerminalUpdate.SizeControl(80u, 24u, false))
        transport.next()
        typing.join()
        assertEquals(listOf("ls"), view.input)
    }

    @Test
    fun aRefusedSendSaysWhyAndOneTheProviderCannotGateIsTyped() = runBlocking {
        fun refusing(kind: MuxErrorKind) = MuxTransport(ScriptedView(refusal = kind), ScriptedWorkspace(caps()), TERMINAL)
        assertEquals(SendOutcome.Refused(SendRefusal.HumanTyping), refusing(MuxErrorKind.HUMAN_TYPING).send("ls"))
        assertEquals(SendOutcome.Refused(SendRefusal.AgentBusy), refusing(MuxErrorKind.AGENT_BUSY).send("ls"))
        assertEquals(SendOutcome.Refused(SendRefusal.AgentBlocked), refusing(MuxErrorKind.AGENT_BLOCKED).send("ls"))
        assertEquals(SendOutcome.TypeIt, refusing(MuxErrorKind.UNSUPPORTED).send("ls"))

        val view = ScriptedView()
        assertEquals(SendOutcome.Sent, MuxTransport(view, ScriptedWorkspace(caps()), TERMINAL).send("ls"))
        assertEquals("the person at the Mac is never typed over", listOf("ls" to MuxSendGate.RESPECT_HUMAN), view.sent)
        assertEquals(SendOutcome.TypeIt, MuxTransport(ScriptedView(), ScriptedWorkspace(caps(atomicSend = false)), TERMINAL).send("ls"))
    }

    @Test
    fun aViewAttachingAgainAndATerminalTheMacCannotStreamAreSaid() = runBlocking {
        val view = ScriptedView()
        val transport = MuxTransport(view, ScriptedWorkspace(caps()), TERMINAL)
        view.updates.send(MuxTerminalUpdate.Reattaching)
        view.updates.send(MuxTerminalUpdate.Closed("unsupported", null, null))
        assertEquals(TerminalEvent.Reattaching, transport.next())
        assertEquals(TerminalEvent.Ended(TerminalState.Unsupported), transport.next())
    }

    @Test
    fun whatTheViewCannotCarryIsRefusedNeverDroppedUnseen() = runBlocking {
        val view = ScriptedView(detached = true)
        val transport = MuxTransport(view, ScriptedWorkspace(caps()), TERMINAL)
        view.updates.send(MuxTerminalUpdate.SizeControl(80u, 24u, false))
        transport.next()
        assertEquals("a keystroke with no channel to go on", SendRefusal.Reconnecting, transport.type("ls".toByteArray()))
        assertNotNull("a claim the Mac did not take", transport.claim(true))
        assertFalse("a stop the provider did not make leaves Ctrl+C to the screen", transport.interrupt())
    }

    @Test
    fun theSizeGoesBackOnlyWhereTheProviderReleasesIt() {
        assertTrue(MuxTransport(ScriptedView(), ScriptedWorkspace(caps(sizeRelease = true)), TERMINAL).givesSizeBack)
        assertFalse(MuxTransport(ScriptedView(), ScriptedWorkspace(caps(sizeRelease = false)), TERMINAL).givesSizeBack)
    }

    /** An answer waits for the attach, which the view's first update says is done. */
    private suspend fun answerOnceAttached(view: ScriptedView, caps: MuxProviderCaps) {
        val transport = MuxTransport(view, ScriptedWorkspace(caps), TERMINAL)
        view.updates.send(MuxTerminalUpdate.SizeControl(80u, 24u, false))
        transport.next()
        transport.answer("answer".toByteArray())
    }

    /** [detached] views have no channel: their frames and requests fail as the core's do while it attaches again. */
    private class ScriptedView(private val refusal: MuxErrorKind? = null, private val detached: Boolean = false) : MuxTerminalView(NoHandle) {
        val updates = Channel<MuxTerminalUpdate>(Channel.UNLIMITED)
        val input = mutableListOf<String>()
        val automatic = mutableListOf<String>()
        val sent = mutableListOf<Pair<String, MuxSendGate>>()

        override suspend fun nextUpdate(): MuxTerminalUpdate? = updates.receiveCatching().getOrNull()

        override fun sendInput(data: ByteArray) {
            if (detached) throw ClientException.InvalidRequest("the terminal is not attached")
            input += data.decodeToString()
        }

        override suspend fun claim(take: Boolean) {
            if (detached) throw ClientException.InvalidRequest("the terminal is not attached")
        }

        override suspend fun interrupt() {
            if (detached) throw ClientException.Mux(MuxErrorKind.PROVIDER_OFFLINE, "offline")
        }

        override fun sendAutomaticInput(data: ByteArray) {
            automatic += data.decodeToString()
        }

        override suspend fun send(text: String, submit: Boolean, gate: MuxSendGate) {
            refusal?.let { throw ClientException.Mux(it, "refused") }
            sent += text to gate
        }
    }

    private class ScriptedWorkspace(private val caps: MuxProviderCaps) : MuxWorkspace(NoHandle) {
        override fun snapshot() = MuxSnapshot(
            live = true,
            providers = listOf(MuxProvider(PROVIDER, MuxProviderKind.BROSKI, "Broski", MuxProviderState.CONNECTED, null, true, caps)),
            groups = emptyList(),
            terminals = emptyList(),
            previews = emptyList(),
        )

        override suspend fun nextChange(): MuxSnapshot? = null

        override fun features(): List<String> = emptyList()
    }

    private companion object {
        const val PROVIDER = "broski"
        const val TERMINAL = "$PROVIDER/1"

        fun caps(automaticInput: Boolean = true, atomicSend: Boolean = true, sizeRelease: Boolean = true) = MuxProviderCaps(
            passiveAttach = true,
            sizeControl = true,
            sizeRelease = sizeRelease,
            automaticInput = automaticInput,
            atomicSend = atomicSend,
            undoClose = false,
            nativeUpload = false,
            status = false,
            groups = false,
            create = true,
            readScreen = false,
            clipboard = true,
        )
    }
}
