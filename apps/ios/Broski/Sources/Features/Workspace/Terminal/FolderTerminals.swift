import BroskiCore
import SwiftUI

/// The Mac's terminals running in a folder or below it, above the folder's files, so a terminal
/// opened here is a tap away when the person comes back; swipe or long-press to close one.
struct FolderTerminalsSection: View {
    let machineId: String
    let terminals: MachineTerminals
    let listed: [MuxTerminal]
    @Binding var closing: MuxTerminal?

    var body: some View {
        if !listed.isEmpty {
            Section("Terminals") {
                if let problem = terminals.problem {
                    Banner(problem: problem)
                        .listRowInsets(EdgeInsets())
                        .listRowBackground(Color.clear)
                }
                ForEach(listed, id: \.id) { terminal in
                    NavigationLink(value: Route.workspace(machineId: machineId, place: .muxTerminal(id: terminal.id))) {
                        TerminalRowView(terminal: terminal)
                    }
                    .accessibilityIdentifier("terminal.row")
                    .terminalCloseActions(terminal, in: terminals, confirming: $closing)
                }
            }
        }
    }
}
