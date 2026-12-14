import BroskiCore
import Foundation
import GhosttyTerminal
import Observation
import SwiftUI
import os

/// One terminal on a machine, opened here or attached from a list: the emulator, the pump that
/// feeds it, and the transport keystrokes, sizes and prompts go back through. The terminal is
/// attached only while the screen shows and the app is in front; attaching again starts over from a
/// repaint.
///
/// Size: a terminal always opens active at this phone's grid, so the program reflows to the phone
/// from its first paint. If the host says another screen leads, the phone claims the size back
/// once; only when the host refuses does the screen fall back to drawing the host's grid fitted.
@Observable
final class TerminalModel {
    enum Phase: Equatable {
        case opening
        case attached
        case detached
        case ended(TerminalEnd)
        case failed(WorkspaceProblem)
    }

    private(set) var phase: Phase = .opening
    /// A keystroke, size, prompt or claim the terminal refused.
    private(set) var problem: WorkspaceProblem?
    private(set) var folder: String?
    /// The title the terminal's provider reports; without one the screen shows the emulator's.
    private(set) var title: String?
    /// Who sets the size, and the host's grid to fit if the host refuses this phone's size.
    private(set) var lead = TerminalLead()
    /// Counts the times the Mac's size won, so the screen lets go of the keyboard.
    private(set) var sizeReturns = 0
    /// The terminal's channel went away and the core attaches it again: nothing typed reaches it
    /// until the repaint that follows.
    private(set) var reattaching = false
    /// What a program in the terminal last copied on the Mac, offered until the person takes it,
    /// dismisses it or a newer copy replaces it. Only the person's tap puts it on this phone's
    /// pasteboard.
    private(set) var copied: String?

    /// Attached, and typing reaches the terminal.
    var isLive: Bool { phase == .attached && !reattaching }

    /// Before its attach answers a terminal has drawn nothing, so no emulator reply can be among
    /// the bytes: all are keystrokes, kept up to this many.
    private static let maxTypedEarly = 64 * 1024

    @ObservationIgnored let state: TerminalViewState
    @ObservationIgnored private var applied: TerminalSettings
    @ObservationIgnored private var id: String?
    @ObservationIgnored private let emulator: GhosttyScreen
    @ObservationIgnored private let source: TerminalSource
    @ObservationIgnored private var transport: (any TerminalTransport)?
    @ObservationIgnored private var pump: Task<Void, Never>?
    @ObservationIgnored private var forwarding: Task<Void, Never>?
    /// The emulator's grid when last laid out to the screen rather than to a host's fitted grid.
    @ObservationIgnored private var layoutGrid: TerminalGrid?
    /// The grid the current attach asked for or last sent to the host.
    @ObservationIgnored private var attachedGrid: TerminalGrid?
    @ObservationIgnored private var isOpening = false
    /// Counts attaches, so the end of a pump that was let go is not taken for the current one's.
    @ObservationIgnored private var attachment = 0
    @ObservationIgnored private var focused = false
    /// Keystrokes before the view's attach answered, sent once it has.
    @ObservationIgnored private var typedEarly = Data()

    init(id: String?, source: TerminalSource, settings: TerminalSettings) {
        self.id = id
        self.source = source
        applied = settings
        state = TerminalViewState(theme: settings.terminalTheme, terminalConfiguration: settings.configuration)
        let (items, sink) = AsyncStream.makeStream(of: TerminalOutgoing.self)
        let session = InMemoryTerminalSession(
            write: { sink.yield(.input($0)) },
            resize: { sink.yield(.resize(TerminalGrid($0))) })
        emulator = GhosttyScreen(session: session)
        state.configuration = TerminalSurfaceOptions(backend: .inMemory(session), fontSize: settings.fontSize)
        state.inputAccessoryItems = []
        forwarding = Task { [weak self] in
            for await item in items { self?.forward(item) }
        }
    }

    isolated deinit {
        forwarding?.cancel()
        pump?.cancel()
    }

    var traits: TerminalTraits? { transport?.traits }

    /// The terminal's id, once a screen that opens one has made it.
    var terminalId: String? { id }

    /// The host's grid when the host refused this phone's size: drawn fitted, so the screen stays
    /// readable. Nil while the phone sets the size.
    var fittedGrid: TerminalHostGrid? { lead.fittedGrid }

    /// Updates Ghostty's active appearance in place without recreating the surface.
    func applyColorScheme(_ scheme: ColorScheme) {
        state.controller.setColorScheme(scheme == .dark ? .dark : .light)
    }

    /// Draws with new settings in place, keeping the screen and its scrollback. A new size reaches
    /// the open surface too, unless a pinch already took it there.
    func apply(_ settings: TerminalSettings) {
        guard settings != applied else { return }
        let resized = settings.fontSize != applied.fontSize
        applied = settings
        state.controller.setTheme(settings.terminalTheme)
        state.controller.setTerminalConfiguration(settings.configuration)
        if resized, state.fontSize != settings.fontSize {
            state.performBindingAction("set_font_size:\(String(format: "%g", settings.fontSize))")
        }
    }

