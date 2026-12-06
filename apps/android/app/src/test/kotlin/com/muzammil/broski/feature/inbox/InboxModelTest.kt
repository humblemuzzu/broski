package com.muzammil.broski.feature.inbox

import com.muzammil.broski.core.BackendIds
import com.muzammil.broski.core.InboxFilter
import com.muzammil.broski.core.MachineHealth
import com.muzammil.broski.core.MachineState
import com.muzammil.broski.core.SessionKey
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import uniffi.broski_contract.SessionRef
import uniffi.broski_mux_proto.MuxStatus
import uniffi.broski_mux_proto.MuxStatusState
import uniffi.broski_core.InboxRow
import uniffi.broski_core.InboxState
import uniffi.broski_core.LinkRoute
import uniffi.broski_core.TerminalRow
import uniffi.broski_core.WaitReason

class InboxModelTest {
    private fun row(id: String, state: InboxState, updatedAt: Long, machine: String = "m-1") = InboxRow(
        machineId = machine,
        machineName = if (machine == "m-1") "MacBook" else "Studio",
        session = SessionRef(if (id.startsWith("cc")) BackendIds.CLAUDE_CODE else BackendIds.PI, id),
        title = "Session $id",
        cwd = "/Users/me/src/broski",
        state = state,
        updatedAt = updatedAt,
        runStartedAt = null,
        ask = if (state == InboxState.NEEDS_YOU) "Allow Bash command?" else null,
        command = if (state == InboxState.NEEDS_YOU) "npm test" else null,
        pending = null,
        cached = false,
    )

    private fun machine(id: String, health: MachineHealth) =
        MachineState(id, if (id == "m-1") "MacBook" else "Studio", "macos", 0, health, null, null)

    /** The core's order: by state, then newest first within each. */
    private val rows = listOf(
        row("cc-ask", InboxState.NEEDS_YOU, 900),
        row("pi-run", InboxState.WORKING, 800, machine = "m-2"),
        row("cc-run", InboxState.WORKING, 700),
        row("pi-new", InboxState.DONE, 600),
        row("cc-old", InboxState.IDLE, 500),
        row("pi-older", InboxState.IDLE, 400, machine = "m-2"),
    )

    private val machines = listOf(
        machine("m-1", MachineHealth.Online(LinkRoute.LAN)),
        machine("m-2", MachineHealth.Waiting(WaitReason.MACHINE_OFFLINE)),
    )

    private fun state(
        rows: List<InboxRow> = this.rows,
        machines: List<MachineState> = this.machines,
        filter: InboxFilter = InboxFilter(),
        query: String = "",
        marks: SessionMarks = SessionMarks(),
        terminals: List<TerminalRow> = emptyList(),
    ) = inboxUiState(rows, terminals, machines, filter, query, refreshing = false, marks = marks)

    private fun InboxSection.ids(): List<String> = items.map { item ->
        when (item) {
            is InboxItem.Session -> item.row.session.sessionId
            is InboxItem.Terminal -> item.row.terminal
        }
    }

    private fun InboxUiState.ids(): List<String> = sections.flatMap { it.ids() }

    @Test
    fun rowsFallIntoSectionsInStateOrderKeepingTheCoresOrderWithinEach() {
        val state = state()
        assertEquals(
            listOf(InboxGroup.NEEDS_YOU, InboxGroup.WORKING, InboxGroup.DONE, InboxGroup.IDLE),
            state.sections.map { it.group },
        )
        assertEquals(listOf("pi-run", "cc-run"), state.sections[1].ids())
        assertEquals(listOf("cc-old", "pi-older"), state.sections[3].ids())
        assertEquals(rows.map(InboxItem::Session), state.sections.flatMap { it.items })
        assertFalse(state.onlyIdle)
    }

    @Test
    fun anEmptyStateHasNoSectionAndIdleAloneSaysSo() {
        val state = state(rows.filter { it.state != InboxState.WORKING })
        assertEquals(listOf(InboxGroup.NEEDS_YOU, InboxGroup.DONE, InboxGroup.IDLE), state.sections.map { it.group })
        assertTrue(state(emptyList()).isEmpty)
        assertTrue("Idle alone opens itself", state(rows.filter { it.state == InboxState.IDLE }).onlyIdle)
    }

