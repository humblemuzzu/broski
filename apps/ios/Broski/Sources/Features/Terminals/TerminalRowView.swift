import BroskiCore
import SwiftUI

/// One terminal, in the inbox's row anatomy: the agent's mark (or a terminal tile for a shell), the
/// space or session it belongs to on one line, what its agent says or where it runs under it, how
/// long since its status last changed, and its state in a column of its own. Program text is drawn
/// as written, never as markdown.
struct TerminalRowView: View {
    let terminal: MuxTerminal
    var groupPath: [String] = []
    var showsDivider = false
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .body) private var scaledMark: CGFloat = 36

    private var markSide: CGFloat { min(scaledMark, 56) }

    var body: some View {
        let content = terminal.presentation(inGroup: groupPath, agentName: terminal.brand?.name)
        Group {
            if typeSize.isAccessibilitySize {
                stacked(content)
            } else {
                line(content)
            }
        }
        .padding(.vertical, Spacing.m)
        .overlay(alignment: .top) {
            if showsDivider {
                Rectangle()
                    .fill(Palette.hairline)
                    .frame(height: 0.5)
                    .padding(.leading, typeSize.isAccessibilitySize ? 0 : markSide + Spacing.m)
            }
        }
        .dimmed(terminal.exited != nil)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spokenLabel(content))
    }

    private func line(_ content: TerminalRowPresentation) -> some View {
        HStack(spacing: Spacing.m) {
            TerminalMark(brand: terminal.brand, side: markSide)
            VStack(alignment: .leading, spacing: Spacing.xxs) {
                Text(verbatim: content.title)
                    .font(.body.weight(.medium))
                    .lineLimit(1)
                if let detail = content.detail {
                    detailText(detail, urgent: content.urgent)
                        .font(.subheadline)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: Spacing.s)
            ageAndState
        }
        .frame(minHeight: markSide)
    }

    private func stacked(_ content: TerminalRowPresentation) -> some View {
        VStack(alignment: .leading, spacing: Spacing.xs) {
            HStack(spacing: Spacing.s) {
                TerminalMark(brand: terminal.brand, side: markSide)
                Spacer(minLength: Spacing.s)
                ageAndState
            }
            Text(verbatim: content.title)
                .font(.body.weight(.medium))
                .lineLimit(2)
            if let detail = content.detail {
                detailText(detail, urgent: content.urgent)
                    .font(.subheadline)
                    .lineLimit(3)
            }
        }
    }

    private func detailText(_ detail: String, urgent: Bool) -> Text {
        Text(verbatim: detail)
            .foregroundStyle(urgent ? Palette.needsYou : .secondary)
    }

    @ViewBuilder
    private var ageAndState: some View {
        if let status = terminal.status {
            ShortAge(date: Date(unixMilliseconds: Int64(clamping: status.atMs)))
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        TerminalStatusMark(state: terminal.status?.state)
        Image(systemName: "chevron.right")
            .font(.footnote.weight(.semibold))
            .foregroundStyle(.tertiary)
    }

    /// "Working. broski. Redesign the terminal list. broski."
    private func spokenLabel(_ content: TerminalRowPresentation) -> String {
        var sentences: [String] = []
        if let state = terminal.status?.state { sentences.append(state.title) }
        sentences.append(content.title)
        if let detail = content.detail { sentences.append(detail) }
        if let folder, folder != content.title { sentences.append(folder) }
        if terminal.exited != nil { sentences.append("Exited") }
        return sentences.map { $0.hasSuffix(".") || $0.hasSuffix("…") ? $0 : $0 + "." }.joined(separator: " ")
    }

    private var folder: String? {
        guard let cwd = terminal.cwd, !cwd.isEmpty else { return nil }
        return URL(fileURLWithPath: cwd).lastPathComponent
    }
}

/// An agent's mark when the terminal runs one this phone knows, or one that reports its status;
/// else a terminal tile, so a shell is not dressed as an agent.
struct TerminalMark: View {
    let brand: AgentBrand?
    let side: CGFloat

    var body: some View {
        if let brand {
            AgentLogo(brand: brand, side: side)
        } else {
            let shape = RoundedRectangle(cornerRadius: side * 0.28, style: .continuous)
            Image(systemName: "apple.terminal")
                .font(.system(size: side * 0.48, weight: .medium))
                .foregroundStyle(.secondary)
                .frame(width: side, height: side)
                .background(shape.fill(Palette.terminalMark))
                .overlay { shape.strokeBorder(Color.primary.opacity(0.06), lineWidth: max(0.5, side / 80)) }
                .accessibilityHidden(true)
        }
    }
}

extension MuxTerminal {
    var brand: AgentBrand? { AgentBrand(terminal: self) }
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
        let name: String? = switch logo {
        case .claude: "Claude Code"
        case .pi: "Pi"
        case .antigravity: "Antigravity"
        case nil: reporting
        }
        self.init(backend: agent, name: name, accentHex: nil, logo: logo)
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
