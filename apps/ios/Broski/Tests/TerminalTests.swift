import BroskiCore
import Foundation
import Testing

@testable import Broski

/// The terminal's byte pump over a scripted channel: the order output reaches the emulator, and how
/// the pull ends.
@Suite
struct TerminalTests {
    @Test func outputIsWrittenInOrderAndAResetStartsTheScreenOver() async {
        let channel = ScriptedChannel(events: [
            [.reset(historyBytes: 5), .output(Data("first".utf8))],
            [.output(Data(" more".utf8))],
            [.reset(historyBytes: 6), .output(Data("newest".utf8))],
            [.output(Data("!".utf8))],
            [.end(.exited(code: 0, signal: nil))],
        ])
        let screen = RecordingScreen()

        let end = await TerminalPump.run(channel, into: screen, answering: { true }) { _ in }

        #expect(end == .exited(code: 0, signal: nil))
        #expect(screen.text == "newest!", "a reset drops what was shown before it")
        #expect(
            screen.writes == [.replay("first", reset: true), .live(" more"), .replay("newest", reset: true), .live("!")],
            "a repaint's every byte is history, so its queries go unanswered")
        #expect(!channel.detached)
    }

    @Test func cancellingThePumpDetachesTheViewWhichEndsThePull() async {
        let channel = ScriptedChannel(events: [[.reset(historyBytes: 2), .output(Data("$ ".utf8))]], holdsAtEnd: true)
        let screen = RecordingScreen()
        let pump = Task { await TerminalPump.run(channel, into: screen, answering: { true }) { _ in } }
        while screen.writes.isEmpty { await Task.yield() }

        pump.cancel()

        #expect(await pump.value == .detached)
        #expect(channel.detached)
        #expect(screen.text == "$ ")
    }

    @Test func aFailedViewSaysWhy() async {
        let channel = ScriptedChannel(events: [[.end(.failed("the terminal could not be attached"))]])
        #expect(
            await TerminalPump.run(channel, into: RecordingScreen(), answering: { true }) { _ in }
                == .failed("the terminal could not be attached"))
    }
}

/// A terminal channel that hands over `events`, then ends (or waits for `detach`).
nonisolated final class ScriptedChannel: TerminalChannel, @unchecked Sendable {
    private let lock = NSLock()
    private var events: [[TerminalTransportEvent]]
    private let holdsAtEnd: Bool
    private var waiting: CheckedContinuation<[TerminalTransportEvent]?, Never>?
    private var isDetached = false

    var detached: Bool { lock.withLock { isDetached } }

    init(events: [[TerminalTransportEvent]], holdsAtEnd: Bool = false) {
        self.events = events
        self.holdsAtEnd = holdsAtEnd
    }

    func nextEvents() async -> [TerminalTransportEvent]? {
        if let next = lock.withLock({ events.isEmpty ? nil : events.removeFirst() }) { return next }
        guard holdsAtEnd else { return nil }
        return await withCheckedContinuation { continuation in
            let ended = lock.withLock {
                if isDetached { return true }
                waiting = continuation
                return false
            }
            if ended { continuation.resume(returning: nil) }
        }
    }

    func detach() {
        let waiter = lock.withLock {
            isDetached = true
            defer { waiting = nil }
            return waiting
        }
        waiter?.resume(returning: nil)
    }
}

/// An emulator that keeps what it was told to show.
final class RecordingScreen: TerminalDisplay {
    enum Write: Equatable {
        /// Parsed without answering its queries, after clearing the screen with `reset`.
        case replay(String, reset: Bool)
        case live(String)
    }

    private(set) var writes: [Write] = []
    private(set) var text = ""
    struct Settled: Equatable {
        let grid: TerminalHostGrid
        /// How many writes came before the wait.
        let afterWrites: Int
    }

    /// The grids the pump waited for the emulator to reach, in order.
    private(set) var settled: [Settled] = []

    func show(_ data: Data, replay: Bool, reset: Bool) {
        let chunk = String(decoding: data, as: UTF8.self)
        writes.append(replay ? .replay(chunk, reset: reset) : .live(chunk))
        text = reset ? chunk : text + chunk
    }

    func settle(at grid: TerminalHostGrid) async {
        settled.append(Settled(grid: grid, afterWrites: writes.count))
    }
}
