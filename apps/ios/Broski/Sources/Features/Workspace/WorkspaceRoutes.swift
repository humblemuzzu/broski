import BroskiCore
import SwiftUI

/// A screen of one machine's workspace, pushed as `Route.workspace(machineId:place:)`.
enum WorkspacePlace: Hashable {
    case folder(String)
    /// A file, scrolled to `line` when one is given.
    case file(String, line: Int? = nil)
    case git(cwd: String)
    case diff(cwd: String, path: String, staged: Bool)
    case branches(cwd: String)
    /// A terminal on the Mac's terminal hub, with what the chat could not hand it, if anything.
    case muxTerminal(id: String, arrival: TerminalArrival? = nil)
    /// A terminal the hub opens when the screen appears, in `cwd` or the Mac's home, by
    /// `provider` or the one it picks.
    case newMuxTerminal(cwd: String?, provider: String?)
    /// A terminal the bridge opens in `cwd` (contract `term.*`), on a Mac whose Broski predates
    /// its terminal hub; Phase 8 removes it with the bridge's terminals.
    case newTerminal(cwd: String)

    /// A new terminal in `cwd` on `machine`: on its terminal hub, else, on an older Broski, by its
    /// bridge.
    static func terminal(in cwd: String, on machine: MachineModel) -> WorkspacePlace {
        machine.servesTerminals ? .newMuxTerminal(cwd: cwd, provider: nil) : .newTerminal(cwd: cwd)
    }

    /// The hub's terminals need the link alone; everything else the Mac's bridge.
    func isReachable(on machine: MachineModel) -> Bool {
        switch self {
        case .muxTerminal, .newMuxTerminal: machine.terminalsReachable
        default: machine.summary.isReady
        }
    }
}

/// A message from a chat that the terminal running its conversation would not take then: it waits
/// in the terminal's prompt bar, under why, and stays the draft of that chat (`session`) until the
/// terminal sends it.
struct TerminalArrival: Hashable {
    let draft: String
    let reason: WorkspaceProblem
    let session: SessionTarget
}

extension EnvironmentValues {
    /// Whether the machine whose workspace is on screen can be asked anything now. While it
    /// cannot, a request would wait out the core's deadline, so screens hold their loads and
    /// disable what changes the machine.
    @Entry var workspaceReachable = true
}

/// A workspace screen for one machine, under the machine's status while it cannot be reached.
struct WorkspaceDestination: View {
    let machineId: String
    let place: WorkspacePlace
    @Environment(AppModel.self) private var model

    var body: some View {
        if let machine = model.machine(id: machineId) {
            let reachable = place.isReachable(on: machine)
            screen(machine)
                .safeAreaBar(edge: .top) {
                    if !reachable {
                        MachineStatusStrip(summary: machine.summary)
                    }
                }
                .environment(\.workspaceReachable, reachable)
        } else {
            ContentUnavailableView(
                "This Mac isn't paired anymore", systemImage: "laptopcomputer.slash",
                description: Text("Pair it again from Machines to see its files."))
        }
    }

    @ViewBuilder
    private func screen(_ paired: MachineModel) -> some View {
        let machine = paired.machine
        let requests = WorkspaceRequests(machine: machine)
        switch place {
        case .folder(let path):
            FolderScreen(machineId: machineId, path: path, requests: requests, terminals: model.terminals.terminals(of: paired))
        case .file(let path, let line):
            FileScreen(path: path, line: line, requests: requests)
        case .git(let cwd):
            GitScreen(machineId: machineId, cwd: cwd, requests: requests)
        case .diff(let cwd, let path, let staged):
            DiffScreen(cwd: cwd, path: path, staged: staged, requests: requests)
        case .branches(let cwd):
            BranchesScreen(cwd: cwd, requests: requests)
        case .muxTerminal(let id, let arrival):
            let terminals = model.terminals.terminals(of: paired)
            TerminalScreen(
                machine: machine, machineId: machineId, id: id, source: .mux(terminals), terminals: terminals, arrival: arrival)
        case .newMuxTerminal(let cwd, let provider):
            let terminals = model.terminals.terminals(of: paired)
            TerminalScreen(
                machine: machine, machineId: machineId, id: nil,
                source: .mux(terminals, opening: (cwd: cwd, provider: provider)), terminals: terminals)
        case .newTerminal(let cwd):
            TerminalScreen(
                machine: machine, machineId: machineId, id: nil, source: .bridge(machine: machine, requests: requests, cwd: cwd))
        }
    }
}

/// The machine's status, a chip floating under the navigation bar over the content's soft edge.
struct MachineStatusStrip: View {
    let summary: MachineSummary

    var body: some View {
        StatusChip(text: summary.line, tone: summary.health.tone)
            .frame(maxWidth: .infinity)
            .padding(.vertical, Spacing.s)
    }
}
