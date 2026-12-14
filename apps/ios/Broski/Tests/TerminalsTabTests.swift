import BroskiCore
import Foundation
import Testing

@testable import Broski

/// How the Terminals tab and a folder list the hub's terminals, from `MuxSnapshot` values.
@Suite
struct TerminalsTabTests {
    @Test func terminalsGoByProviderThenByGroupInTheirOrder() {
        let snapshot = MuxSnapshot(
            live: true,
            providers: [.fixture("herdr-core:default", label: "herdr"), .fixture("broski", label: "Broski")],
            groups: [
                MuxGroup(id: "herdr-core:default/s1", provider: "herdr-core:default", name: "broski", cwd: nil, parent: nil, order: 0),
                MuxGroup(id: "herdr-core:default/t2", provider: "herdr-core:default", name: "web", cwd: nil, parent: "herdr-core:default/s1", order: 1),
                MuxGroup(id: "herdr-core:default/t1", provider: "herdr-core:default", name: "api", cwd: nil, parent: "herdr-core:default/s1", order: 0),
            ],
            terminals: [
                .fixture("broski/1"),
                .fixture("herdr-core:default/b", provider: "herdr-core:default", group: "herdr-core:default/t2"),
                .fixture("herdr-core:default/a", provider: "herdr-core:default", group: "herdr-core:default/t1"),
                .fixture("herdr-core:default/c", provider: "herdr-core:default", group: "herdr-core:default/t1"),
                .fixture("broski/2", undoUntilMs: 1),
            ],
            previews: [])

        let sections = snapshot.sections

        #expect(sections.map(\.title) == ["herdr · broski › api", "herdr · broski › web", "Broski"])
        #expect(sections.map { $0.terminals.map(\.id) } == [
            ["herdr-core:default/a", "herdr-core:default/c"], ["herdr-core:default/b"], ["broski/1"],
        ], "a terminal closing with its undo still open is left out")
    }

    @Test func providerGroupsFoldSectionsIntoOneCardPerProvider() {
        let snapshot = MuxSnapshot(
            live: true,
            providers: [.fixture("herdr-core:default", label: "herdr"), .fixture("tmux:default", label: "tmux")],
            groups: [
                MuxGroup(id: "g1", provider: "herdr-core:default", name: "studio", cwd: nil, parent: nil, order: 0),
                MuxGroup(id: "g2", provider: "herdr-core:default", name: "api", cwd: nil, parent: nil, order: 1),
            ],
            terminals: [
                .fixture("h/1", provider: "herdr-core:default", group: "g1"),
                .fixture("h/2", provider: "herdr-core:default", group: "g2"),
                .fixture("t/1", provider: "tmux:default"),
            ],
            previews: [])

        let groups = snapshot.providerGroups

        #expect(groups.map(\.provider.label) == ["herdr", "tmux"])
        #expect(groups.map(\.count) == [2, 1])
        #expect(groups[0].rows.map(\.terminal.id) == ["h/1", "h/2"])
        #expect(groups[0].rows.map(\.path) == [["studio"], ["api"]])
    }

    @Test func aTerminalRowIsTitledByItsSpaceAndSaysWhatItDoes() {
        let shell = MuxTerminal.fixture(
            "h/1", provider: "herdr-core:default", group: "g1", title: "sam@studio:~/Documents/studio",
            cwd: "/Users/sam/Documents/studio", foreground: MuxForeground(pid: nil, name: "zsh", argv: nil))
        #expect(shell.presentation(inGroup: ["studio", "1"], agentName: nil) == TerminalRowPresentation(title: "studio", detail: "zsh", urgent: false))

        let blocked = MuxStatus(state: .blocked, kind: nil, progress: nil, app: "pi", title: nil, msg: "Needs approval", atMs: 0)
        let agent = MuxTerminal.fixture("h/2", provider: "herdr-core:default", group: "g1", title: "π - work", agent: "pi", status: blocked)
        #expect(agent.presentation(inGroup: ["broski", "1"], agentName: "Pi") == TerminalRowPresentation(title: "broski", detail: "Needs approval", urgent: true))

        let duplicate = MuxTerminal.fixture(
            "t/1", provider: "tmux:default", title: "tmux", cwd: "/w", foreground: MuxForeground(pid: nil, name: "bun", argv: nil))
        #expect(duplicate.presentation(inGroup: ["htai-www", "bun"], agentName: nil).detail == "bun", "a window and its program named alike are said once")

        let ungrouped = MuxTerminal.fixture("b/1", title: "sam@studio:~/work", cwd: "/work/notes")
        #expect(ungrouped.presentation(inGroup: [], agentName: nil) == TerminalRowPresentation(title: "notes", detail: nil, urgent: false))
    }

    @Test func aFolderListsTheTerminalsRunningInItOrBelow() {
        let snapshot = MuxSnapshot(
            live: true, providers: [.fixture("broski", label: "Broski")], groups: [],
            terminals: [
                .fixture("broski/here", cwd: "/w"), .fixture("broski/below", cwd: "/w/src"),
                .fixture("broski/beside", cwd: "/work"), .fixture("broski/above", cwd: "/"),
                .fixture("broski/nowhere", cwd: nil),
            ],
            previews: [])

        #expect(snapshot.terminals(within: ["/w"]).map(\.id) == ["broski/here", "broski/below"], "/work is not under /w")
        #expect(snapshot.terminals(within: ["/link", "/work"]).map(\.id) == ["broski/beside"], "a folder reached through a link finds them by its real path")
    }

    @Test func onlyAnAgentWearsAnAgentsMark() {
        let working = MuxStatus(state: .working, kind: nil, progress: nil, app: "codex", title: nil, msg: nil, atMs: 0)
        #expect(AgentBrand(terminal: .fixture("t/1", agent: "zsh")) == nil, "a shell keeps the terminal's mark")
        #expect(AgentBrand(terminal: .fixture("t/2", agent: "claude"))?.logo == .claude)
        #expect(AgentBrand(terminal: .fixture("t/3", agent: "agy"))?.logo == .antigravity)
        #expect(AgentBrand(terminal: .fixture("t/4", agent: "node", status: working))?.initials == "C", "an agent reporting its status gets its monogram")
    }
}
