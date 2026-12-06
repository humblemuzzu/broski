package com.muzammil.broski.feature.workspace.terminal

import com.muzammil.broski.feature.workspace.Answer
import com.muzammil.broski.feature.workspace.WorkspaceFailure
import java.io.IOException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import uniffi.broski_core.muxQuotedPath
import uniffi.broski_mux_proto.MuxUploaded

/** Files into a terminal and copies to and from the Mac, over a scripted transport and the core's own quoting. */
class TerminalExchangeTest {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    @After
    fun tearDown() = scope.cancel()

    @Test
    fun aLandedFilesPathGoesIntoTheDraftAsOneShellWord() = runBlocking {
        val exchange = TerminalExchange(ScriptedTransport(sharesSize = true, uploaded = landed("/Users/me/up loads/it's.png")), scope)
        exchange.upload(file("it's.png"))
        val end = withTimeout(TIMEOUT_MS) { exchange.uploadEnds.first() } as UploadEnd.Landed
        assertEquals("""'/Users/me/up loads/it'\''s.png'""", end.word)
        assertEquals("cat ${end.word} ", withWord("cat", end.word))
        assertEquals("cat ${end.word} ", withWord("cat ", end.word))
        assertEquals("${end.word} ", withWord("", end.word))
        assertEquals("a plain path stays as it is", "/tmp/a.txt", muxQuotedPath("/tmp/a.txt"))
    }

    @Test
    fun aPathTheTerminalsAppTypedItselfIsNotInsertedAgain() = runBlocking {
        val exchange = TerminalExchange(ScriptedTransport(sharesSize = true, uploaded = Answer.Done(MuxUploaded("a.txt", pasted = true))), scope)
        exchange.upload(file("a.txt"))
        assertEquals(UploadEnd.Typed("a.txt"), withTimeout(TIMEOUT_MS) { exchange.uploadEnds.first() })
    }

    @Test
    fun aFileTooLargeOrUnreadableNeverLeavesThePhoneAndARefusalIsSaid() = runBlocking {
        val transport = ScriptedTransport(sharesSize = true, uploaded = Answer.Failed(WorkspaceFailure(WorkspaceFailure.Reason.ProviderOffline, null)))
        val exchange = TerminalExchange(transport, scope)
        exchange.upload { PickedFile("big.mov", null) }
        assertEquals(UploadEnd.TooLarge("big.mov"), withTimeout(TIMEOUT_MS) { exchange.uploadEnds.first() })
        exchange.upload { throw IOException("gone") }
        assertEquals(UploadEnd.Unreadable, withTimeout(TIMEOUT_MS) { exchange.uploadEnds.first() })
        assertTrue(transport.uploads.isEmpty())

        exchange.upload(file("a.txt"))
        val refused = withTimeout(TIMEOUT_MS) { exchange.uploadEnds.first() }
        assertEquals(UploadEnd.Refused("a.txt", WorkspaceFailure(WorkspaceFailure.Reason.ProviderOffline, null)), refused)
    }

    @Test
    fun oneFileGoesAtATimeShowingHowMuchWentAndCancelGivesItUpOnTheMacSayingCancelled() = runBlocking {
        val gate = CompletableDeferred<Unit>()
        val transport = ScriptedTransport(sharesSize = true, uploadGate = gate)
        val exchange = TerminalExchange(transport, scope)
        exchange.upload(file("first.txt"))
        val going = withTimeout(TIMEOUT_MS) { exchange.uploading.first { it?.sent == 1f / 3 } }
        assertEquals("first.txt", going?.name)
        exchange.upload(file("second.txt"))
        exchange.cancelUpload()
        assertEquals(going?.copy(cancelled = true), exchange.uploading.value)
        assertTrue("Cancel reaches the core's upload, which gives it up on the Mac", transport.begun.single().cancelled)
        withTimeout(TIMEOUT_MS) { exchange.uploading.first { it == null } }
        assertEquals(listOf("first.txt" to 3), transport.uploads)
        assertNull("a cancel is the person's own: nothing more to say", withTimeoutOrNull(SETTLE_MS) { exchange.uploadEnds.first() })

        gate.complete(Unit)
        exchange.upload(file("third.txt"))
        assertTrue(withTimeout(TIMEOUT_MS) { exchange.uploadEnds.first() } is UploadEnd.Landed)
    }

    @Test
    fun aMacCopyIsOfferedUntilTakenOrLetGoTheNewestReplacingTheOlder() {
        val exchange = TerminalExchange(ScriptedTransport(sharesSize = true), scope)
        exchange.copied("first")
        exchange.copied("second")
        assertEquals("second", exchange.offer.value)
        assertEquals("second", exchange.takeOffer())
        assertNull("taken, it is offered no more", exchange.offer.value)
        assertNull(exchange.takeOffer())
        exchange.copied("third")
        exchange.dismissOffer()
        assertNull(exchange.offer.value)
    }

    @Test
    fun onlyTextThePasteboardTakesIsSentToTheMac() = runBlocking {
        val transport = ScriptedTransport(sharesSize = true)
        val exchange = TerminalExchange(transport, scope)
        assertEquals(MacCopy.Empty, exchange.copyToMac(""))
        assertEquals(MacCopy.TooLong, exchange.copyToMac("é".repeat(TerminalExchange.MAX_COPY_BYTES / 2 + 1)))
        assertTrue(transport.copies.isEmpty())
        assertEquals(MacCopy.Sent, exchange.copyToMac("hello"))
        assertEquals(listOf("hello"), transport.copies)

        val refused = WorkspaceFailure(WorkspaceFailure.Reason.Unsupported, null)
        assertEquals(MacCopy.Failed(refused), TerminalExchange(ScriptedTransport(sharesSize = true, copyFailure = refused), scope).copyToMac("hi"))
    }

    private fun file(name: String) = UploadSource { PickedFile(name, "abc".toByteArray()) }

    private fun landed(path: String): Answer<MuxUploaded> = Answer.Done(MuxUploaded(path, pasted = false))

    private companion object {
        const val TIMEOUT_MS = 5_000L
        const val SETTLE_MS = 300L
    }
}