    /// Ends the terminal's program on the machine and lets go of it; false with the problem shown
    /// when the machine refused.
    func close() async -> Bool {
        guard let id else { return true }
        do throws(WorkspaceProblem) {
            try await source.close(id)
            hide()
            return true
        } catch {
            problem = error
            return false
        }
    }

    /// The folder of a terminal attached from a list, for the screen's subtitle.
    func loadFolder() async {
        guard folder == nil, let id else { return }
        folder = await source.folder(id)
    }

    /// Makes the terminal when this screen opens one, then attaches; a call while attached or
    /// opening does nothing.
    func show() async {
        guard pump == nil, !isOpening else { return }
        if id == nil, let open = source.open {
            isOpening = true
            defer { isOpening = false }
            phase = .opening
            do throws(WorkspaceProblem) {
                let opened = try await open()
                id = opened
                if folder == nil { folder = await source.folder(opened) }
            } catch {
                phase = .failed(error)
                return
            }
        }
        await settledLayout()
        connect()
    }

    /// Lets go of the view: the screen went away or the app went to the background.
    func hide() {
        pump?.cancel()
        pump = nil
        transport = nil
        typedEarly = Data()
        if phase == .attached { phase = .detached }
    }

    func focusChanged(_ focused: Bool) {
        self.focused = focused
        if phase == .attached, fittedGrid == nil {
            transport?.focus(focused)
        }
    }

    /// The prompt bar's text and Enter, through the provider's human-typing gate; false keeps the
    /// draft, with the refusal shown. A provider with no such gate, or no one-step send, gets the
    /// prompt typed as the keyboard would.
    func send(_ text: String) async -> Bool {
        guard let transport, isLive else { return false }
        guard transport.traits.sendsAtomically else { return type(text) }
        do throws(WorkspaceProblem) {
            try await transport.send(text, gate: .respectHuman)
        } catch where error.muxKind == .unsupported {
            return type(text)
        } catch {
            problem = error
            return false
        }
        problem = nil
        return true
    }

    private func type(_ text: String) -> Bool {
        state.paste(text: text)
        state.sendKey(.enter)
        problem = nil
        return true
    }

    /// The Mac's copy, for the pasteboard the person tapped to put it on; the offer goes.
    func takeCopy() -> String? {
        defer { copied = nil }
        return copied
    }

    func dismissCopy() {
        copied = nil
    }

    /// Stops the program the provider's own way, else with Ctrl+C typed.
    func interrupt() {
        guard let transport else { return }
        Task { [weak self] in
            do throws(WorkspaceProblem) {
                try await transport.interrupt()
            } catch {
                guard let self, isLive else { return }
                state.sendKey(.c, modifiers: .ctrl)
            }
        }
    }

    /// Waits for the screen's first layout so the first attach carries its grid, not a guess.
    private func settledLayout() async {
        var waited = 0
        while layoutGrid == nil, waited < 50, !Task.isCancelled {
            waited += 1
            try? await Task.sleep(for: .milliseconds(2))
        }
        if layoutGrid == nil { layoutGrid = .standard }
    }

    private func connect() {
        guard let id, pump == nil else { return }
        let grid = layoutGrid ?? .standard
        let transport: any TerminalTransport
        do throws(WorkspaceProblem) {
            transport = try source.attach(id, grid) { [weak self] in self?.problem = $0 }
        } catch {
            phase = .failed(error)
            return
        }
        self.transport = transport
        lead.reset()
        attachedGrid = grid
        phase = .opening
        problem = nil
        reattaching = false
        attachment += 1
        Logger.core.info("terminal sized for this phone at \(grid.cols)x\(grid.rows)")
        pump = Task { [weak self, emulator, attachment] in
            let end = await TerminalPump.run(
                transport.channel, into: emulator, answering: { transport.traits.answersQueries },
                drawnAt: { self?.fittedGrid }, signal: { self?.signal($0) })
            self?.ended(end, attachment: attachment)
        }
    }

    private func signal(_ event: TerminalTransportEvent) {
        switch event {
        case .size(let grid, let leads):
            switch lead.hostSized(grid, leads: leads) {
            case .reclaim: reclaimSize()
            case .lost: sizeReturns += 1
            case .unchanged: break
            }
            answered()
        case .reattaching:
            reattaching = true
        case .reset:
            reattaching = false
            answered()
        case .title(let title):
            self.title = title.isEmpty ? nil : title
        case .clipboard(let text):
            copied = text
        case .output, .status, .end:
            break
        }
    }

