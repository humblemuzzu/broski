import BroskiCore
import SwiftUI

/// A Mac's terminal providers (herdr, Rex, tmux, Broski's own), each with how it is doing and a
/// switch the Mac keeps for every phone; Check Again looks for them now.
struct TerminalProvidersScreen: View {
    let machineId: String
    @Environment(AppModel.self) private var model

    var body: some View {
        if let machine = model.machine(id: machineId) {
            ProvidersList(machine: machine, terminals: model.terminals.terminals(of: machine))
                .navigationTitle("Terminals")
                .navigationBarTitleDisplayMode(.inline)
        } else {
            ContentUnavailableView("This Mac isn't paired anymore", systemImage: "laptopcomputer.slash")
        }
    }
}

private struct ProvidersList: View {
    let machine: MachineModel
    let terminals: MachineTerminals
    @State private var switching: Set<String> = []
    @State private var checking = false

    var body: some View {
        List {
            if let problem = terminals.problem {
                Banner(problem: problem)
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
            }
            Section {
                ForEach(terminals.snapshot?.providers ?? [], id: \.id) { provider in
                    Toggle(isOn: Binding { provider.enabled } set: { switchProvider(provider, $0) }) {
                        VStack(alignment: .leading, spacing: Spacing.xxs) {
                            Text(provider.label)
                            Text(provider.stateLine)
                                .font(.footnote)
                                .foregroundStyle(provider.state == .error ? AnyShapeStyle(Palette.caution) : AnyShapeStyle(.secondary))
                        }
                    }
                    .disabled(switching.contains(provider.id) || !machine.terminalsReachable)
                }
            } footer: {
                Text("Broski shows the terminals these apps keep open on \(machine.name). Switch one off to keep its terminals off every phone.")
            }
            Section {
                Button("Check Again", systemImage: "arrow.clockwise") {
                    Task {
                        checking = true
                        await terminals.rescan()
                        checking = false
                    }
                }
                .disabled(checking || !machine.terminalsReachable)
            }
        }
        .listStyle(.insetGrouped)
        .overlay {
            if machine.lacksTerminals {
                ContentUnavailableView {
                    Label("Update Broski on this Mac", systemImage: "arrow.down.circle")
                } description: {
                    Text("\(machine.name) runs a Broski that can't share its terminals yet.")
                }
            } else if terminals.snapshot == nil {
                LoadingOrb(side: 64, label: "Loading terminal apps")
            }
        }
        .task(id: machine.lacksTerminals) {
            guard !machine.lacksTerminals else { return }
            await terminals.hold(previews: false)
        }
    }

    private func switchProvider(_ provider: MuxProvider, _ enabled: Bool) {
        switching.insert(provider.id)
        Task {
            await terminals.setEnabled(provider, enabled)
            switching.remove(provider.id)
        }
    }
}

extension MuxProvider {
    /// "Running", "Not running", "Off", or what went wrong in the Mac's words.
    var stateLine: String {
        switch state {
        case .connected: "Running"
        case .notRunning: "Not running"
        case .disabled: "Off"
        case .error: detail.map { "Can't connect: \($0)" } ?? "Can't connect"
        }
    }
}
