import BroskiCore
import Foundation

@testable import Broski

/// A stand-in for the core's `MuxTerminalView`: hands over the updates it was given and those
/// pushed later, waits for more until detached, records every frame and request, and refuses a
/// prompt sent with a gate in `refusing` as the hub would.
nonisolated final class ScriptedMuxView: MuxTerminalViewProtocol, TerminalChannel, @unchecked Sendable {
    enum Sent: Equatable {
        case input(String)
        case automatic(String)
        case resize(cols: UInt16, rows: UInt16)
        case focus(Bool)
        case claim(Bool)
        case send(String, MuxSendGate)
        case interrupt
    }

    private let lock = NSLock()
    private var updates: [MuxTerminalUpdate]
    private var waiting: CheckedContinuation<MuxTerminalUpdate?, Never>?
    private var isDetached = false
    private var recorded: [Sent] = []
    private let refusing: [MuxSendGate: MuxErrorKind]
    private let refusesInterrupt: Bool

    var sent: [Sent] { lock.withLock { recorded } }
    var detached: Bool { lock.withLock { isDetached } }

    init(updates: [MuxTerminalUpdate] = [], refusing: [MuxSendGate: MuxErrorKind] = [:], refusesInterrupt: Bool = false) {
        self.updates = updates
        self.refusing = refusing
        self.refusesInterrupt = refusesInterrupt
    }

    func push(_ update: MuxTerminalUpdate) {
        let waiter: CheckedContinuation<MuxTerminalUpdate?, Never>? = lock.withLock {
            guard let waiting else {
                updates.append(update)
                return nil
            }
            self.waiting = nil
            return waiting
        }
        waiter?.resume(returning: update)
    }

    func nextUpdate() async -> MuxTerminalUpdate? {
        await withCheckedContinuation { continuation in
            let ready: MuxTerminalUpdate?? = lock.withLock {
                if !updates.isEmpty { return .some(updates.removeFirst()) }
                if isDetached { return .some(nil) }
                waiting = continuation
                return .none
            }
            if let ready { continuation.resume(returning: ready) }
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

    func terminal() -> String { "broski/1" }
    func sendInput(data: Data) throws { record(.input(String(decoding: data, as: UTF8.self))) }
    func sendAutomaticInput(data: Data) throws { record(.automatic(String(decoding: data, as: UTF8.self))) }
    func resize(cols: UInt16, rows: UInt16, cellW: UInt16, cellH: UInt16) throws { record(.resize(cols: cols, rows: rows)) }
    func focus(focused: Bool) throws { record(.focus(focused)) }
    func claim(take: Bool) async throws { record(.claim(take)) }
    func interrupt() async throws {
        record(.interrupt)
        if refusesInterrupt { throw ClientError.Mux(kind: .unsupported, detail: "") }
    }

    func send(text: String, submit: Bool, gate: MuxSendGate) async throws {
        record(.send(text, gate))
        if let kind = refusing[gate] { throw ClientError.Mux(kind: kind, detail: "") }
    }

    private func record(_ item: Sent) {
        lock.withLock { recorded.append(item) }
    }
}

extension MuxProviderCaps {
    /// Broski's own terminals: replies wanted, the human gate kept, no undo.
    static let broski = MuxProviderCaps(
        passiveAttach: true, sizeControl: true, sizeRelease: true, automaticInput: true, atomicSend: true,
        undoClose: false, nativeUpload: false, status: false, groups: false, create: true, readScreen: false,
        clipboard: true)
    /// Rex: answers the program's queries itself, has undo, no human gate.
    static let rex = MuxProviderCaps(
        passiveAttach: true, sizeControl: true, sizeRelease: true, automaticInput: false, atomicSend: true,
        undoClose: true, nativeUpload: true, status: true, groups: true, create: true, readScreen: true,
        clipboard: true)
    /// herdr-core: leading is activity, so the size is never given back.
    static let herdrCore = MuxProviderCaps(
        passiveAttach: true, sizeControl: true, sizeRelease: false, automaticInput: true, atomicSend: true,
        undoClose: false, nativeUpload: true, status: true, groups: true, create: true, readScreen: true,
        clipboard: false)
}

extension TerminalSource {
    /// A source whose every attach is `view` under `caps`.
    static func scripted(_ view: ScriptedMuxView, caps: MuxProviderCaps) -> TerminalSource {
        TerminalSource(
            open: nil,
            attach: { _, _, _, refused in MuxTerminalTransport(view: view, caps: { caps }, refused: refused) },
            close: { _ in },
            folder: { _ in nil })
    }
}

extension TerminalModel {
    static func attached(_ view: ScriptedMuxView, caps: MuxProviderCaps) async -> TerminalModel {
        let model = TerminalModel(id: "broski/1", source: .scripted(view, caps: caps), settings: TerminalSettings())
        await model.show()
        return model
    }

    /// Attached, and the attach answered.
    static func live(_ view: ScriptedMuxView, caps: MuxProviderCaps) async -> TerminalModel {
        let model = await attached(view, caps: caps)
        await until { model.isLive }
        return model
    }
}

/// Returns once `condition` holds, or after about two seconds.
func until(_ condition: () -> Bool) async {
    for _ in 0..<1000 where !condition() {
        try? await Task.sleep(for: .milliseconds(2))
    }
}

extension MuxTerminal {
    static func fixture(
        _ id: String, provider: String = "broski", group: String? = nil, title: String = "zsh", cwd: String? = "/w",
        agent: String? = nil, foreground: MuxForeground? = nil, status: MuxStatus? = nil, undoUntilMs: UInt64? = nil
    ) -> MuxTerminal {
        MuxTerminal(
            id: id, provider: provider, group: group, title: title, cwd: cwd, cols: 80, rows: 24, agent: agent,
            foreground: foreground, status: status, owner: nil, exited: nil, undoUntilMs: undoUntilMs, linked: nil)
    }
}

extension MuxProvider {
    static func fixture(_ id: String, label: String, caps: MuxProviderCaps = .broski) -> MuxProvider {
        MuxProvider(id: id, kind: .broski, label: label, state: .connected, detail: nil, enabled: true, caps: caps)
    }
}
