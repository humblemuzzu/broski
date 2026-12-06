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
