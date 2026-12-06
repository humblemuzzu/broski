import BroskiCore
import SwiftUI

/// One session, every one alike: the agent's mark, the title on one line, whether it is pinned or
/// muted, how long ago, and its state in a column of its own (a dot for needs you and done, the orb
/// while working), so the ages line up down the list. One that needs the person says what it asks on
/// a short second line. A session on a machine that is not reachable, or known only from the cached
/// inbox, stays listed, dimmed, with the machine's status in place of the ask.
struct InboxRowView: View {
    let row: InboxRow
    let brand: AgentBrand
    let machine: MachineSummary?
    var showsMachine = false
    var pinned = false
    var muted = false

    private var title: String { row.title ?? "Untitled session" }
    private var folder: String? { row.cwd.map { URL(fileURLWithPath: $0).lastPathComponent } }
    private var reachable: Bool { (machine?.isReady ?? false) && !row.cached }

    var body: some View {
        InboxRowLayout(
            title: Text(title), detail: detail,
            symbols: [pinned ? "pin.fill" : nil, muted ? "bell.slash" : nil].compactMap(\.self),
            date: Date(unixMilliseconds: row.updatedAt), place: place, spokenLabel: spokenLabel, isDimmed: !reachable
        ) { side in
            AgentLogo(brand: brand, side: side)
        } state: {
            StateIndicator(state: row.state)
        }
    }

    /// What the agent asks, or why its Mac cannot be reached.
    private var detail: Text? {
        if let ask = row.askLine(agent: brand.name) { return Text(ask).foregroundStyle(Palette.needsYou) }
        guard !reachable, let machine else { return nil }
        return Text(machine.line).foregroundStyle(.secondary)
    }

    /// "broski", or "MacBook · broski" with several Macs paired.
    private var place: String {
        [showsMachine ? MachineName.display(row.machineName) : nil, folder].compactMap(\.self).joined(separator: " · ")
    }

    /// "Needs you. Claude Code wants to run npm test. MacBook, broski."
    private var spokenLabel: String {
        let what = row.askLine(agent: brand.name)
        var sentences = [row.state.title, what ?? "\(brand.name), \(title)"]
        let location = [showsMachine ? MachineName.display(row.machineName) : nil, folder].compactMap(\.self)
        if !location.isEmpty { sentences.append(location.joined(separator: ", ")) }
        if !reachable, let machine { sentences.append(machine.line) }
        if pinned { sentences.append("Pinned") }
        if muted { sentences.append("Muted") }
        return sentences.spoken
    }
}

/// What every inbox row draws alike, a session's or a terminal's: its mark, the title on one line,
/// a short second line when there is something to say, small marks (pinned, muted, a terminal), a
/// short age, and the state in a column of its own. At the accessibility sizes the mark and state
/// sit above the text, which takes the whole width and wraps rather than truncates.
struct InboxRowLayout<Mark: View, State: View>: View {
    let title: Text
    let detail: Text?
    let symbols: [String]
    let date: Date
    /// Where it runs, which only the accessibility sizes have room to say.
    let place: String
    let spokenLabel: String
    let isDimmed: Bool
    @ViewBuilder let mark: (CGFloat) -> Mark
    @ViewBuilder let state: () -> State
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .body) private var markSide: CGFloat = 22
    @ScaledMetric(relativeTo: .body) private var largeMarkSide: CGFloat = 36

    var body: some View {
        Group {
            if typeSize.isAccessibilitySize {
                stacked
            } else {
                line
            }
        }
        .dimmed(isDimmed)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spokenLabel)
    }

    private var line: some View {
        HStack(spacing: Spacing.m) {
            mark(min(markSide, 30))
            VStack(alignment: .leading, spacing: Spacing.xxs) {
                title.lineLimit(1)
                detail?.font(.footnote).lineLimit(1)
            }
            Spacer(minLength: Spacing.s)
            if !symbols.isEmpty { marks }
            ShortAge(date: date)
                .font(.subheadline)
                .foregroundStyle(.secondary)
            state()
        }
        .frame(minHeight: 30)
    }

    private var stacked: some View {
        VStack(alignment: .leading, spacing: Spacing.xs) {
            HStack {
                mark(min(largeMarkSide, 56))
                Spacer()
                state()
            }
            title.font(.rowTitle)
            detail?.font(.subheadline)
            HStack(spacing: Spacing.xs) {
                RelativeTime(date: date)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                if !symbols.isEmpty { marks }
            }
            if !place.isEmpty {
                Text(place).font(.footnote).foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, Spacing.xxs)
    }

    private var marks: some View {
        HStack(spacing: Spacing.xxs) {
            ForEach(symbols, id: \.self) { Image(systemName: $0) }
        }
        .font(.caption2)
        .foregroundStyle(.secondary)
    }
}

extension [String] {
    /// Sentences for VoiceOver, each ending in a full stop.
    var spoken: String {
        map { $0.hasSuffix(".") || $0.hasSuffix("…") ? $0 : $0 + "." }.joined(separator: " ")
    }
}
