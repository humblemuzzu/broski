import BroskiCore
import Foundation

/// One row of the inbox: a session, or a Mac terminal whose agent reports its status (OSC 7501) and
/// runs no conversation the bridge recognised. A terminal running a known conversation is that
/// conversation's row (`InboxRow.liveTerminal`), never a row of its own.
enum InboxItem: Identifiable, Equatable {
    case session(InboxRow)
    case terminal(TerminalRow)

    enum ID: Hashable {
        case session(InboxRow.Key)
        case terminal(TerminalTarget)
    }

    var id: ID {
        switch self {
        case .session(let row): .session(row.key)
        case .terminal(let row): .terminal(row.target)
        }
    }

    var state: InboxState {
        switch self {
        case .session(let row): row.state
        case .terminal(let row): row.state
        }
    }

    /// When it last changed, in unix milliseconds: within a state the newest comes first.
    var changedAt: Int64 {
        switch self {
        case .session(let row): row.updatedAt
        case .terminal(let row): row.at
        }
    }
}

/// One section of the inbox: the rows of one state, or the pinned rows, in the core's order (newest
/// first within each state).
struct InboxSection: Identifiable, Equatable {
    enum Kind: Hashable {
        case state(InboxState)
        case pinned
    }

    let kind: Kind
    let items: [InboxItem]

    var id: Kind { kind }

    static let order: [InboxState] = [.needsYou, .working, .done, .idle]

    /// The rows the filter and the search admit: needs you, then the pinned sessions that do not need
    /// the person, then working, done, idle; empty sections left out. Within a state the terminals
    /// join the sessions by when each last changed, both lists being newest first already. A filter
    /// on a state shows that state alone, pinned rows in it. One pass over each list: tens of
    /// thousands of rows group in a few milliseconds.
    static func group(
        _ rows: [InboxRow], terminals: [TerminalRow] = [], pinned: Set<SessionTarget> = [],
        filter: InboxFilter = InboxFilter(), query: String = ""
    ) -> [InboxSection] {
        let words = query.lowercased().split(separator: " ").map(String.init)
        let narrows = filter.narrowsRows || !words.isEmpty
        var sessions: [Kind: [InboxRow]] = [:]
        for row in rows where (filter.state.map { row.state == $0 } ?? true) && (!narrows || (filter.admits(row) && row.matches(words))) {
            let pinnedRow = filter.state == nil && row.state != .needsYou && !pinned.isEmpty && pinned.contains(row.target)
            sessions[pinnedRow ? .pinned : .state(row.state), default: []].append(row)
        }
        var terminalRows: [InboxState: [TerminalRow]] = [:]
        for row in terminals where (filter.state.map { row.state == $0 } ?? true) && (!narrows || (filter.admits(row) && row.matches(words))) {
            terminalRows[row.state, default: []].append(row)
        }
        let kinds: [Kind] = filter.state.map { [.state($0)] } ?? [.state(.needsYou), .pinned] + order.dropFirst().map { .state($0) }
        return kinds.compactMap { kind in
            let terminalsHere = if case .state(let state) = kind { terminalRows[state] ?? [] } else { [TerminalRow]() }
            let items = merged(sessions[kind] ?? [], terminalsHere)
            return items.isEmpty ? nil : InboxSection(kind: kind, items: items)
        }
    }

    /// Two newest-first lists as one, a session before a terminal of the same moment.
    private static func merged(_ sessions: [InboxRow], _ terminals: [TerminalRow]) -> [InboxItem] {
        guard !terminals.isEmpty else { return sessions.map(InboxItem.session) }
        var items: [InboxItem] = []
        items.reserveCapacity(sessions.count + terminals.count)
        var next = terminals.makeIterator()
        var waiting = next.next()
        for row in sessions {
            while let terminal = waiting, terminal.at > row.updatedAt {
                items.append(.terminal(terminal))
                waiting = next.next()
            }
            items.append(.session(row))
        }
        while let terminal = waiting {
            items.append(.terminal(terminal))
            waiting = next.next()
        }
        return items
    }
}

extension InboxRow {
    struct Key: Hashable {
        let machineId: String
        let session: SessionRef
    }

    var key: Key { Key(machineId: machineId, session: session) }

    var target: SessionTarget { SessionTarget(machineId: machineId, session: session) }

    /// The Mac terminal whose program runs this conversation, to open from the row.
    var liveTerminalTarget: TerminalTarget? {
        liveTerminal.map { TerminalTarget(machineId: machineId, terminal: $0) }
    }

    /// Whether its title or folder holds every word searched for.
    func matches(_ words: [String]) -> Bool {
        guard !words.isEmpty else { return true }
        let haystack = [title, cwd.map { URL(fileURLWithPath: $0).lastPathComponent }].compactMap(\.self).joined(separator: " ").lowercased()
        return words.allSatisfy(haystack.contains)
    }
}

/// One terminal on one Mac.
struct TerminalTarget: Hashable {
    let machineId: String
    let terminal: String
}

extension TerminalRow {
    var target: TerminalTarget { TerminalTarget(machineId: machineId, terminal: terminal) }

    /// The session an alert about this terminal names: with no conversation linked, the daemon names
    /// `terminal` and the terminal's id (push.md § Terminals).
    var alertTarget: SessionTarget {
        SessionTarget(machineId: machineId, session: SessionRef(backend: PushTarget.terminalBackend, sessionId: terminal))
    }

    /// The agent it runs, as its status names it or its program is called.
    var brand: AgentBrand? { AgentBrand(agent: agent, status: status) }

    /// Whether its title, its agent or what its agent says holds every word searched for.
    func matches(_ words: [String]) -> Bool {
        guard !words.isEmpty else { return true }
        let haystack = [title, agent, status.msg].compactMap(\.self).joined(separator: " ").lowercased()
        return words.allSatisfy(haystack.contains)
    }
}

extension InboxFilter {
    /// A terminal has no folder the inbox knows, so a folder filter leaves it out; an agent filter
    /// keeps it when it runs that agent (`claude` for Claude Code).
    func admits(_ row: TerminalRow) -> Bool {
        guard folder == nil, machineId.map({ $0 == row.machineId }) ?? true else { return false }
        guard let backend else { return true }
        if row.agent == backend { return true }
        guard let logo = row.brand?.logo else { return false }
        return logo == AgentBrand.Logo(backend: backend)
    }
}
