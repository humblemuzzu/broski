import BroskiCore
import SwiftUI

/// One terminal, built as an inbox row: the agent's mark (or the terminal's, for a shell), the
/// title on one line, how long since its status last changed, and its status in a column of its
/// own; under it what the agent says (orange while it waits for the person) or the folder; then the
/// last lines of its screen, when its provider reads them. The title, the status message and the
/// screen are a program's text, drawn as written, never as markdown.
struct TerminalRowView: View {
    let terminal: MuxTerminal
    var preview: MuxPreview?
    @ScaledMetric(relativeTo: .body) private var markSide: CGFloat = 22

    private var title: String {
        terminal.title.isEmpty ? (terminal.foreground?.name ?? "Terminal") : terminal.title
    }

    private var folder: String? { terminal.cwd?.lastPathComponent }
    private var status: MuxStatus? { terminal.status }

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s) {
            HStack(spacing: Spacing.m) {
                TerminalMark(brand: AgentBrand(terminal: terminal), side: min(markSide, 30))
                VStack(alignment: .leading, spacing: Spacing.xxs) {
                    titleText.lineLimit(1)
                    detail.font(.footnote).lineLimit(1)
                }
                Spacer(minLength: Spacing.s)
                if let status {
                    ShortAge(date: Date(unixMilliseconds: Int64(clamping: status.atMs)))
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                TerminalStatusMark(state: status?.state)
            }
            .frame(minHeight: 30)
            if let preview, !preview.text.isEmpty {
                Text(verbatim: preview.text)
                    .font(.system(.caption2, design: .monospaced))
                    .foregroundStyle(.secondary)
                    .lineLimit(3, reservesSpace: false)
                    .truncationMode(.head)
                    .padding(.leading, min(markSide, 30) + Spacing.m)
            }
        }
        .dimmed(terminal.exited != nil)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spokenLabel)
    }

    private var titleText: Text {
        terminal.title.isEmpty ? Text(title) : Text(verbatim: terminal.title)
    }

    private var detail: Text {
        if let exited = terminal.exited {
            return Text(exited.signal.map { "Ended by signal \($0)" } ?? "Exited \(exited.code ?? 0)").foregroundStyle(.secondary)
        }
        if let status, let message = status.msg, !message.isEmpty {
            return Text(verbatim: message).foregroundStyle(status.state == .blocked ? Palette.needsYou : .secondary)
        }
        return Text(folder ?? " ").foregroundStyle(.secondary)
    }

    /// "Needs you. claude, Fix the login test. broski."
    private var spokenLabel: String {
        var sentences: [String] = []
        if let state = status?.state { sentences.append(state.title) }
        sentences.append(title)
        if let message = status?.msg, !message.isEmpty { sentences.append(message) }
        if let folder { sentences.append(folder) }
        if terminal.exited != nil { sentences.append("Exited") }
        return sentences.map { $0.hasSuffix(".") ? $0 : $0 + "." }.joined(separator: " ")
    }
}

/// An agent's mark when the terminal runs one this phone knows, or one that reports its status;
/// else the terminal's own symbol, so a shell is not dressed as an agent.
struct TerminalMark: View {
    let brand: AgentBrand?
    let side: CGFloat

    var body: some View {
        if let brand {
            AgentLogo(brand: brand, side: side)
        } else {
            Image(systemName: "apple.terminal")
                .font(.system(size: side * 0.72))
                .foregroundStyle(.secondary)
                .frame(width: side, height: side)
                .accessibilityHidden(true)
        }
    }
}

extension AgentBrand {
    init?(terminal: MuxTerminal) {
        self.init(agent: terminal.agent, status: terminal.status)
    }

    /// The agent a terminal runs: by its logo when this phone has one (`claude`, `pi`, `agy`), or
    /// by its name when it reports a status (OSC 7501); `nil` for anything else, such as a shell.
    init?(agent: String?, status: MuxStatus?) {
        let reporting = status?.app.flatMap { $0.isEmpty ? nil : $0 }
        guard let agent = reporting ?? agent else { return nil }
        let logo = Logo(program: agent)
        guard logo != nil || reporting != nil else { return nil }
        self.init(backend: agent, name: nil, accentHex: nil, logo: logo)
    }
}

extension AgentBrand.Logo {
    /// The logo of the agent a program's name says.
    init?(program: String) {
        switch program.lowercased() {
        case "claude", "claude-code": self = .claude
        case "pi": self = .pi
        case "agy", "antigravity": self = .antigravity
        default: return nil
        }
    }
}

/// The status column: the orb while working, a dot for blocked (needs you), done and failed,
/// nothing when idle or unknown.
struct TerminalStatusMark: View {
    let state: MuxStatusState?
    @ScaledMetric(relativeTo: .body) private var dot: CGFloat = 10
    @ScaledMetric(relativeTo: .body) private var width: CGFloat = 18

    var body: some View {
        Group {
            if state == .error {
                Circle().fill(Palette.failed).frame(width: dot, height: dot)
            } else {
                StateIndicator(state: state?.inboxState ?? .idle)
            }
        }
        .frame(width: width)
        .accessibilityHidden(true)
    }
}

extension MuxStatusState {
    /// The inbox state it reads as; `error` has none and draws as failed.
    var inboxState: InboxState {
        switch self {
        case .working: .working
        case .blocked: .needsYou
        case .done: .done
        case .idle, .error: .idle
        }
    }

    var title: String {
        self == .error ? "Failed" : inboxState.title
    }
}
