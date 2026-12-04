import SwiftUI

/// A settings row: its symbol on a graphite tile, the title, and the current value in grey before
/// the chevron its link adds.
struct SettingsRow: View {
    let title: String
    let symbol: String
    var value: String?

    var body: some View {
        HStack(spacing: Spacing.m) {
            SettingsIcon(symbol: symbol)
            Text(title)
            Spacer(minLength: Spacing.s)
            if let value {
                Text(value)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(title)
        .accessibilityValue(value ?? "")
    }
}

/// A white symbol on a continuous-corner tile of graphite, lit from above by a hairline: every
/// row the same neutral, so the symbols tell them apart and colour stays for what needs it.
struct SettingsIcon: View {
    let symbol: String
    @Environment(\.colorScheme) private var colorScheme
    @ScaledMetric(relativeTo: .body) private var side: CGFloat = 30

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: side * 0.26, style: .continuous)
        Image(systemName: symbol)
            .font(.system(size: side * 0.48, weight: .semibold))
            .foregroundStyle(.white)
            .frame(width: side, height: side)
            .background(LinearGradient(colors: graphite, startPoint: .top, endPoint: .bottom), in: shape)
            .overlay { shape.strokeBorder(Color.white.opacity(colorScheme == .dark ? 0.14 : 0.22), lineWidth: 0.5) }
            .accessibilityHidden(true)
    }

    private var graphite: [Color] {
        colorScheme == .dark
            ? [Color(white: 0.42), Color(white: 0.28)]
            : [Color(white: 0.56), Color(white: 0.40)]
    }
}
