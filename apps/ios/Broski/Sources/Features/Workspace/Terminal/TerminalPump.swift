import BroskiCore
import Foundation

/// What a terminal's transport says, in the order it said it.
nonisolated enum TerminalTransportEvent: Equatable, Sendable {
    /// A full repaint follows: the emulator starts over, and the first `historyBytes` bytes of
    /// output after it are what the program printed before this phone was there.
    case reset(historyBytes: Int)
    case output(Data)
    /// The grid the bytes after it are drawn at, and whether this phone sets it.
    case size(TerminalHostGrid, leads: Bool)
    /// The terminal's channel went away and the view attaches again by itself; nothing typed
    /// reaches the terminal until the reset that starts the new attach.
    case reattaching
    case title(String)
    case status(MuxStatus?)
    /// A program in the terminal copied this on the Mac.
    case clipboard(String)
    case end(TerminalEnd)
}

/// A host's grid, in cells.
nonisolated struct TerminalHostGrid: Equatable, Sendable {
    let cols: Int
    let rows: Int
}

/// The pulled half of a terminal's transport: what the screen draws. Read off the main actor and
/// detached from a cancellation handler, so it is `Sendable`.
nonisolated protocol TerminalChannel: AnyObject, Sendable {
    /// The next events, or `nil` once the view is detached.
    func nextEvents() async -> [TerminalTransportEvent]?
    func detach()
}

/// Where a terminal's output is drawn: the emulator.
protocol TerminalDisplay: AnyObject {
    /// `replay` bytes are parsed without answering the queries in them; `reset` clears the
    /// screen and its scrollback first, in the same write, and comes only with a replay.
    func show(_ data: Data, replay: Bool, reset: Bool)
    /// Returns once the emulator is at `grid`, or after a moment if it never gets there: bytes
    /// written before would be parsed at the grid it had.
    func settle(at grid: TerminalHostGrid) async
}

/// How a terminal view ended.
nonisolated enum TerminalEnd: Equatable, Sendable {
    case exited(code: Int64?, signal: String?)
    /// Closed on purpose, from this phone or elsewhere.
    case closed
    case failed(String)
    /// The view was detached, by this screen or by another view of the same terminal.
    case detached
}

enum TerminalPump {
    /// Writes every output of `channel` to `screen` and hands every other event to `signal`, until
    /// the view ends. History after a reset is replayed unanswered; so is everything when
    /// `answering` says the terminal's provider answers queries itself. A size the screen draws
    /// the terminal at (`drawnAt`, once `signal` has seen it) holds the output after it until the
    /// emulator is at that grid: the surface takes a new grid only once it is laid out again,
    /// and a repaint parsed at the old one comes out garbled. Cancelling the calling task
    /// detaches the view, which is what ends the pull (mobile-packaging.md §1).
    static func run(
        _ channel: some TerminalChannel, into screen: some TerminalDisplay, answering: () -> Bool,
        drawnAt: () -> TerminalHostGrid? = { nil }, signal: (TerminalTransportEvent) -> Void
    ) async -> TerminalEnd {
        var feed = HistoryFeed()
        return await withTaskCancellationHandler {
            while let events = await channel.nextEvents() {
                for event in events {
                    switch event {
                    case .reset(let history):
                        feed.reset(history: history)
                        signal(event)
                    case .output(let data):
                        feed.write(data, to: screen, answering: answering())
                    case .end(let end):
                        return end
                    case .size:
                        signal(event)
                        if let grid = drawnAt() { await screen.settle(at: grid) }
                    case .reattaching, .title, .status, .clipboard:
                        signal(event)
                    }
                }
            }
            return .detached
        } onCancel: {
            channel.detach()
        }
    }
}

/// Splits output at the end of a reset's history: the history goes to the emulator as a replay,
/// behind the reset itself so the screen never draws blank between the old and the new.
private struct HistoryFeed {
    private var history = 0
    private var resetting = false

    mutating func reset(history: Int) {
        self.history = history
        resetting = true
    }

    mutating func write(_ data: Data, to screen: some TerminalDisplay, answering: Bool) {
        let replayed = answering ? min(history, data.count) : data.count
        history -= min(history, data.count)
        if replayed > 0 || resetting {
            screen.show(Data(data.prefix(replayed)), replay: true, reset: resetting)
            resetting = false
        }
        if replayed < data.count {
            screen.show(Data(data.dropFirst(replayed)), replay: false, reset: false)
        }
    }
}

/// A keystroke's bytes or a new size, handed over by the emulator on whichever thread it runs.
nonisolated enum TerminalOutgoing: Equatable, Sendable {
    case input(Data)
    case resize(TerminalGrid)
}
