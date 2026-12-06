package com.muzammil.broski.feature.workspace

import com.muzammil.broski.app.MuxTerminalRoute
import com.muzammil.broski.feature.workspace.files.FileContent
import com.muzammil.broski.feature.workspace.files.FolderTerminal
import com.muzammil.broski.feature.workspace.files.terminalsWithin
import com.muzammil.broski.feature.workspace.git.letter
import java.util.Base64
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import uniffi.broski_contract.FileEncoding
import uniffi.broski_contract.FileRead
import uniffi.broski_contract.GitChange
import uniffi.broski_contract.ProtocolErrorCode
import uniffi.broski_contract.Rejection
import uniffi.broski_contract.RejectionCode
import uniffi.broski_core.ClientException
import uniffi.broski_core.SendFailure

/** What the workspace screens make of the contract's answers before they draw anything. */
class WorkspaceShapesTest {
    @Test
    fun textIsShownByLineWithTabsAtFourColumnsAndNoLineForTheFinalNewline() {
        val read = FileRead("/repo/main.rs", FileEncoding.UTF8, "fn main() {\r\n\tlet x\t= 1;\n}\n", 0, 27, 27, false)
        val content = FileContent.of(read) as FileContent.Text
        assertEquals(listOf("fn main() {", "    let x   = 1;", "}"), content.lines)
        assertFalse(content.truncated)
    }

    @Test
    fun aCutReadSaysHowMuchOfTheFileItShows() {
        val bytes = byteArrayOf(0, 1, 2, 3)
        val read = FileRead("/repo/a.bin", FileEncoding.BASE64, Base64.getEncoder().encodeToString(bytes), 0, 4, 9_000_000, true)
        val content = FileContent.of(read) as FileContent.Bytes
        assertArrayEquals(bytes, content.bytes)
        assertTrue(content.truncated)
        assertEquals(4L to 9_000_000L, content.shown to content.size)
    }

    @Test
    fun everyRejectionHasAReasonAndGitsRefusalKeepsItsWords() {
        val expected = mapOf(
            RejectionCode.FORBIDDEN to WorkspaceFailure.Reason.Forbidden,
            RejectionCode.NOT_FOUND to WorkspaceFailure.Reason.NotFound,
            RejectionCode.INVALID_INPUT to WorkspaceFailure.Reason.Refused,
            RejectionCode.UNSUPPORTED to WorkspaceFailure.Reason.Unsupported,
            RejectionCode.BACKEND_ERROR to WorkspaceFailure.Reason.MachineError,
            RejectionCode.CLOSED to WorkspaceFailure.Reason.MachineError,
            RejectionCode.BUSY to WorkspaceFailure.Reason.MachineError,
        )
        expected.forEach { (code, reason) -> assertEquals(code.name, reason, WorkspaceFailure.of(Rejection(code, "words")).reason) }
        val refused = WorkspaceFailure.of(Rejection(RejectionCode.INVALID_INPUT, "nothing to commit, working tree clean"))
        assertEquals(null, refused.extra)
        assertEquals("git timed out", WorkspaceFailure.of(Rejection(RejectionCode.BACKEND_ERROR, "git timed out")).extra)
    }

    @Test
    fun aLinkThatFailsUnderARequestIsSaidAsTheConnection() {
        assertEquals(WorkspaceFailure.Reason.Timeout, WorkspaceFailure.of(ClientException.Timeout()).reason)
        assertEquals(WorkspaceFailure.Reason.Offline, WorkspaceFailure.of(ClientException.LinkReset()).reason)
        assertEquals(WorkspaceFailure.Reason.Offline, WorkspaceFailure.of(ClientException.NotSent(SendFailure.CLOSED)).reason)
        assertEquals(WorkspaceFailure.Reason.TooMany, WorkspaceFailure.of(ClientException.Refused(ProtocolErrorCode.RATE_LIMITED, "slow down")).reason)
        assertEquals(WorkspaceFailure.Reason.MachineError, WorkspaceFailure.of(ClientException.Refused(ProtocolErrorCode.INTERNAL, "x")).reason)
        val pastABound = WorkspaceFailure.of(ClientException.InvalidRequest("a file is at most 25 MiB"))
        assertEquals("a refusal on the phone is no update to make", WorkspaceFailure.Reason.TurnedAway, pastABound.reason)
        assertEquals("a file is at most 25 MiB", pastABound.detail)
    }

    @Test
    fun aFolderListsTheTerminalsOpenedInItOrBelowInTheOrderGiven() {
        fun terminal(id: String, cwd: String) = FolderTerminal(id, cwd, ended = null, cols = 80, rows = 24, route = MuxTerminalRoute("m", id, cwd))
        val all = listOf(terminal("top", "/"), terminal("below", "/w/src"), terminal("beside", "/work"), terminal("here", "/w"))
        assertEquals(listOf("below", "here"), terminalsWithin(listOf("/w"), all).map { it.id })
        assertEquals(listOf("top", "below", "beside", "here"), terminalsWithin(listOf("/"), all).map { it.id })
        assertEquals("a folder reached through a link finds them by its real path", listOf("beside"), terminalsWithin(listOf("/link", "/work"), all).map { it.id })
    }

    @Test
    fun pathsAreJoinedAndShortenedAsTheBridgeSpellsThem() {
        assertEquals("/a/b", childPath("/a", "b"))
        assertEquals("/b", childPath("/", "b"))
        assertEquals("b", lastComponent("/a/b/"))
        assertEquals("/", lastComponent("/"))
        assertEquals("/a", parentPath("/a/b"))
        assertEquals("~/code", shortPath("/Users/me/code", "/Users/me"))
        assertEquals("/Users/meet", shortPath("/Users/meet", "/Users/me"))
    }

    @Test
    fun aChangeIsMarkedWithTheLetterGitPrintsAndAConflictWithU() {
        assertEquals(
            listOf("?", "A", "M", "D", "R", "C", "T", "U"),
            listOf(null, GitChange.ADDED, GitChange.MODIFIED, GitChange.DELETED, GitChange.RENAMED, GitChange.COPIED, GitChange.TYPE_CHANGED, GitChange.CONFLICTED)
                .map(::letter),
        )
    }
}
