import BroskiCore
import SwiftUI
import ThinkingOrbsKit

/// One Mac's terminals, or why there are none to show: a Broski on the Mac too old to share them,
/// a Mac out of reach, nothing open yet. The Mac's terminals sit in one quiet card per provider,
/// each row a terminal with the space or session it belongs to. The Mac is a menu once several are
/// paired. Holds the Mac's terminals while `visible`, so the Mac reads them only while someone
/// looks at them.
struct MachineTerminalsList: View {
    let machine: MachineModel
    let terminals: MachineTerminals
    let visible: Bool
    @Environment(AppModel.self) private var model
    @State private var closing: MuxTerminal?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var providers: [ProviderTerminals] { terminals.snapshot?.providerGroups ?? [] }

    var body: some View {
        let providers = providers
        let hasTerminals = providers.contains { $0.count > 0 }
        List {
            if let problem = terminals.problem {
                Banner(style: .error, message: problem.message, detail: problem.detail) {
                    Button("OK") { terminals.dismissProblem() }
                }
                .listRowInsets(EdgeInsets())
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
            }
            ForEach(Array(providers.enumerated()), id: \.element.id) { providerIndex, provider in
                Section {
                    ForEach(Array(provider.rows.enumerated()), id: \.element.id) { index, entry in
                        NavigationLink(value: Route.workspace(machineId: machine.id, place: .muxTerminal(id: entry.terminal.id))) {
                            TerminalRowView(terminal: entry.terminal, groupPath: entry.path, showsDivider: index > 0)
                        }
                        .navigationLinkIndicatorVisibility(.hidden)
                        .listRowInsets(EdgeInsets(top: 0, leading: Spacing.l, bottom: 0, trailing: Spacing.l))
                        .listRowBackground(Palette.terminalCard)
                        .listRowSeparator(.hidden)
                        .accessibilityIdentifier("terminal.row")
                        .terminalCloseActions(entry.terminal, in: terminals, confirming: $closing)
                    }
                } header: {
                    VStack(alignment: .leading, spacing: Spacing.s) {
                        if providerIndex == 0 {
                            MacRow(machine: machine, choosesMachine: model.machines.count > 1)
                        }
                        ProviderHeader(label: provider.provider.label, count: provider.count)
                    }
                    .textCase(nil)
                }
            }
        }
        .listStyle(.insetGrouped)
        .listSectionSpacing(Spacing.xs)
        .scrollContentBackground(.hidden)
        .background(Palette.terminalCanvas)
        .dimmed(!machine.terminalsReachable && !machine.lacksTerminals)
        .overlay { placeholder(empty: !hasTerminals) }
        .safeAreaBar(edge: .top) {
            if !machine.terminalsReachable, !machine.lacksTerminals, terminals.snapshot != nil {
                MachineStatusStrip(summary: machine.summary)
            }
        }
        .pullToRefresh { await terminals.rescan() }
        .animation(Motion.snappy(reduceMotion: reduceMotion), value: providers.map { "\($0.id):\($0.count)" })
        .terminalClosing(terminals, confirming: $closing)
        .task(id: visible && !machine.lacksTerminals) {
            guard visible, !machine.lacksTerminals else { return }
            await terminals.hold(previews: false)
        }
    }

    @ViewBuilder
    private func placeholder(empty: Bool) -> some View {
        if machine.lacksTerminals {
            ContentUnavailableView {
                Label("Update Broski on this Mac", systemImage: "arrow.down.circle")
            } description: {
                Text("\(machine.name) runs a Broski that can't share its terminals yet. Update it, then come back here.")
            }
        } else if terminals.snapshot == nil, !machine.terminalsReachable, machine.summary.health == .settling {
            ContentUnavailableView {
                Label { Text("Connecting to \(machine.name)…") } icon: { Orb(.connecting, side: 64) }
            } description: {
                Text(machine.summary.line)
            }
        } else if terminals.snapshot == nil, !machine.terminalsReachable {
            ContentUnavailableView {
                Label(machine.summary.line, systemImage: "laptopcomputer.trianglebadge.exclamationmark")
            } description: {
                Text("Its terminals show up here once \(machine.name) is back.")
            }
        } else if terminals.snapshot == nil {
            LoadingOrb(side: 64, label: "Loading terminals")
        } else if empty {
            ContentUnavailableView {
                Label("No terminals open", systemImage: "apple.terminal")
            } description: {
                Text("Terminals open on \(machine.name) show up here, with what they're doing.")
            }
        }
    }
}

/// The Mac whose terminals these are, just under the title; a menu of the paired Macs once there
/// are several.
private struct MacRow: View {
    let machine: MachineModel
    let choosesMachine: Bool
    @Environment(AppModel.self) private var model

    var body: some View {
        if choosesMachine, model.machines.count > 1 {
            Menu {
                Picker("Mac", selection: Binding { machine.id } set: { model.terminals.selectedMachineId = $0 }) {
                    ForEach(model.machines) { paired in
                        Label(paired.name, systemImage: paired.terminalsReachable ? "laptopcomputer" : "laptopcomputer.slash")
                            .tag(paired.id)
                    }
                }
            } label: {
                label
            }
            .accessibilityHint("Chooses the Mac")
        } else {
            label
        }
    }

    private var label: some View {
        HStack(spacing: Spacing.s) {
            Image(systemName: "laptopcomputer")
                .font(.footnote.weight(.medium))
            Text(machine.name)
                .font(.subheadline.weight(.medium))
                .lineLimit(1)
            Spacer(minLength: 0)
            if choosesMachine, model.machines.count > 1 {
                Image(systemName: "chevron.down")
                    .font(.caption2.weight(.semibold))
            }
        }
        .foregroundStyle(.secondary)
        .frame(minHeight: 28)
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }
}

/// A provider's name and how many terminals it has, in the inbox's quiet section style.
private struct ProviderHeader: View {
    let label: String
    let count: Int

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: Spacing.s) {
            Text(label)
            Text(count, format: .number)
                .monospacedDigit()
        }
        .font(.subheadline.weight(.medium))
        .foregroundStyle(Color.primary.opacity(0.8))
        .textCase(nil)
        .lineLimit(1)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}
