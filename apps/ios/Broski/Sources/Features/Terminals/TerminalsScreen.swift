import BroskiCore
import SwiftUI

/// The Terminals tab: the terminals open on one Mac (herdr's, Rex's, tmux's and Broski's own),
/// one quiet card per provider, each row a terminal titled by the space or session it belongs to.
/// A row opens the terminal; New Terminal opens one in the Mac's home, by the provider the Mac
/// picks or, held, by one the person picks. The Mac is a menu once several are paired.
struct TerminalsScreen: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    @State private var path: [Route] = []

    /// The Mac picked, else the first whose terminals can be reached, else the first paired.
    private var machine: MachineModel? {
        model.terminals.selectedMachineId.flatMap(model.machine(id:))
            ?? model.machines.first(where: \.terminalsReachable) ?? model.machines.first
    }

    var body: some View {
        NavigationStack(path: $path) {
            Group {
                if let machine {
                    MachineTerminalsList(
                        machine: machine, terminals: model.terminals.terminals(of: machine),
                        visible: path.isEmpty && scenePhase == .active)
                } else {
                    ContentUnavailableView {
                        Label("No Macs paired", systemImage: "laptopcomputer")
                    } description: {
                        Text("Pair your Mac to see its terminals here.")
                    }
                }
            }
            .background(Palette.terminalCanvas)
            .navigationTitle("Terminals")
            .navigationBarTitleDisplayMode(.large)
            .toolbar {
                if let machine {
                    ToolbarItem(placement: .primaryAction) {
                        NewTerminalButton(machine: machine, terminals: model.terminals.terminals(of: machine), open: open)
                    }
                }
            }
            .routeDestinations()
            .backSwipeHaptic()
        }
        .environment(\.openSession, OpenSessionAction { path.append(.session($0)) })
        .environment(\.openRoute, OpenRouteAction { path.append($0) })
        .inkTint()
    }

    private func open(_ place: WorkspacePlace) {
        guard let machine else { return }
        path.append(.workspace(machineId: machine.id, place: place))
    }
}

/// New Terminal in the Mac's home, which the hub finds itself: a tap lets the Mac pick the
/// provider; with several that can make one, a long press offers them.
private struct NewTerminalButton: View {
    let machine: MachineModel
    let terminals: MachineTerminals
    let open: (WorkspacePlace) -> Void

    var body: some View {
        let creators = terminals.creators
        Group {
            if creators.count > 1 {
                Menu {
                    Section("New Terminal In") {
                        ForEach(creators, id: \.id) { provider in
                            Button(provider.label) { create(provider: provider.id) }
                        }
                    }
                } label: {
                    Label("New Terminal", systemImage: "plus")
                } primaryAction: {
                    create(provider: nil)
                }
            } else {
                Button("New Terminal", systemImage: "plus") { create(provider: nil) }
            }
        }
        .disabled(creators.isEmpty || !machine.terminalsReachable)
        .accessibilityIdentifier("terminals.new")
    }

    private func create(provider: String?) {
        open(.newMuxTerminal(cwd: nil, provider: provider))
    }
}
