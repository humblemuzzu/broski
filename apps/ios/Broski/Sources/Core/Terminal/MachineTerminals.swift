import BroskiCore
import Foundation
import Observation

/// One Mac's terminals on its terminal hub: the workspace's snapshot while any screen holds it,
/// and what can be done to them. Screens hold it from a `.task` for as long as they show, so the
/// subscription's pull (and the previews the hub reads) runs only while one is on screen; the last
/// snapshot stays for the next screen to show at once.
@Observable
final class MachineTerminals {
    /// A terminal closed with an undo window its provider keeps open.
    struct Closed: Equatable {
        let terminal: MuxTerminal
        let until: Date
    }

    /// How long a closed terminal can be brought back, where its provider can.
    static let undoSeconds: UInt32 = 10

    let machine: Machine
    private(set) var snapshot: MuxSnapshot?
    /// What the Mac serves beside terminals (`upload`, `clipboard`, `handoff`), as its hub last said.
    private(set) var features: Set<String> = []
    private(set) var closed: Closed?
    /// A create, close, switch or rescan the Mac refused, or a workspace that would not open.
    private(set) var problem: WorkspaceProblem?

    @ObservationIgnored private var workspace: MuxWorkspace?
    @ObservationIgnored private var holders = 0
    @ObservationIgnored private var previewHolders = 0

    init(machine: Machine) {
        self.machine = machine
    }

    /// Keeps the workspace open until the calling task is cancelled, with previews if asked.
    func hold(previews: Bool) async {
        holders += 1
        if previews { previewHolders += 1 }
        update()
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(3600))
        }
        holders -= 1
        if previews { previewHolders -= 1 }
        update()
    }

    func provider(id: String) -> MuxProvider? {
        snapshot?.providers.first { $0.id == id }
    }

    func terminal(id: String) -> MuxTerminal? {
        snapshot?.terminals.first { $0.id == id }
    }

    /// A terminal id names its provider by what comes before its first `/`.
    func caps(ofTerminal id: String) -> MuxProviderCaps? {
        let providerId = terminal(id: id)?.provider ?? id.split(separator: "/", maxSplits: 1).first.map(String.init) ?? id
        return provider(id: providerId)?.caps
    }

    /// The providers a new terminal can be made by now, in the hub's order.
    var creators: [MuxProvider] {
        snapshot?.providers.filter { $0.enabled && $0.state == .connected && $0.caps.create } ?? []
    }

    /// A new terminal in `cwd`, or in the Mac's home without one, which the hub finds itself.
    func create(provider: String?, cwd: String?) async throws(WorkspaceProblem) -> String {
        try await withWorkspace { try await $0.create(provider: provider, cwd: cwd, argv: nil) }
    }

    /// Ends the terminal's program; `undoSeconds` above 0 keeps it that long where its provider can.
    func close(id: String, undoSeconds: UInt32) async throws(WorkspaceProblem) {
        try await withWorkspace { try await $0.close(terminal: id, undoSecs: undoSeconds) }
    }

    /// Closes from a list: with an undo window where the provider keeps one.
    func close(_ terminal: MuxTerminal) async {
        let undoable = caps(ofTerminal: terminal.id)?.undoClose == true
        await report { () throws(WorkspaceProblem) in
            try await close(id: terminal.id, undoSeconds: undoable ? Self.undoSeconds : 0)
            if undoable { closed = Closed(terminal: terminal, until: .now + TimeInterval(Self.undoSeconds)) }
        }
    }

    func undoClose() async {
        guard let closed else { return }
        self.closed = nil
        await report { () throws(WorkspaceProblem) in try await withWorkspace { try await $0.undoClose(terminal: closed.terminal.id) } }
    }

    func forgetClosed() {
        closed = nil
    }

    func setEnabled(_ provider: MuxProvider, _ enabled: Bool) async {
        await report { () throws(WorkspaceProblem) in try await withWorkspace { try await $0.setProviderEnabled(provider: provider.id, enabled: enabled) } }
    }

    func rescan() async {
        await report { () throws(WorkspaceProblem) in try await withWorkspace { try await $0.rescan() } }
    }

    /// Starts sending `bytes` as a file named `name` into the terminal: its progress, Cancel, and
    /// where it landed and whether the terminal's provider typed its path itself.
    func upload(terminal: String, name: String, bytes: Data) async throws(WorkspaceProblem) -> MuxUpload {
        try await withWorkspace { try $0.upload(terminal: terminal, name: name, bytes: bytes) }
    }

    /// Pastes `text` into a terminal no screen here shows, with Enter, when `gate` lets it.
    func send(_ text: String, to terminal: String, gate: MuxSendGate) async throws(WorkspaceProblem) {
        try await withWorkspace { try await $0.send(terminal: terminal, text: text, submit: true, gate: gate) }
    }

    /// Puts `text` on the Mac's pasteboard.
    func sendToClipboard(_ text: String) async throws(WorkspaceProblem) {
        try await withWorkspace { try await $0.clipboardSet(text: text) }
    }

    /// Continues the conversation in a new terminal of the provider the Mac prefers; its id.
    func handoff(_ session: SessionRef) async throws(WorkspaceProblem) -> String {
        try await withWorkspace { try await $0.handoff(backend: session.backend, sessionId: session.sessionId, provider: nil) }
    }

    func dismissProblem() {
        problem = nil
    }

    private func report(_ action: () async throws(WorkspaceProblem) -> Void) async {
        do throws(WorkspaceProblem) {
            try await action()
            problem = nil
        } catch {
            problem = error
        }
    }

    /// The held workspace, or one opened for this request alone.
    private func withWorkspace<Answer>(_ request: (MuxWorkspace) async throws -> Answer) async throws(WorkspaceProblem) -> Answer {
        let used: MuxWorkspace
        do { used = try workspace ?? machine.watchTerminals() } catch { throw WorkspaceProblem(error) }
        defer { if used !== workspace { used.stop() } }
        do { return try await request(used) } catch { throw WorkspaceProblem(error) }
    }

    private func update() {
        guard holders > 0 else {
            workspace?.stop()
            workspace = nil
            return
        }
        if workspace == nil { open() }
        workspace?.setPreviews(on: previewHolders > 0)
    }

    private func open() {
        let opened: MuxWorkspace
        do {
            opened = try machine.watchTerminals()
        } catch {
            problem = WorkspaceProblem(error)
            return
        }
        workspace = opened
        show(opened.snapshot(), from: opened)
        Task { [weak self] in
            while let next = await opened.nextChange() {
                guard let self, self.workspace === opened else { return }
                self.show(next, from: opened)
            }
        }
    }

    private func show(_ next: MuxSnapshot, from workspace: MuxWorkspace) {
        snapshot = next
        guard next.live else { return }
        let served = Set(workspace.features())
        if served != features { features = served }
    }
}

/// Every paired Mac's terminals, and the Mac the Terminals tab shows.
@Observable
final class TerminalsModel {
    var selectedMachineId: String?
    @ObservationIgnored private var machines: [String: MachineTerminals] = [:]

    /// The same one for as long as the machine is paired; a new pairing of it gets a new one.
    func terminals(of machine: MachineModel) -> MachineTerminals {
        if let kept = machines[machine.id], kept.machine === machine.machine { return kept }
        let made = MachineTerminals(machine: machine.machine)
        machines[machine.id] = made
        return made
    }

    func forget(machineId: String) {
        machines[machineId] = nil
        if selectedMachineId == machineId { selectedMachineId = nil }
    }
}
