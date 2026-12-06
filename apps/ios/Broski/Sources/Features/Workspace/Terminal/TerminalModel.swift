import BroskiCore
import Foundation
import GhosttyTerminal
import Observation
import SwiftUI

/// One terminal on a machine, opened here or attached from a list: the emulator, the pump that
/// feeds it, and the transport keystrokes, sizes and prompts go back through. The terminal is
/// attached only while the screen shows and the app is in front; attaching again starts over from a
/// repaint.
///
/// Size (plan §6.3): a terminal another screen may show opens passive and is drawn at the host's
/// grid. The first interaction (the keyboard, a prompt) takes the size: the phone's grid goes out,
/// then the claim, and from then on the emulator's bytes go as typing. Until then they go as the
/// emulator's replies, which never take the size: GhosttyKit hands keystrokes and replies to one
/// `write` closure, so which one a byte is follows from whether the phone has the size.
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
    /// Who sets the size: while the phone does, the grid follows the screen and the bytes go as
    /// typing.
    private(set) var lead = TerminalLead(phoneLeads: false)
    /// Counts the times the size went back to the Mac, so the screen lets go of the keyboard.
    private(set) var sizeReturns = 0

    @ObservationIgnored let state: TerminalViewState
    @ObservationIgnored private var applied: TerminalSettings
    @ObservationIgnored private var id: String?
    @ObservationIgnored private let emulator: GhosttyScreen
    @ObservationIgnored private let source: TerminalSource
    @ObservationIgnored private var transport: (any TerminalTransport)?
    @ObservationIgnored private var pump: Task<Void, Never>?
    @ObservationIgnored private var forwarding: Task<Void, Never>?
    /// The emulator's grid when last laid out to the screen rather than to the host.
    @ObservationIgnored private var layoutGrid: TerminalGrid?
    @ObservationIgnored private var isOpening = false
    /// This screen made the terminal and has not attached yet: no other screen sizes it.
    @ObservationIgnored private var made = false
    /// Counts attaches, so the end of a pump that was let go is not taken for the current one's.
    @ObservationIgnored private var attachment = 0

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

    /// The host's grid while the Mac sets the size: the screen draws the terminal at it, fitted.
    var fittedGrid: TerminalHostGrid? {
        lead.fittedGrid(opensPassive: traits?.opensPassive ?? false)
    }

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
                let opened = try await open(layoutGrid)
                id = opened
                made = true
                if folder == nil { folder = await source.folder(opened) }
            } catch {
                phase = .failed(error)
                return
            }
        }
        connect()
    }

    /// Lets go of the view: the screen went away or the app went to the background.
    func hide() {
        pump?.cancel()
        pump = nil
        transport = nil
        if phase == .attached { phase = .detached }
    }

    /// The person reached for the terminal: from now on it is sized for this phone and typed into.
    func take() {
        guard let transport, phase == .attached, lead.take() else { return }
        if let layoutGrid { transport.resize(layoutGrid) }
        Task { [weak self] in
            do throws(WorkspaceProblem) { try await transport.claim(true) } catch { self?.problem = error }
        }
    }

    /// Hands the size back to the Mac: the terminal is drawn at the host's grid again.
    func giveBack() {
        guard let transport, transport.traits.givesSizeBack, lead.giveBack() else { return }
        sizeReturns += 1
        Task { [weak self] in
            do throws(WorkspaceProblem) { try await transport.claim(false) } catch { self?.problem = error }
        }
    }

    func focusChanged(_ focused: Bool) {
        if focused { take() }
        if lead.phoneLeads { transport?.focus(focused) }
    }

    /// The prompt bar's text and Enter; false keeps the draft, with the refusal shown. A provider
    /// that cannot tell whether someone is typing (`unsupported`) takes it when its agent is idle.
    func send(_ text: String) async -> Bool {
        guard let transport, phase == .attached else { return false }
        take()
        guard transport.traits.sendsAtomically else {
            state.paste(text: text)
            state.sendKey(.enter)
            return true
        }
        do throws(WorkspaceProblem) {
            do throws(WorkspaceProblem) {
                try await transport.send(text, gate: .respectHuman)
            } catch where error.muxKind == .unsupported {
                try await transport.send(text, gate: .requireIdle)
            }
            problem = nil
            return true
        } catch {
            problem = error
            return false
        }
    }

    /// Stops the program the provider's own way.
    func interrupt() {
        guard let transport else { return }
        Task { [weak self] in
            do throws(WorkspaceProblem) { try await transport.interrupt() } catch { self?.problem = error }
        }
    }

    private func connect() {
        guard let id, pump == nil else { return }
        let transport: any TerminalTransport
        do throws(WorkspaceProblem) {
            transport = try source.attach(id, layoutGrid, made) { [weak self] in self?.problem = $0 }
        } catch {
            phase = .failed(error)
            return
        }
        self.transport = transport
        lead = TerminalLead(phoneLeads: made || !transport.traits.opensPassive)
        made = false
        if lead.phoneLeads, let layoutGrid { transport.resize(layoutGrid) }
        phase = .attached
        problem = nil
        attachment += 1
        pump = Task { [weak self, emulator, attachment] in
            let end = await TerminalPump.run(
                transport.channel, into: emulator, answering: { transport.traits.answersQueries },
                signal: { self?.signal($0) })
            self?.ended(end, attachment: attachment)
        }
    }

    private func signal(_ event: TerminalTransportEvent) {
        switch event {
        case .size(let grid, let leads):
            if lead.hostSized(grid, leads: leads) { sizeReturns += 1 }
        case .title(let title):
            self.title = title.isEmpty ? nil : title
        case .reset, .output, .status, .end:
            break
        }
    }

    /// A view another view of this terminal replaced is `detached`; one this screen let go of is
    /// already forgotten.
    private func ended(_ end: TerminalEnd, attachment: Int) {
        guard attachment == self.attachment, pump != nil else { return }
        pump = nil
        transport = nil
        phase = end == .detached ? .detached : .ended(end)
    }

    /// While the Mac sets the size the surface is laid out to the host's grid, which is not the
    /// phone's; the bytes go as typing only while the phone leads.
    func forward(_ item: TerminalOutgoing) {
        switch item {
        case .input(let data):
            if lead.phoneLeads { transport?.type(data) } else { transport?.answer(data) }
        case .resize(let grid):
            if fittedGrid == nil { layoutGrid = grid }
            if lead.phoneLeads { transport?.resize(grid) }
        }
    }
}

/// The emulator a terminal's output is drawn into.
final class GhosttyScreen: TerminalDisplay {
    private let session: InMemoryTerminalSession

    init(session: InMemoryTerminalSession) {
        self.session = session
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
    /// The emulator's grid in the contract's bounds (1–500 each); a cell size it has not measured
    /// yet is left out.
    nonisolated init(_ viewport: InMemoryTerminalViewport) {
        func bounded(_ value: some BinaryInteger) -> Int64 { min(max(Int64(value), 1), 500) }
        func measured(_ value: UInt32) -> Int64? { value == 0 ? nil : bounded(value) }
        self.init(
            cols: bounded(viewport.columns), rows: bounded(viewport.rows),
            cellWidth: measured(viewport.cellWidthPixels), cellHeight: measured(viewport.cellHeightPixels))
    }
}
