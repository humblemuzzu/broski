import BroskiCore
import Foundation
import Testing

@testable import Broski

struct InboxTests {
    private func row(
        _ id: String, _ state: InboxState, _ updatedAt: Int64, machine: String = "m1",
        command: String? = nil, pending: PendingAsk? = nil
    ) -> InboxRow {
        InboxRow(
            machineId: machine, machineName: "Studio Mac", session: SessionRef(backend: "claude-code", sessionId: id),
            title: id, cwd: "/Users/me/broski", state: state, updatedAt: updatedAt, runStartedAt: nil,
            ask: state == .needsYou ? "Allow Bash command?" : nil, command: command, pending: pending,
            cached: false)
    }

    private func option(_ id: String, _ effect: PermissionEffect) -> PermissionOption {
        PermissionOption(
            id: id, label: id, effect: effect, scope: .once, stopsRun: false, message: .none, rule: nil)
    }

    /// Rows as the core delivers them: by state, newest first within each.
    private var rows: [InboxRow] {
        [
            row("ask", .needsYou, 900),
            row("run-new", .working, 800, machine: "m2"),
            row("run-old", .working, 100),
            row("done", .done, 700),
            row("idle-new", .idle, 600, machine: "m2"),
            row("idle-old", .idle, 50),
        ]
    }

