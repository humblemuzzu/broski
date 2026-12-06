import BroskiCore
import Foundation

/// What the screen needs of the bridge's `TerminalView` (contract `term.*`), which Phase 8
/// removes; until then a terminal there still opens on the same screen.
nonisolated protocol BridgeTerminal: TerminalChannel {
    func nextUpdate() async -> TerminalUpdate?
    func input(data: Data) async throws -> ActionResult
    func resize(cols: Int64, rows: Int64, cellWidth: Int64?, cellHeight: Int64?) async throws -> ActionResult
}

extension TerminalView: BridgeTerminal {}

nonisolated extension BridgeTerminal {
    /// An output with `reset` is a repaint whose every byte the program printed before.
    func nextEvents() async -> [TerminalTransportEvent]? {
        switch await nextUpdate() {
        case .output(let data, let reset)?:
            reset ? [.reset(historyBytes: data.count), .output(data)] : [.output(data)]
        case .exited(let code, let signal)?:
            [.end(.exited(code: code, signal: signal))]
        case .failed(let message)?:
            [.end(.failed(message))]
        case nil:
            nil
        }
    }
}

/// A bridge terminal: it has no host size and no gate, so it opens leading and its prompt is typed
/// in (paste, then Enter).
final class BridgeTerminalTransport: TerminalTransport {
    private let view: any BridgeTerminal
    private let outbox: TerminalOutbox

    init(view: any BridgeTerminal, refused: @escaping (WorkspaceProblem) -> Void) {
        self.view = view
        outbox = TerminalOutbox(channel: view, refused: refused)
    }

    var channel: any TerminalChannel { view }

    var traits: TerminalTraits {
        TerminalTraits(opensPassive: false, answersQueries: true, givesSizeBack: false, sendsAtomically: false, interrupts: false)
    }

    func type(_ data: Data) { outbox.send(.input(data)) }
    func answer(_ data: Data) { outbox.send(.input(data)) }
    func resize(_ grid: TerminalGrid) { outbox.send(.resize(grid)) }
    func focus(_ focused: Bool) {}
    func claim(_ take: Bool) async throws(WorkspaceProblem) {}

    func send(_ text: String, gate: MuxSendGate) async throws(WorkspaceProblem) {
        throw WorkspaceProblem(message: "Your Mac can't do this.", detail: nil)
    }

    func interrupt() async throws(WorkspaceProblem) {
        throw WorkspaceProblem(message: "Your Mac can't do this.", detail: nil)
    }
}

extension TerminalSource {
    /// A bridge terminal opened in `cwd`, on a Mac whose Broski predates its terminal hub.
    static func bridge(machine: Machine, requests: WorkspaceRequests, cwd: String) -> TerminalSource {
        TerminalSource(
            throughBridge: true,
            open: { grid async throws(WorkspaceProblem) in
                try await requests.openTerminal(cwd: cwd, size: grid ?? .standard).id
            },
            attach: { id, _, _, refused throws(WorkspaceProblem) in
                do {
                    return BridgeTerminalTransport(view: try machine.terminal(id: id), refused: refused)
                } catch {
                    throw WorkspaceProblem(error)
                }
            },
            close: { id async throws(WorkspaceProblem) in try await requests.closeTerminal(id: id) },
            folder: { id in try? await requests.terminals().first { $0.id == id }?.cwd })
    }
}

/// Keystrokes and resizes on their way to a bridge terminal, sent one request at a time in the
/// order they came (contract §20.2). While a request is out, keystrokes that follow join into one
/// input and a newer size replaces an older one waiting behind it.
final class TerminalOutbox {
    private let channel: any BridgeTerminal
    private let refused: (WorkspaceProblem) -> Void
    private var pending: [TerminalOutgoing] = []
    private var isSending = false

    init(channel: any BridgeTerminal, refused: @escaping (WorkspaceProblem) -> Void) {
        self.channel = channel
        self.refused = refused
    }

    func send(_ item: TerminalOutgoing) {
        switch (pending.last, item) {
        case (.input(let waiting)?, .input(let more)):
            pending[pending.count - 1] = .input(waiting + more)
        case (.resize?, .resize):
            pending[pending.count - 1] = item
        default:
            pending.append(item)
        }
        guard !isSending else { return }
        isSending = true
        Task { await drain() }
    }

    private func drain() async {
        while !pending.isEmpty {
            let item = pending.removeFirst()
            do {
                let result: ActionResult
                switch item {
                case .input(let data):
                    result = try await channel.input(data: data)
                case .resize(let grid):
                    result = try await channel.resize(
                        cols: grid.cols, rows: grid.rows, cellWidth: grid.cellWidth, cellHeight: grid.cellHeight)
                }
                if case .rejected(let rejected) = result { refused(WorkspaceProblem(rejected.rejection)) }
            } catch {
                refused(WorkspaceProblem(error))
            }
        }
        isSending = false
    }
}