    @Test
    fun theWorkingFilterShowsTheWorkingSectionAloneAndNothingOnceNothingWorks() {
        val working = InboxFilter(state = InboxState.WORKING)
        assertEquals(listOf(InboxGroup.WORKING), state(filter = working).sections.map { it.group })
        assertTrue(state(rows.filter { it.state != InboxState.WORKING }, filter = working).isEmpty)
    }

    @Test
    fun theAgentMacAndFolderFiltersNarrowEverySection() {
        assertEquals(listOf("cc-ask", "cc-run", "cc-old"), state(filter = InboxFilter(backend = BackendIds.CLAUDE_CODE)).ids())
        assertEquals(listOf("pi-run", "pi-older"), state(filter = InboxFilter(machineId = "m-2")).ids())
        assertTrue("a folder nothing ran in lists nothing", state(filter = InboxFilter(folder = "/elsewhere")).isEmpty)
        assertTrue(InboxFilter(folder = "/x").isActive)
        assertFalse(InboxFilter().isActive)
    }

    @Test
    fun theSearchMatchesEveryWordInTheTitleOrTheFolderIgnoringCase() {
        assertEquals(listOf("pi-older"), state(query = "SESSION older").ids())
        assertEquals(rows.size, state(query = "broski").sections.sumOf { it.items.size })
        assertTrue(state(query = "nothing like this").isEmpty)
    }

    @Test
    fun onlyMachinesThatAreNotFineAreMentionedAndEveryMachinesHealthIsKnown() {
        val paused = machine("m-3", MachineHealth.Waiting(WaitReason.PAUSED))
        val revoked = machine("m-4", MachineHealth.Revoked)
        val state = state(machines = machines + paused + revoked)
        assertEquals(listOf("m-2", "m-4"), state.mentions.map { it.id })
        assertEquals(MachineHealth.Waiting(WaitReason.MACHINE_OFFLINE), state.health["m-2"])
        assertTrue(state.anyOnline)
        assertFalse("an empty inbox of unreachable Macs is waiting, not empty", state(emptyList(), listOf(revoked)).anyOnline)
    }

    private fun pin(vararg ids: String) = SessionMarks(pinned = rows.filter { it.session.sessionId in ids }.map { SessionKey.of(it.machineId, it.session) }.toSet())

    @Test
    fun pinnedRowsComeRightBelowNeedsYouOnceEachAndAWaitingPinnedRowStaysInNeedsYou() {
        val state = state(marks = pin("cc-ask", "cc-run", "pi-older"))
        assertEquals(
            listOf(InboxGroup.NEEDS_YOU, InboxGroup.PINNED, InboxGroup.WORKING, InboxGroup.DONE, InboxGroup.IDLE),
            state.sections.map { it.group },
        )
        val ids = state.sections.associate { section -> section.group to section.ids() }
        assertEquals(listOf("cc-ask"), ids[InboxGroup.NEEDS_YOU])
        assertEquals("in the core's order, whatever their state", listOf("cc-run", "pi-older"), ids[InboxGroup.PINNED])
        assertEquals(listOf("pi-run"), ids[InboxGroup.WORKING])
        assertEquals(listOf("cc-old"), ids[InboxGroup.IDLE])
        assertEquals("no row is listed twice", rows.size, state.sections.sumOf { it.items.size })
        assertTrue(state.pinned(rows[2]))
    }

    @Test
    fun theWorkingFilterListsEveryWorkingRowPinnedOrNot() {
        val state = state(filter = InboxFilter(state = InboxState.WORKING), marks = pin("cc-run"))
        assertEquals(listOf(InboxGroup.WORKING), state.sections.map { it.group })
        assertEquals(listOf("pi-run", "cc-run"), state.sections.single().ids())
    }

