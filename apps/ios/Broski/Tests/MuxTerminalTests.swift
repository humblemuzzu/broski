import BroskiCore
import Foundation
import GhosttyTerminal
import Testing

@testable import Broski

/// The terminal screen on the Mac's terminal hub: the core's updates as the pump draws them, who
/// sets the size and what the emulator's bytes are as that changes, and the prompt's refusals, over
/// `ScriptedMuxView` standing in for the core's `MuxTerminalView`.
@Suite
struct MuxTerminalTests {
    @Test func aResetsHistoryIsReplayedUnansweredAndWhatFollowsIsLive() async {
        let view = ScriptedMuxView(updates: [
            .reset(historyBytes: 9),
            .sizeControl(cols: 120, rows: 40, leads: false),
            .output(data: Data("$ ls\r\nREA".utf8)),
            .output(data: Data("DME\r\n".utf8)),
            .reset(historyBytes: 0),
            .output(data: Data("fresh".utf8)),
            .closed(reason: "exited", exitCode: 0, signal: nil),
        ])
        let screen = RecordingScreen()
        var signals: [TerminalTransportEvent] = []

        let end = await TerminalPump.run(view, into: screen, answering: { true }) { signals.append($0) }

        #expect(end == .exited(code: 0, signal: nil))
        #expect(
            screen.writes == [
                .replay("$ ls\r\nREA", reset: true), .live("DME\r\n"), .replay("", reset: true), .live("fresh"),
            ], "the size between the reset and its history is not counted, and a new reset counts anew")
        #expect(signals == [
            .reset(historyBytes: 9), .size(TerminalHostGrid(cols: 120, rows: 40), leads: false), .reset(historyBytes: 0),
        ])
    }

    @Test func outputAfterASizeTheScreenDrawsWaitsForTheEmulatorToBeAtIt() async {
        let host = TerminalHostGrid(cols: 120, rows: 40)
        let view = ScriptedMuxView(updates: [
            .output(data: Data("before".utf8)), .sizeControl(cols: 120, rows: 40, leads: false),
            .output(data: Data("paint".utf8)), .sizeControl(cols: 50, rows: 20, leads: true),
            .output(data: Data("phone".utf8)), .closed(reason: "closed", exitCode: nil, signal: nil),
        ])
        let screen = RecordingScreen()
        var drawn: TerminalHostGrid?

        _ = await TerminalPump.run(view, into: screen, answering: { true }, drawnAt: { drawn }) { event in
            if case .size(let grid, let leads) = event { drawn = leads ? nil : grid }
        }

        #expect(
            screen.settled == [RecordingScreen.Settled(grid: host, afterWrites: 1)],
            "only a grid the screen draws at is waited for, before the paint that follows it")
    }

    @Test func theEmulatorIsWaitedForUntilItReportsTheGridAndNoLonger() async {
        let session = InMemoryTerminalSession(write: { _ in }, resize: { _ in })
        let screen = GhosttyScreen(session: session)
        let host = TerminalHostGrid(cols: 120, rows: 40)
        let clock = ContinuousClock()

        let reported = await clock.measure {
            async let settled: Void = screen.settle(at: host)
            try? await Task.sleep(for: .milliseconds(50))
            screen.resized(to: host)
            await settled
        }
        #expect(reported < .milliseconds(500), "it goes on once the emulator reports the grid: \(reported)")

        let never = await clock.measure { await screen.settle(at: TerminalHostGrid(cols: 80, rows: 24)) }
        #expect(never >= GhosttyScreen.settleLimit && never < GhosttyScreen.settleLimit * 2, "an emulator that never gets there holds the output a moment: \(never)")
        #expect(await clock.measure { await screen.settle(at: host) } < .milliseconds(10), "one already there waits for nothing")
    }

    @Test func aProviderThatAnswersQueriesItselfHasEverythingReplayed() async {
        let view = ScriptedMuxView(updates: [
            .reset(historyBytes: 2), .output(data: Data("ab\u{1B}[c".utf8)), .output(data: Data("live".utf8)),
            .failed(message: "gone"),
        ])
        let screen = RecordingScreen()

        let end = await TerminalPump.run(view, into: screen, answering: { false }) { _ in }

        #expect(end == .failed("gone"))
        #expect(screen.writes == [.replay("ab\u{1B}[c", reset: true), .replay("live", reset: false)])
    }

    @Test func closesSayWhy() {
        #expect(TerminalTransportEvent(.closed(reason: "exited", exitCode: nil, signal: 9)) == .end(.exited(code: nil, signal: "SIGKILL")))
        #expect(TerminalTransportEvent(.closed(reason: "closed", exitCode: nil, signal: nil)) == .end(.closed))
        guard case .end(.failed) = TerminalTransportEvent(.closed(reason: "provider_gone", exitCode: nil, signal: nil)) else {
            Issue.record("a provider gone ends the view as failed")
            return
        }
        #expect(
            TerminalTransportEvent(.closed(reason: "unsupported", exitCode: nil, signal: nil))
                == .end(.failed("This terminal can't be shown on a phone.")))
    }

    @Test func whileTheMacSetsTheSizeTheEmulatorsBytesAreRepliesThenTypingOnceThePhoneTakesIt() async {
        let view = ScriptedMuxView(updates: [.sizeControl(cols: 120, rows: 40, leads: false), .reset(historyBytes: 0)])
        let model = await attached(view, caps: .broski)
        await until { model.fittedGrid == TerminalHostGrid(cols: 120, rows: 40) }

        model.forward(.input(Data("\u{1B}[?62c".utf8)))
        model.forward(.resize(TerminalGrid(cols: 120, rows: 40)))
        #expect(view.sent == [.automatic("\u{1B}[?62c")], "a reply never takes the size, and a passive grid is not sent")

        model.focusChanged(true)
        model.forward(.input(Data("ls\r".utf8)))
        await until { view.sent.contains(.claim(true)) }

        #expect(model.fittedGrid == nil, "the phone's own grid is drawn")
        #expect(view.sent.contains(.input("ls\r")))
        #expect(view.sent.contains(.focus(true)))
    }

    @Test func aProviderThatAnswersItselfGetsNoRepliesFromAPassiveView() async {
        let view = ScriptedMuxView(updates: [.sizeControl(cols: 100, rows: 30, leads: false)])
        let model = await attached(view, caps: .rex)
        model.forward(.input(Data("\u{1B}[?62c".utf8)))
        #expect(view.sent.isEmpty)
    }

    @Test func theMacTakingTheSizeBackEndsThePhonesLeadOnlyAfterThePhoneLed() async {
        let view = ScriptedMuxView(updates: [.sizeControl(cols: 120, rows: 40, leads: false)])
        let model = await attached(view, caps: .broski)
        await until { model.lead.hostGrid != nil }
        model.take()

        view.push(.sizeControl(cols: 120, rows: 40, leads: false))
        view.push(.title(title: "after"))
        await until { model.title == "after" }
        #expect(model.lead.phoneLeads, "a size from before the claim does not count")

        view.push(.sizeControl(cols: 45, rows: 30, leads: true))
        view.push(.sizeControl(cols: 120, rows: 40, leads: false))
        await until { model.sizeReturns == 1 }

        #expect(!model.lead.phoneLeads)
        #expect(model.fittedGrid == TerminalHostGrid(cols: 120, rows: 40))
        model.forward(.input(Data("x".utf8)))
        #expect(view.sent.last == .automatic("x"))

        model.hide()
        await until { view.detached }
        #expect(view.detached, "leaving the screen lets go of the terminal")
    }

    @Test func aRefusedPromptKeepsTheDraftSaysWhyAndLeavesTheMacsSizeAlone() async {
        let view = ScriptedMuxView(updates: [.sizeControl(cols: 120, rows: 40, leads: false)], refusing: [.respectHuman: .humanTyping])
        let model = await live(view, caps: .broski)

        #expect(await model.send("npm test") == false)
        #expect(model.problem?.message == "Someone is typing in this terminal. Try again once they stop.")
        #expect(view.sent == [.send("npm test", .respectHuman)], "a refused prompt takes no size")
        #expect(!model.lead.phoneLeads)
    }

    @Test func aPromptTheMacTookTakesTheSizeAfter() async {
        let view = ScriptedMuxView(updates: [.sizeControl(cols: 120, rows: 40, leads: false)])
        let model = await live(view, caps: .broski)

        #expect(await model.send("npm test"))
        await until { view.sent.contains(.claim(true)) }
        #expect(view.sent == [.send("npm test", .respectHuman), .claim(true)])
    }

    @Test func aProviderWithoutAHumanGateGetsThePromptTyped() async {
        let view = ScriptedMuxView(updates: [.sizeControl(cols: 100, rows: 30, leads: false)], refusing: [.respectHuman: .unsupported])
        let model = await live(view, caps: .rex)

        #expect(await model.send("npm test"))
        await until { view.sent.contains(.claim(true)) }
        #expect(model.problem == nil)
        #expect(model.lead.phoneLeads, "typing takes the size, so the bytes go as typing")
        #expect(view.sent.filter { if case .send = $0 { true } else { false } } == [.send("npm test", .respectHuman)])
    }

    @Test func aViewAttachingAgainRefusesTypingVisiblyUntilItsRepaint() async {
        let view = ScriptedMuxView(updates: [.sizeControl(cols: 100, rows: 30, leads: true)])
        let model = await live(view, caps: .broski)
        model.focusChanged(true)
        view.push(.reattaching)
        await until { model.reattaching }

        #expect(!model.isLive)
        model.forward(.input(Data("ls".utf8)))
        #expect(model.problem == .typedWhileReattaching)
        #expect(!view.sent.contains(.input("ls")), "nothing typed goes while there is no channel")

        view.push(.reset(historyBytes: 0))
        await until { model.isLive }
        model.forward(.input(Data("ls".utf8)))
        #expect(view.sent.contains(.input("ls")))
    }

    @Test func keystrokesBeforeTheAttachAnswersGoOnceItHas() async {
        let view = ScriptedMuxView()
        let model = await attached(view, caps: .broski)
        model.focusChanged(true)
        model.forward(.input(Data("l".utf8)))
        model.forward(.input(Data("s".utf8)))
        #expect(view.sent.isEmpty)

        view.push(.sizeControl(cols: 100, rows: 30, leads: false))
        await until { view.sent.contains(.claim(true)) }
        #expect(view.sent.contains(.input("ls")), "kept in order, then sent as typing")
        #expect(model.lead.phoneLeads, "the keyboard took the size once there was a terminal")
    }

    @Test func aStopTheProviderRefusesIsTypedAsCtrlC() async {
        let view = ScriptedMuxView(updates: [.sizeControl(cols: 100, rows: 30, leads: false)], refusesInterrupt: true)
        let model = await live(view, caps: .broski)
        model.interrupt()
        await until { view.sent.contains(.claim(true)) }
        #expect(view.sent.first == .interrupt)
        #expect(model.lead.phoneLeads, "Ctrl+C is typing, which takes the size")
    }

    @Test func theSizeIsGivenBackOnlyWhereTheProviderCanRelease() {
        let traits = { (caps: MuxProviderCaps) in
            MuxTerminalTransport(view: ScriptedMuxView(), caps: { caps }, refused: { _ in }).traits.givesSizeBack
        }
        #expect(traits(.rex) && traits(.broski))
        #expect(!traits(.herdrCore), "herdr-core keeps the size with whoever typed last")
    }

    /// The surface's grid is the floor of its pixels less the padding over a cell, as Ghostty lays
    /// it out (measured on the simulator: 31×69 px cells at 3×, 80 px of padding across).
    @Test func theHostFrameHoldsExactlyTheHostsGrid() {
        let metrics = TerminalGridMetrics(
            columns: 36, rows: 26, widthPixels: 1206, heightPixels: 1840, cellWidthPixels: 31, cellHeightPixels: 69)
        let padding = TerminalHostFrame.padding(scale: 3)
        #expect(padding == CGSize(width: 40, height: 24))
        for grid in [TerminalHostGrid(cols: 80, rows: 24), TerminalHostGrid(cols: 70, rows: 10), TerminalHostGrid(cols: 200, rows: 60)] {
            let frame = TerminalHostFrame(grid: grid, metrics: metrics, scale: 3).size
            let pixels = CGSize(width: (frame.width * 3).rounded(), height: (frame.height * 3).rounded())
            let cols = Int(((pixels.width - padding.width * 2) / 31).rounded(.down))
            let rows = Int(((pixels.height - padding.height * 2) / 69).rounded(.down))
            #expect(cols == grid.cols && rows == grid.rows)
        }
    }

    private func attached(_ view: ScriptedMuxView, caps: MuxProviderCaps) async -> TerminalModel {
        let model = TerminalModel(id: "broski/1", source: .scripted(view, caps: caps), settings: TerminalSettings())
        await model.show()
        return model
    }

    /// Attached, and the attach answered.
    private func live(_ view: ScriptedMuxView, caps: MuxProviderCaps) async -> TerminalModel {
        let model = await attached(view, caps: caps)
        await until { model.isLive }
        return model
    }

    private func until(_ condition: () -> Bool) async {
        for _ in 0..<1000 where !condition() {
            try? await Task.sleep(for: .milliseconds(2))
        }
    }
}
