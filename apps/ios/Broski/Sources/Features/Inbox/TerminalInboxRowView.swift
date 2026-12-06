import BroskiCore
import SwiftUI

/// A Mac terminal whose agent reports what it is doing, drawn as a session's row is: the agent's mark
/// (or the terminal symbol), the title, what the agent says (orange while it waits for the person),
/// the terminal mark among the small marks, the age of its status, and the status in the state
/// column. The title and the message are the program's text, drawn as written, never markdown.
struct TerminalInboxRowView: View {
    let row: TerminalRow
    var showsMachine = false

    private var brand: AgentBrand? { row.brand }
    private var title: String { row.title.isEmpty ? (brand?.name ?? "Terminal") : row.title }
    private var message: String? { row.status.msg.flatMap { $0.isEmpty ? nil : $0 } }

    var body: some View {
        InboxRowLayout(
            title: Text(verbatim: title), detail: detail, symbols: ["apple.terminal"],
            date: Date(unixMilliseconds: row.at), place: place, spokenLabel: spokenLabel, isDimmed: false
        ) { side in
            TerminalMark(brand: brand, side: side)
        } state: {
            TerminalStatusMark(state: row.status.state)
        }
    }

    private var detail: Text? {
        message.map { Text(verbatim: $0).foregroundStyle(row.state == .needsYou ? Palette.needsYou : .secondary) }
    }

    /// "A terminal", or "A terminal on MacBook" with several Macs paired.
    private var place: String {
        showsMachine ? "A terminal on \(MachineName.display(row.machineName))" : "A terminal"
    }

    /// "Needs you. Claude, Fix the login test. Waiting for approval. A terminal."
    private var spokenLabel: String {
        var sentences = [row.status.state.title, brand.map { "\($0.name), \(title)" } ?? title]
        if let message { sentences.append(message) }
        sentences.append(place)
        return sentences.spoken
    }
}