    @Test
    fun aRowOffersMarkUnreadOnceSeenMarkReadWhileDoneAndNeitherWhileItWaitsOrWorks() {
        val (ask, working, _, done, idle) = rows
        assertEquals(listOf(RowAction.Pin, RowAction.MarkUnread, RowAction.Mute), idle.actions(pinned = false, muted = false))
        assertEquals(listOf(RowAction.Unpin, RowAction.MarkRead, RowAction.Unmute), done.actions(pinned = true, muted = true))
        assertEquals(listOf(RowAction.Pin, RowAction.Mute), ask.actions(pinned = false, muted = false))
        assertEquals(listOf(RowAction.Unpin, RowAction.Mute), working.actions(pinned = true, muted = false))
    }

    private fun terminal(id: String, state: InboxState, at: Long, agent: String, machine: String = "m-1") = TerminalRow(
        machineId = machine,
        machineName = "MacBook",
        terminal = "herdr-core:default/$id",
        title = "Terminal $id",
        agent = agent,
        provider = "herdr-core:default",
        state = state,
        status = MuxStatus(
            state = when (state) {
                InboxState.NEEDS_YOU -> MuxStatusState.BLOCKED
                InboxState.WORKING -> MuxStatusState.WORKING
                InboxState.DONE -> MuxStatusState.DONE
                InboxState.IDLE -> MuxStatusState.IDLE
            },
            kind = null,
            progress = null,
            app = null,
            title = null,
            msg = null,
            atMs = at.toULong(),
        ),
        at = at,
    )

    private val terminals = listOf(
        terminal("t-ask", InboxState.NEEDS_YOU, 950, agent = "claude"),
        terminal("t-run", InboxState.WORKING, 750, agent = "pi", machine = "m-2"),
        terminal("t-done", InboxState.DONE, 100, agent = "codex"),
    )

    @Test
    fun terminalRowsJoinTheSectionTheirStatusMeansNewestFirstKeepingTheSessionsOrder() {
        val state = state(terminals = terminals, marks = pin("cc-old"))
        val ids = state.sections.associate { section -> section.group to section.ids() }
        assertEquals(listOf("herdr-core:default/t-ask", "cc-ask"), ids[InboxGroup.NEEDS_YOU])
        assertEquals("a terminal is never pinned", listOf("cc-old"), ids[InboxGroup.PINNED])
        assertEquals(listOf("pi-run", "herdr-core:default/t-run", "cc-run"), ids[InboxGroup.WORKING])
        assertEquals(listOf("pi-new", "herdr-core:default/t-done"), ids[InboxGroup.DONE])
        assertEquals("no row is lost or doubled", rows.size + terminals.size, state.sections.sumOf { it.items.size })
        assertTrue("a terminal waiting alone is not an empty inbox", !state(emptyList(), terminals = terminals.take(1)).isEmpty)
    }

    @Test
    fun filtersAndTheSearchNarrowTerminalsByTheirAgentMacAndTitleAndNoFolderHoldsOne() {
        assertEquals(
            "Claude Code's filter takes the terminal running claude",
            listOf("herdr-core:default/t-ask", "cc-ask", "cc-run", "cc-old"),
            state(terminals = terminals, filter = InboxFilter(backend = BackendIds.CLAUDE_CODE)).ids(),
        )
        assertEquals(listOf("pi-run", "herdr-core:default/t-run", "pi-older"), state(terminals = terminals, filter = InboxFilter(machineId = "m-2")).ids())
        assertEquals(listOf("cc-run"), state(terminals = terminals, filter = InboxFilter(folder = "/Users/me/src/broski", state = InboxState.WORKING, backend = BackendIds.CLAUDE_CODE)).ids())
        assertEquals(listOf("pi-run", "herdr-core:default/t-run", "cc-run"), state(terminals = terminals, filter = InboxFilter(state = InboxState.WORKING)).ids())
        assertEquals(listOf("herdr-core:default/t-done"), state(terminals = terminals, query = "codex done").ids())
    }

    @Test
    fun aSessionAMacTerminalRunsOffersItsLiveTerminalFirst() {
        val linked = rows[4].copy(liveTerminal = "tmux:default/%3")
        assertEquals(listOf(RowAction.OpenLiveTerminal, RowAction.Pin, RowAction.MarkUnread, RowAction.Mute), linked.actions(pinned = false, muted = false))
        assertEquals(listOf(RowAction.Pin, RowAction.MarkUnread, RowAction.Mute), rows[4].actions(pinned = false, muted = false))
    }
}
