import BroskiCore
import SwiftUI
import ThinkingOrbsKit

/// One Mac's terminals, or why there are none to show: a Broski on the Mac too old to share them,
/// a Mac out of reach, nothing open yet. Holds the Mac's terminals while `visible`, with previews,
/// so the Mac reads screens only while someone looks at them.
struct MachineTerminalsList: View {
    let machine: MachineModel
    let terminals: MachineTerminals
    let visible: Bool
    @State private var closing: MuxTerminal?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var sections: [TerminalSection] { terminals.snapshot?.sections ?? [] }

    var body: some View {
        let sections = sections
        List {
            if let problem = terminals.problem {
                Banner(style: .error, message: problem.message, detail: problem.detail) {
                    Button("OK") { terminals.dismissProblem() }
                }
                .listRowInsets(EdgeInsets())
                .listRowBackground(Color.clear)
            }
            ForEach(sections) { section in
                Section {
                    ForEach(section.terminals, id: \.id) { terminal in
                        NavigationLink(value: Route.workspace(machineId: machine.id, place: .muxTerminal(id: terminal.id))) {
                            TerminalRowView(terminal: terminal, preview: preview(of: terminal))
                        }
                        .navigationLinkIndicatorVisibility(.hidden)
                        .accessibilityIdentifier("terminal.row")
                        .terminalCloseActions(terminal, in: terminals, confirming: $closing)
                    }
                } header: {
                    Text(section.title)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(Color.primary.opacity(0.8))
                        .textCase(nil)
                        .lineLimit(1)
                }
            }
        }
        .listStyle(.insetGrouped)
        .dimmed(!machine.terminalsReachable && !machine.lacksTerminals)
        .overlay { placeholder(empty: sections.isEmpty) }
        .safeAreaBar(edge: .top) {
            if !machine.terminalsReachable, !machine.lacksTerminals, terminals.snapshot != nil {
                MachineStatusStrip(summary: machine.summary)
            }
        }
        .pullToRefresh { await terminals.rescan() }
        .animation(Motion.snappy(reduceMotion: reduceMotion), value: sections.map(\.id))
        .terminalClosing(terminals, confirming: $closing)
        .task(id: visible && !machine.lacksTerminals) {
            guard visible, !machine.lacksTerminals else { return }
            await terminals.hold(previews: true)
        }
    }

    private func preview(of terminal: MuxTerminal) -> MuxPreview? {
        terminals.snapshot?.previews.first { $0.terminal == terminal.id }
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
