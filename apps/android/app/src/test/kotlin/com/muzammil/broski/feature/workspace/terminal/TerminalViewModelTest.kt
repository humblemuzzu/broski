package com.muzammil.broski.feature.workspace.terminal

import com.muzammil.broski.feature.workspace.WorkspaceFailure
import com.muzammil.broski.terminal.VtTerminal
import java.util.Collections
import java.util.concurrent.Executors
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/** The terminal screen's model over a scripted transport and the real emulator (the host build of libghostty-vt). */
@OptIn(ExperimentalCoroutinesApi::class)
class TerminalViewModelTest {
    private lateinit var main: ExecutorCoroutineDispatcher

    @Before
    fun setUp() {
        main = Executors.newSingleThreadExecutor().asCoroutineDispatcher()
        Dispatchers.setMain(main)
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
        main.close()
    }

    @Test
    fun aQueryInTheHistoryAResetAnnouncesIsNeverAnsweredAndOneAfterItIs() = runBlocking {
        val transport = ScriptedTransport(sharesSize = true)
        TerminalViewModel { transport }
        val history = "printed long ago $DA1".toByteArray()
        transport.events.send(TerminalEvent.Reset(historyBytes = history.size))
        transport.events.send(TerminalEvent.Output(history + "live $DA1".toByteArray()))
        val answered = withTimeout(TIMEOUT_MS) {
            while (transport.answers.isEmpty()) delay(10)
            delay(SETTLE_MS)
            transport.answers.reduce(ByteArray::plus)
        }
        assertEquals("only the live query is answered", oneAnswer().decodeToString(), answered.decodeToString())
        assertTrue("an answer is never typing", transport.typed.isEmpty())
    }

    @Test
    fun theMacsGridHoldsWhileItLeadsAndThePhonesOnceItLeads() = runBlocking {
        val transport = ScriptedTransport(sharesSize = true)
        val terminal = TerminalViewModel { transport }
        terminal.resize(TerminalSize(50, 20, 9, 18))
        transport.events.send(TerminalEvent.Size(120, 40, leads = false))
        withTimeout(TIMEOUT_MS) { terminal.screen.first { it.cols == 120 && it.rows == 40 } }
        assertEquals(Sizing.Watching(120, 40), terminal.sizing.value)

        terminal.resize(TerminalSize(60, 30, 9, 18))
        delay(SETTLE_MS)
        assertEquals("the phone's grid is neither drawn nor told while the Mac leads", 120, terminal.screen.value.cols)
        assertFalse(TerminalSize(60, 30, 9, 18) in transport.resizes)

        transport.events.send(TerminalEvent.Size(60, 30, leads = true))
        withTimeout(TIMEOUT_MS) { terminal.screen.first { it.cols == 60 && it.rows == 30 } }
        assertEquals(Sizing.Phone, terminal.sizing.value)
    }

    @Test
    fun onceTheMacTakesTheSizeBackAPhoneResizeStaysOnThePhoneUntilItTypes() = runBlocking {
        val transport = ScriptedTransport(sharesSize = true)
        val terminal = TerminalViewModel { transport }
        terminal.resize(TerminalSize(60, 30, 9, 18))
        transport.events.send(TerminalEvent.Size(60, 30, leads = true))
        withTimeout(TIMEOUT_MS) { while (TerminalSize(60, 30, 9, 18) !in transport.resizes) delay(10) }

        transport.events.send(TerminalEvent.Size(120, 40, leads = false))
        withTimeout(TIMEOUT_MS) { terminal.sizeReturns.first { it == 1 } }
        val sent = transport.resizes.size
        terminal.resize(TerminalSize(60, 45, 9, 18))
        terminal.focus(false)
        delay(SETTLE_MS)
        assertEquals("the keyboard going down sends no resize, which would take the size back", sent, transport.resizes.size)
        assertTrue("nor any focus", transport.focuses.isEmpty())

        terminal.type("x")
        withTimeout(TIMEOUT_MS) { while (transport.typed.isEmpty()) delay(10) }
        assertEquals("typing takes the size at the phone's grid", TerminalSize(60, 45, 9, 18), transport.resizes.last())
    }

    @Test
    fun aRefusedPromptKeepsTheDraftSaysWhyAndLeavesTheMacsSizeAlone() = runBlocking {
        val transport = ScriptedTransport(sharesSize = true, outcome = SendOutcome.Refused(SendRefusal.HumanTyping))
        val terminal = TerminalViewModel { transport }
        transport.events.send(TerminalEvent.Size(120, 40, leads = false))
        withTimeout(TIMEOUT_MS) { terminal.sizing.first { it is Sizing.Watching } }

        assertFalse("the bar keeps its draft", terminal.send("make test"))
        assertEquals(SendRefusal.HumanTyping, terminal.refusal.value)
        delay(SETTLE_MS)
        assertTrue("a refused prompt takes no size", transport.claims.isEmpty())
        assertTrue(transport.typed.isEmpty())
    }

