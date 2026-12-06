import BroskiCore
import Foundation

/// What a terminal can do beyond being drawn, as its provider says; the screen branches on these,
/// never on where the terminal lives.
struct TerminalTraits: Equatable {
    var opensPassive: Bool
    /// False when the provider answers the program's queries itself: all output is then replayed,
    /// which answers nothing.
    var answersQueries: Bool
    /// `claim(false)` hands the size back to the Mac (the provider's `size_release`).
    var givesSizeBack: Bool
    /// The prompt goes as one step, text and Enter, which the provider may refuse.
    var sendsAtomically: Bool
    var interrupts: Bool
}

/// The screen's side of one attached terminal (`MuxTerminalTransport` on the Mac's terminal hub).
protocol TerminalTransport: AnyObject {
    var channel: any TerminalChannel { get }
    var traits: TerminalTraits { get }
    func type(_ data: Data)
    /// The emulator's answers to the program's queries, which never take the size.
    func answer(_ data: Data)
    func resize(_ grid: TerminalGrid)
    func focus(_ focused: Bool)
    func claim(_ take: Bool) async throws(WorkspaceProblem)
    func send(_ text: String, gate: MuxSendGate) async throws(WorkspaceProblem)
    func interrupt() async throws(WorkspaceProblem)
}

/// Where a terminal screen's terminal comes from. It stays attached through the link's drops, which
/// the core rides out and attaches again after.
struct TerminalSource {
    /// For a screen that opens a new terminal: makes it and answers its id.
    var open: ((TerminalGrid?) async throws(WorkspaceProblem) -> String)?
    /// `made` when this screen opened the terminal, which no other screen sizes yet.
    var attach: (_ id: String, _ grid: TerminalGrid?, _ made: Bool, _ refused: @escaping (WorkspaceProblem) -> Void)
        throws(WorkspaceProblem) -> any TerminalTransport
    var close: (String) async throws(WorkspaceProblem) -> Void
    var folder: (String) async -> String?
}

/// A terminal's size in cells and, once the emulator knows them, its cell's pixels.
nonisolated struct TerminalGrid: Equatable, Sendable {
    var cols: Int64
    var rows: Int64
    var cellWidth: Int64?
    var cellHeight: Int64?

    static let standard = TerminalGrid(cols: 80, rows: 24)
}
