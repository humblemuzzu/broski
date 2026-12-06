import BroskiCore
import Foundation

extension MuxTerminalView: TerminalChannel {}

nonisolated extension MuxTerminalViewProtocol {
    func nextEvents() async -> [TerminalTransportEvent]? {
        await nextUpdate().map { update in TerminalTransportEvent(update).map { [$0] } ?? [] }
    }
}

nonisolated extension TerminalTransportEvent {
    init?(_ update: MuxTerminalUpdate) {
        switch update {
        case .output(let data): self = .output(data)
        case .reset(let history): self = .reset(historyBytes: Int(history))
        case .sizeControl(let cols, let rows, let leads): self = .size(TerminalHostGrid(cols: Int(cols), rows: Int(rows)), leads: leads)
        case .reattaching: self = .reattaching
        case .title(let title): self = .title(title)
        case .status(let status): self = .status(status)
        case .closed(let reason, let code, let signal): self = .end(TerminalEnd(closed: reason, code: code, signal: signal))
        case .failed(let message): self = .end(.failed(message))
        case .clipboard: return nil
        }
    }
}

nonisolated extension TerminalEnd {
    /// A CLOSE's reason: `exited`, `closed` (on purpose), `provider_gone` or `unsupported` (a
    /// terminal the Mac cannot stream).
    init(closed reason: String, code: Int32?, signal: Int32?) {
        switch reason {
        case "exited": self = .exited(code: code.map(Int64.init), signal: signal.map(Self.signalName))
        case "provider_gone": self = .failed("The app that runs this terminal on your Mac stopped.")
        case "unsupported": self = .failed("This terminal can't be shown on a phone.")
        default: self = .closed
        }
    }

    private static func signalName(_ number: Int32) -> String {
        switch number {
        case SIGHUP: "SIGHUP"
        case SIGINT: "SIGINT"
        case SIGQUIT: "SIGQUIT"
        case SIGABRT: "SIGABRT"
        case SIGKILL: "SIGKILL"
        case SIGTERM: "SIGTERM"
        default: "signal \(number)"
        }
    }
}

/// A terminal on the Mac's terminal hub. Keystrokes, emulator replies, sizes and focus are frames
/// sent at once; the prompt goes through `mux.send`, which the provider may refuse. What the
/// terminal can do is read from its provider's caps each time, so a provider that reports late or
/// changes its caps is followed.
final class MuxTerminalTransport: TerminalTransport {
    private let view: any MuxTerminalViewProtocol & TerminalChannel
    private let caps: () -> MuxProviderCaps?
    private let refused: (WorkspaceProblem) -> Void

    init(
        view: any MuxTerminalViewProtocol & TerminalChannel, caps: @escaping () -> MuxProviderCaps?,
        refused: @escaping (WorkspaceProblem) -> Void
    ) {
        self.view = view
        self.caps = caps
        self.refused = refused
    }

    var channel: any TerminalChannel { view }

    /// Before its provider is known a terminal answers no queries: a stray reply would reach the
    /// program as typing.
    var traits: TerminalTraits {
        let caps = caps()
        return TerminalTraits(
            opensPassive: caps?.passiveAttach ?? true, answersQueries: caps?.automaticInput ?? false,
            givesSizeBack: caps?.sizeRelease ?? false, sendsAtomically: caps?.atomicSend ?? false, interrupts: true)
    }

    /// A keystroke the view has no channel for (it attaches again) is refused in those words.
    func type(_ data: Data) {
        do {
            try view.sendInput(data: data)
        } catch ClientError.InvalidRequest {
            refused(.typedWhileReattaching)
        } catch {
            refused(WorkspaceProblem(error))
        }
    }

    func answer(_ data: Data) {
        guard traits.answersQueries else { return }
        perform { try view.sendAutomaticInput(data: data) }
    }

    func resize(_ grid: TerminalGrid) {
        perform {
            try view.resize(
                cols: UInt16(clamping: grid.cols), rows: UInt16(clamping: grid.rows),
                cellW: UInt16(clamping: grid.cellWidth ?? 0), cellH: UInt16(clamping: grid.cellHeight ?? 0))
        }
    }

    func focus(_ focused: Bool) {
        perform { try view.focus(focused: focused) }
    }

    func claim(_ take: Bool) async throws(WorkspaceProblem) {
        do { try await view.claim(take: take) } catch { throw WorkspaceProblem(error) }
    }

    func send(_ text: String, gate: MuxSendGate) async throws(WorkspaceProblem) {
        do { try await view.send(text: text, submit: true, gate: gate) } catch { throw WorkspaceProblem(error) }
    }

    func interrupt() async throws(WorkspaceProblem) {
        do { try await view.interrupt() } catch { throw WorkspaceProblem(error) }
    }

    private func perform(_ frame: () throws -> Void) {
        do { try frame() } catch { refused(WorkspaceProblem(error)) }
    }
}

extension TerminalSource {
    /// A terminal on the hub, or one made there in `cwd` (the Mac's home without one; by
    /// `provider`, else the one the hub picks) for a screen that opens a new one.
    static func mux(_ terminals: MachineTerminals, opening new: (cwd: String?, provider: String?)? = nil) -> TerminalSource {
        TerminalSource(
            throughBridge: false,
            open: new.map { new in
                { _ async throws(WorkspaceProblem) in try await terminals.create(provider: new.provider, cwd: new.cwd) }
            },
            attach: { id, grid, made, refused throws(WorkspaceProblem) in
                let passive = !made && (terminals.caps(ofTerminal: id)?.passiveAttach ?? true)
                let grid = grid ?? .standard
                let view: MuxTerminalView
                do {
                    view = try terminals.machine.attachTerminal(
                        terminal: id, mode: passive ? .passive : .active,
                        cols: UInt16(clamping: grid.cols), rows: UInt16(clamping: grid.rows),
                        cellW: UInt16(clamping: grid.cellWidth ?? 0), cellH: UInt16(clamping: grid.cellHeight ?? 0))
                } catch {
                    throw WorkspaceProblem(error)
                }
                return MuxTerminalTransport(
                    view: view, caps: { terminals.caps(ofTerminal: id) }, refused: refused)
            },
            close: { id async throws(WorkspaceProblem) in try await terminals.close(id: id, undoSeconds: 0) },
            folder: { id in terminals.terminal(id: id)?.cwd ?? new?.cwd })
    }
}