    @Test
    fun aPromptTheMacTookTakesTheSizeAfterAndARefusedClaimIsSaid() = runBlocking {
        val failure = WorkspaceFailure(WorkspaceFailure.Reason.Offline, null)
        val transport = ScriptedTransport(sharesSize = true, claimFailure = failure)
        val terminal = TerminalViewModel { transport }
        transport.events.send(TerminalEvent.Size(120, 40, leads = false))
        withTimeout(TIMEOUT_MS) { terminal.sizing.first { it is Sizing.Watching } }

        assertTrue(terminal.send("make test"))
        withTimeout(TIMEOUT_MS) { while (transport.claims.isEmpty()) delay(10) }
        assertEquals(listOf(true), transport.claims)
        val said = withTimeout(TIMEOUT_MS) { terminal.refusal.first { it != null } }
        assertEquals(SendRefusal.Failed(failure), said)
    }

    @Test
    fun typingWhileTheTerminalAttachesAgainIsRefusedVisibly() = runBlocking {
        val transport = ScriptedTransport(sharesSize = true)
        val terminal = TerminalViewModel { transport }
        transport.events.send(TerminalEvent.Size(80, 24, leads = true))
        transport.events.send(TerminalEvent.Reattaching)
        withTimeout(TIMEOUT_MS) { terminal.state.first { it == TerminalState.Reconnecting } }

        terminal.type("ls")
        assertEquals(SendRefusal.Reconnecting, withTimeout(TIMEOUT_MS) { terminal.refusal.first { it != null } })
        assertTrue("nothing typed goes while there is no channel", transport.typed.isEmpty())

        transport.events.send(TerminalEvent.Reset(historyBytes = 0))
        withTimeout(TIMEOUT_MS) { terminal.state.first { it == TerminalState.Live } }
        terminal.type("ls")
        withTimeout(TIMEOUT_MS) { while (transport.typed.isEmpty()) delay(10) }
        assertEquals("ls", transport.typed.single().decodeToString())
    }

    @Test
    fun aStopTheProviderDoesNotMakeIsTypedAsCtrlC() = runBlocking {
        val transport = ScriptedTransport(sharesSize = false)
        val terminal = TerminalViewModel { transport }
        terminal.interrupt()
        val typed = withTimeout(TIMEOUT_MS) {
            while (transport.typed.isEmpty()) delay(10)
            transport.typed.single()
        }
        assertEquals("\u0003", typed.decodeToString())
    }

    @Test
    fun theSizeIsOfferedBackOnlyWhereTheProviderReleasesIt() {
        assertTrue(TerminalViewModel { ScriptedTransport(sharesSize = true, givesSizeBack = true) }.givesSizeBack)
        assertFalse(TerminalViewModel { ScriptedTransport(sharesSize = true, givesSizeBack = false) }.givesSizeBack)
    }

    @Test
    fun aPromptNoOneStepSendCarriesIsTypedAsAPasteAndEnter() = runBlocking {
        val transport = ScriptedTransport(sharesSize = false, outcome = SendOutcome.TypeIt)
        val terminal = TerminalViewModel { transport }

        assertTrue(terminal.send("ls"))
        val typed = withTimeout(TIMEOUT_MS) {
            while (transport.typed.isEmpty()) delay(10)
            delay(SETTLE_MS)
            transport.typed.reduce(ByteArray::plus).decodeToString()
        }
        assertEquals("ls\r", typed)
        assertTrue("a terminal the phone always sizes is never claimed", transport.claims.isEmpty())
    }

    private fun oneAnswer(): ByteArray = VtTerminal(80, 24).use { it.write(DA1.toByteArray()) }

    private class ScriptedTransport(
        override val sharesSize: Boolean,
        private val outcome: SendOutcome = SendOutcome.Sent,
        private val claimFailure: WorkspaceFailure? = null,
        override val givesSizeBack: Boolean = true,
    ) : TerminalTransport {
        val events = Channel<TerminalEvent>(Channel.UNLIMITED)
        val typed: MutableList<ByteArray> = Collections.synchronizedList(mutableListOf())
        val answers: MutableList<ByteArray> = Collections.synchronizedList(mutableListOf())
        val resizes: MutableList<TerminalSize> = Collections.synchronizedList(mutableListOf())
        val claims: MutableList<Boolean> = Collections.synchronizedList(mutableListOf())
        val focuses: MutableList<Boolean> = Collections.synchronizedList(mutableListOf())

        override suspend fun run() = Unit

        override suspend fun next(): TerminalEvent? = events.receiveCatching().getOrNull()

        override suspend fun type(bytes: ByteArray): SendRefusal? {
            typed += bytes
            return null
        }

        override suspend fun answer(bytes: ByteArray) {
            answers += bytes
        }

        override suspend fun resize(size: TerminalSize) {
            resizes += size
        }

        override fun focus(focused: Boolean) {
            focuses += focused
        }

        override suspend fun claim(take: Boolean): WorkspaceFailure? {
            claims += take
            return claimFailure
        }

        override suspend fun send(text: String) = outcome

        override suspend fun interrupt() = false

        override fun close() = events.cancel()
    }

    private companion object {
        /** Primary device attributes: the query every shell's line editor may ask. */
        const val DA1 = "\u001b[c"
        const val TIMEOUT_MS = 5_000L
        const val SETTLE_MS = 300L
    }
}