    /// Another screen took the size after this phone led: send the phone's grid and claim it once.
    private func reclaimSize() {
        guard let transport, let layoutGrid else {
            lead.reclaimRefused()
            return
        }
        transport.resize(layoutGrid)
        Task { [weak self] in
            do throws(WorkspaceProblem) {
                try await transport.claim(true)
            } catch {
                self?.lead.reclaimRefused()
            }
        }
    }

    /// The view's first size or repaint: the terminal is there, and what was typed meanwhile goes.
    private func answered() {
        guard phase == .opening, let transport else { return }
        phase = .attached
        syncGrid(transport)
        if !typedEarly.isEmpty {
            transport.type(typedEarly)
            typedEarly = Data()
        }
        if focused, fittedGrid == nil { transport.focus(true) }
    }

    /// A grid that changed while the attach was out goes now, once the channel can carry it.
    private func syncGrid(_ transport: some TerminalTransport) {
        guard let layoutGrid, layoutGrid != attachedGrid else { return }
        attachedGrid = layoutGrid
        transport.resize(layoutGrid)
        Logger.core.info("terminal sized for this phone at \(layoutGrid.cols)x\(layoutGrid.rows)")
    }

    /// A view another view of this terminal replaced is `detached`; one this screen let go of is
    /// already forgotten.
    private func ended(_ end: TerminalEnd, attachment: Int) {
        guard attachment == self.attachment, pump != nil else { return }
        pump = nil
        transport = nil
        phase = end == .detached ? .detached : .ended(end)
    }

    /// While another screen leads and the host refused this phone's size, the surface is laid out
    /// to the host's grid; otherwise the emulator's grid is this phone's and goes to the host.
    func forward(_ item: TerminalOutgoing) {
        switch item {
        case .input(let data):
            if phase == .opening, transport != nil {
                if typedEarly.count + data.count <= Self.maxTypedEarly { typedEarly.append(data) }
            } else if reattaching {
                if fittedGrid == nil { problem = .typedWhileReattaching }
            } else if lead.phoneLeads || lead.reclaiming {
                transport?.type(data)
            } else {
                transport?.answer(data)
            }
        case .resize(let grid):
            emulator.resized(to: TerminalHostGrid(cols: Int(grid.cols), rows: Int(grid.rows)))
            guard fittedGrid == nil else { return }
            layoutGrid = grid
            transport?.resize(grid)
            if phase != .opening {
                attachedGrid = grid
                Logger.core.info("terminal sized for this phone at \(grid.cols)x\(grid.rows)")
            }
        }
    }
}

/// The emulator a terminal's output is drawn into.
final class GhosttyScreen: TerminalDisplay {
    /// How long output waits for the emulator to reach a new grid before it is written anyway.
    static let settleLimit = Duration.seconds(1)

    private let session: InMemoryTerminalSession
    /// The grid the emulator last reported. Ghostty reports a resize from its IO thread right
    /// before it resizes the terminal, after the surface was laid out at the new size.
    private(set) var grid: TerminalHostGrid?

    init(session: InMemoryTerminalSession) {
        self.session = session
    }

    func resized(to grid: TerminalHostGrid) {
        self.grid = grid
    }

    func settle(at grid: TerminalHostGrid) async {
        guard self.grid != grid else { return }
        let start = ContinuousClock.now
        while self.grid != grid, ContinuousClock.now - start < Self.settleLimit, !Task.isCancelled {
            try? await Task.sleep(for: .milliseconds(8))
        }
        let held = (ContinuousClock.now - start).formatted(.units(allowed: [.milliseconds]))
        let reached = self.grid.map { "\($0.cols)x\($0.rows)" } ?? "none"
        Logger.core.info(
            "terminal output held \(held, privacy: .public) for the host's \(grid.cols)x\(grid.rows), emulator at \(reached, privacy: .public)")
    }

    /// A reset drops whatever the emulator has not parsed yet and replays behind RIS (ESC c), which
    /// in Ghostty clears the screen and its scrollback, in one write. A replay is parsed exactly as
    /// live output is but answers none of the queries in it (libghostty-spm patch 0011).
    func show(_ data: Data, replay: Bool, reset: Bool) {
        if reset {
            session.discardPendingOutput()
            session.receiveReplay(Data([0x1B, 0x63]) + data)
        } else if replay {
            session.receiveReplay(data)
        } else {
            session.receive(data)
        }
    }
}

extension TerminalGrid {
    /// The emulator's grid within the terminal hub's 1–500 columns and rows (`MAX_GRID`); a cell size
    /// it has not measured yet is left out.
    nonisolated init(_ viewport: InMemoryTerminalViewport) {
        func bounded(_ value: some BinaryInteger) -> Int64 { min(max(Int64(value), 1), 500) }
        func measured(_ value: UInt32) -> Int64? { value == 0 ? nil : Int64(value) }
        self.init(
            cols: bounded(viewport.columns), rows: bounded(viewport.rows),
            cellWidth: measured(viewport.cellWidthPixels), cellHeight: measured(viewport.cellHeightPixels))
    }
}
