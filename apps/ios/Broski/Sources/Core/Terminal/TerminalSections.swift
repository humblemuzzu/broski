import BroskiCore
import Foundation

/// One provider's terminals on a Mac, in its groups' order, for one card in the Terminals tab.
nonisolated struct ProviderTerminals: Identifiable, Equatable {
    let provider: MuxProvider
    let sections: [TerminalSection]

    var id: String { provider.id }
    var count: Int { sections.reduce(0) { $0 + $1.terminals.count } }
    var rows: [TerminalRowEntry] {
        sections.flatMap { section in
            section.terminals.map { TerminalRowEntry(terminal: $0, path: section.path) }
        }
    }
}

/// One terminal in a provider's card with the group path it sits under.
nonisolated struct TerminalRowEntry: Identifiable, Equatable {
    let terminal: MuxTerminal
    let path: [String]
    var id: String { terminal.id }
}

/// A run of terminals the Terminals tab lists together: one provider's, in one group (a herdr
/// space's tab, a Rex session's window, a tmux session's window), or its terminals in none.
nonisolated struct TerminalSection: Identifiable, Equatable {
    let provider: MuxProvider
    /// The group's name and its parents', outermost first; empty for terminals in no group.
    let path: [String]
    let groupId: String?
    let terminals: [MuxTerminal]

    var id: String { "\(provider.id)|\(groupId ?? "")" }

    /// "herdr · broski › api", or the provider alone.
    var title: String {
        path.isEmpty ? provider.label : "\(provider.label) · \(path.joined(separator: " › "))"
    }
}

nonisolated extension MuxSnapshot {
    /// The terminals by provider in the hub's order, then by group in the provider's order. A
    /// terminal closing with an undo window open is left out: the screen offers its undo instead.
    var sections: [TerminalSection] {
        let groupsById = Dictionary(groups.map { ($0.id, $0) }) { first, _ in first }
        let listed = terminals.filter { $0.undoUntilMs == nil }
        return providers.flatMap { provider in
            let mine = listed.filter { $0.provider == provider.id }
            let byGroup = Dictionary(grouping: mine) { $0.group.flatMap { groupsById[$0] }?.id }
            return byGroup.map { groupId, terminals in
                let chain = groupId.map { Self.chain(of: $0, in: groupsById) } ?? []
                return (order: chain.map(\.order), section: TerminalSection(
                    provider: provider, path: chain.map(\.name), groupId: groupId, terminals: terminals))
            }
            .sorted { $0.order.lexicographicallyPrecedes($1.order) }
            .map(\.section)
        }
    }

    /// The sections folded into one entry per provider, in the hub's provider order.
    var providerGroups: [ProviderTerminals] {
        var grouped: [ProviderTerminals] = []
        for section in sections {
            if let index = grouped.firstIndex(where: { $0.provider.id == section.provider.id }) {
                grouped[index] = ProviderTerminals(provider: grouped[index].provider, sections: grouped[index].sections + [section])
            } else {
                grouped.append(ProviderTerminals(provider: section.provider, sections: [section]))
            }
        }
        return grouped
    }

    /// Live terminals running in one of `folders` or below, as a folder screen lists them.
    func terminals(within folders: [String]) -> [MuxTerminal] {
        terminals.filter { terminal in
            guard terminal.undoUntilMs == nil, terminal.exited == nil, let cwd = terminal.cwd else { return false }
            return folders.contains { cwd.isWithin($0) }
        }
    }

    /// A group and its parents, outermost first; a parent loop ends the walk.
    private static func chain(of id: String, in groups: [String: MuxGroup]) -> [MuxGroup] {
        var chain: [MuxGroup] = []
        var next = groups[id]
        while let group = next, !chain.contains(where: { $0.id == group.id }) {
            chain.insert(group, at: 0)
            next = group.parent.flatMap { groups[$0] }
        }
        return chain
    }
}