    @Test func sectionsFollowNeedsYouWorkingDoneIdleAndKeepTheCoresOrderWithin() {
        let sections = InboxSection.group(rows)
        #expect(sections.map(\.kind) == [.state(.needsYou), .state(.working), .state(.done), .state(.idle)])
        #expect(sections.map { $0.items.map(\.name) } == [
            ["ask"], ["run-new", "run-old"], ["done"], ["idle-new", "idle-old"],
        ])
        #expect(sections.flatMap(\.items) == rows.map(InboxItem.session))
    }

    @Test func emptySectionsAreLeftOut() {
        let sections = InboxSection.group(rows.filter { $0.state != .needsYou && $0.state != .done })
        #expect(sections.map(\.kind) == [.state(.working), .state(.idle)])
        #expect(InboxSection.group([]).isEmpty)
    }

    @Test func theWorkingFilterShowsOnlyWorking() {
        let sections = InboxSection.group(rows, filter: InboxFilter(state: .working))
        #expect(sections.map(\.kind) == [.state(.working)])
        #expect(sections.first?.items.count == 2)
        #expect(InboxSection.group(rows.filter { $0.state != .working }, filter: InboxFilter(state: .working)).isEmpty)
    }

    @Test func aFilterOnAMacAnAgentOrAFolderAndASearchNarrowEverySection() {
        let onTwo = InboxSection.group(rows, filter: InboxFilter(machineId: "m2"))
        #expect(onTwo.map { $0.items.map(\.name) } == [["run-new"], ["idle-new"]])
        #expect(InboxSection.group(rows, filter: InboxFilter(backend: "pi")).isEmpty)
        #expect(InboxSection.group(rows, filter: InboxFilter(folder: "/Users/me/broski")).flatMap(\.items) == rows.map(InboxItem.session))
        #expect(InboxSection.group(rows, filter: InboxFilter(folder: "/Users/me/other")).isEmpty)
        let searched = InboxSection.group(rows, query: "IDLE broski")
        #expect(searched.flatMap(\.items).map(\.name) == ["idle-new", "idle-old"], "every word, in the title or the folder")
    }

    private func pin(_ ids: String..., machine: String = "m1") -> Set<SessionTarget> {
        Set(ids.map { SessionTarget(machineId: machine, session: SessionRef(backend: "claude-code", sessionId: $0)) })
    }

    @Test func theFolderMenuOffersTheRecentFoldersThenTheRestByNameWithTheChosenOneAmongTheRecent() {
        let many = (0..<12).map { n in
            InboxRow(
                machineId: "m1", machineName: "Studio Mac", session: SessionRef(backend: "pi", sessionId: "s\(n)"),
                title: nil, cwd: "/p/f\(String(format: "%02d", 11 - n))", state: .idle, updatedAt: Int64(1_000 - n),
                runStartedAt: nil, ask: nil, command: nil, pending: nil, cached: false)
        }
        let plain = InboxFilterMenu.folderChoices(many, chosen: nil)
        #expect(plain.recent == (4...11).reversed().map { "/p/f" + String(format: "%02d", $0) })
        #expect(plain.others == ["/p/f00", "/p/f01", "/p/f02", "/p/f03"])
        let chosen = InboxFilterMenu.folderChoices(many, chosen: "/p/f01")
        #expect(chosen.recent.first == "/p/f01" && chosen.recent.count == 9)
        #expect(chosen.others == ["/p/f00", "/p/f02", "/p/f03"])
    }

    @Test func pinnedRowsComeRightAfterNeedsYouOnceAndInTheCoresOrder() {
        let pinned = pin("idle-old", "done", "run-old").union(pin("idle-new", machine: "m2"))
        let sections = InboxSection.group(rows, pinned: pinned)
        #expect(sections.map(\.kind) == [.state(.needsYou), .pinned, .state(.working)])
        #expect(sections.map { $0.items.map(\.name) } == [
            ["ask"], ["run-old", "done", "idle-new", "idle-old"], ["run-new"],
        ])
        #expect(sections.flatMap(\.items).count == rows.count, "no row twice")
    }

    @Test func aPinnedRowThatNeedsThePersonStaysUnderNeedsYou() {
        let sections = InboxSection.group(rows, pinned: pin("ask", "idle-old"))
        #expect(sections.map(\.kind) == [.state(.needsYou), .pinned, .state(.working), .state(.done), .state(.idle)])
        #expect(sections[0].items.map(\.name) == ["ask"])
        #expect(sections[1].items.map(\.name) == ["idle-old"])
    }

    @Test func pinsLeadWhenNothingNeedsThePersonAndAPinOnAnotherMachineIsNotThisOne() {
        let calm = rows.filter { $0.state != .needsYou }
        #expect(InboxSection.group(calm, pinned: pin("done")).map(\.kind) == [.pinned, .state(.working), .state(.idle)])
        #expect(InboxSection.group(calm, pinned: pin("done", machine: "m2")) == InboxSection.group(calm))
    }

    @Test func aFilterShowsItsStateWithItsPinnedRowsInIt() {
        let sections = InboxSection.group(rows, pinned: pin("run-old"), filter: InboxFilter(state: .working))
        #expect(sections.map(\.kind) == [.state(.working)])
        #expect(sections[0].items.map(\.name) == ["run-new", "run-old"])
    }

    @Test func aRowOffersOnlyTheOptionsItsPendingAskCarries() {
        let both = PendingAsk(
            interactionId: "i1", kind: .toolPermission, allow: option("allow", .allow), deny: option("deny", .deny))
        let row = row("ask", .needsYou, 1, pending: both)
        #expect(row.quickOption(.approve)?.id == "allow")
        #expect(row.quickOption(.deny)?.id == "deny")

        let denyOnly = PendingAsk(interactionId: "i2", kind: .toolPermission, allow: nil, deny: option("deny", .deny))
        #expect(self.row("grants", .needsYou, 1, pending: denyOnly).quickOption(.approve) == nil)
        let question = PendingAsk(interactionId: "i3", kind: .questions, allow: nil, deny: nil)
        let asking = self.row("question", .needsYou, 1, pending: question)
        #expect(asking.quickOption(.approve) == nil && asking.quickOption(.deny) == nil, "opens the chat")
        let unviewed = self.row("unviewed", .needsYou, 1)
        #expect(unviewed.quickOption(.approve) == nil && unviewed.quickOption(.deny) == nil)
    }

    @Test func aNeedsYouRowSaysWhatTheAgentWantsInItsOwnWords() {
        #expect(row("a", .needsYou, 1, command: "npm test").askLine(agent: "Codex") == "Codex wants to run npm test")
        #expect(row("b", .needsYou, 1).askLine(agent: "Codex") == "Allow Bash command?")
        #expect(row("c", .working, 1, command: "npm test").askLine(agent: "Codex") == nil)
    }

    @Test func rowsOfTheSameSessionOnTwoMachinesStayApart() {
        let first = row("same", .idle, 1, machine: "m1")
        let second = row("same", .idle, 1, machine: "m2")
        #expect(first.key != second.key)
    }

    private func terminal(
        _ id: String, _ state: MuxStatusState, _ at: Int64, machine: String = "m1", agent: String? = "claude",
        message: String? = nil
    ) -> TerminalRow {
        let inbox: InboxState = switch state {
        case .blocked: .needsYou
        case .working: .working
        case .done, .error: .done
        case .idle: .idle
        }
        return TerminalRow(
            machineId: machine, machineName: "Studio Mac", terminal: id, title: "Fix \(id)", agent: agent,
            provider: "herdr-core:default", state: inbox,
            status: MuxStatus(state: state, kind: nil, progress: nil, app: nil, title: nil, msg: message, atMs: UInt64(at)), at: at)
    }

    @Test func terminalsJoinTheSessionsOfTheirStateByWhenEachChangedAndNeverThePins() {
        let terminals = [
            terminal("h/ask", .blocked, 950), terminal("h/run", .working, 500), terminal("h/err", .error, 10),
        ]
        let sections = InboxSection.group(rows, terminals: terminals, pinned: pin("done"))
        #expect(sections.map(\.kind) == [.state(.needsYou), .pinned, .state(.working), .state(.done), .state(.idle)])
        #expect(sections.map { $0.items.map(\.name) } == [
            ["h/ask", "ask"], ["done"], ["run-new", "h/run", "run-old"], ["h/err"], ["idle-new", "idle-old"],
        ], "a failed terminal is done; the pinned session alone left Done")
        #expect(InboxSection.group([], terminals: [terminal("h/run", .working, 1)]).map { $0.items.map(\.name) } == [["h/run"]])
    }

    @Test func aTerminalHasNoFolderButAMacAnAgentAStateAndWordsToSearch() {
        let terminals = [
            terminal("h/claude", .working, 500, message: "Running the tests"),
            terminal("h/pi", .working, 400, machine: "m2", agent: "pi"),
        ]
        func names(_ filter: InboxFilter, query: String = "") -> [String] {
            InboxSection.group([], terminals: terminals, filter: filter, query: query).flatMap(\.items).map(\.name)
        }
        #expect(names(InboxFilter(machineId: "m2")) == ["h/pi"])
        #expect(names(InboxFilter(backend: "claude-code")) == ["h/claude"], "claude is Claude Code")
        #expect(names(InboxFilter(backend: "antigravity")).isEmpty)
        #expect(names(InboxFilter(folder: "/Users/me/broski")).isEmpty, "a folder filter leaves out what has no folder")
        #expect(names(InboxFilter(state: .working)) == ["h/claude", "h/pi"])
        #expect(names(InboxFilter(state: .needsYou)).isEmpty)
        #expect(names(InboxFilter(), query: "tests") == ["h/claude"], "what its agent says is searched too")
    }

    @Test func aRowsLiveTerminalAndATerminalsAlertNameTheirMac() {
        var linked = row("linked", .working, 1, machine: "m2")
        linked.liveTerminal = "tmux/%3"
        #expect(linked.liveTerminalTarget == TerminalTarget(machineId: "m2", terminal: "tmux/%3"))
        #expect(row("plain", .working, 1).liveTerminalTarget == nil)
        #expect(terminal("h/t1", .blocked, 1).alertTarget == SessionTarget(machineId: "m1", session: SessionRef(backend: "terminal", sessionId: "h/t1")))
    }
}

extension InboxItem {
    /// The session's id or the terminal's.
    var name: String {
        switch self {
        case .session(let row): row.session.sessionId
        case .terminal(let row): row.terminal
        }
    }
}
