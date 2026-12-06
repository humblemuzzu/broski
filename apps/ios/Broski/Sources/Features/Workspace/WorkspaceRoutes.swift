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
    /// A terminal on the Mac's terminal hub.
    case muxTerminal(id: String)
    /// A terminal the hub opens in `cwd` when the screen appears, by `provider` or the one it picks.
    case newMuxTerminal(cwd: String, provider: String?)
    /// A bridge terminal (contract `term.*`), which nothing opens since the hub's terminals took
    /// over; Phase 8 removes it with the bridge's terminals.
    case terminal(id: String)
    case newTerminal(cwd: String)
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
            screen(machine)
                .safeAreaBar(edge: .top) {
                    if !machine.summary.isReady {
                        MachineStatusStrip(summary: machine.summary)
                    }
                }
                .environment(\.workspaceReachable, machine.summary.isReady)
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
        case .muxTerminal(let id):
            let terminals = model.terminals.terminals(of: paired)
            TerminalScreen(machine: machine, machineId: machineId, id: id, source: .mux(terminals), terminals: terminals)
        case .newMuxTerminal(let cwd, let provider):
            let terminals = model.terminals.terminals(of: paired)
            TerminalScreen(
                machine: machine, machineId: machineId, id: nil,
                source: .mux(terminals, opening: (cwd: cwd, provider: provider)), terminals: terminals)
        case .terminal(let id):
            TerminalScreen(
                machine: machine, machineId: machineId, id: id, source: .bridge(machine: machine, requests: requests, cwd: nil))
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
