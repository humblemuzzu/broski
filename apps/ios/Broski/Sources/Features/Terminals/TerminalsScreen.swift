import BroskiCore
import SwiftUI

/// The Terminals tab: the terminals open on one Mac (herdr's, Rex's, tmux's and Broski's own),
/// by provider and group, each a row like the inbox's with the last lines of its screen while
/// this list is on screen. A row opens the terminal; New Terminal opens one in the Mac's home, by
/// the provider the Mac picks or, held, by one the person picks. The Mac is a title menu once
/// several are paired.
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
            .background(Palette.screen)
            .navigationTitle("Terminals")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar(removing: .title)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    TerminalsTitle(machine: machine)
                }
                .sharedBackgroundVisibility(.hidden)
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

/// "Terminals", and the Mac they are on as a menu of the paired Macs once there are several.
private struct TerminalsTitle: View {
    let machine: MachineModel?
    @Environment(AppModel.self) private var model

    var body: some View {
        if model.machines.count > 1, let machine {
            Menu {
                Picker("Mac", selection: Binding { machine.id } set: { model.terminals.selectedMachineId = $0 }) {
                    ForEach(model.machines) { paired in
                        Label(paired.name, systemImage: paired.terminalsReachable ? "laptopcomputer" : "laptopcomputer.slash")
                            .tag(paired.id)
                    }
                }
            } label: {
                HStack(alignment: .firstTextBaseline, spacing: Spacing.s) {
                    title
                    HStack(spacing: Spacing.xxs) {
                        Text(machine.name).lineLimit(1)
                        Image(systemName: "chevron.down").font(.caption2.weight(.semibold))
                    }
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(.secondary)
                }
            }
            .accessibilityHint("Chooses the Mac")
        } else {
            title
        }
    }

    private var title: some View {
        Text("Terminals")
            .font(.title3.weight(.bold))
            .foregroundStyle(.primary)
            .fixedSize()
            .accessibilityAddTraits(.isHeader)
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
