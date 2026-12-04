import SwiftUI

/// Settings › Terminal › Theme: every theme as its light and its dark palette side by side, the
/// terminal taking the one that matches the appearance.
struct TerminalThemeScreen: View {
    @AppStorage(TerminalPreference.theme) private var theme: TerminalThemeChoice = .broski

    var body: some View {
        List {
            Section {
                ForEach(TerminalThemeChoice.allCases) { choice in
                    Button {
                        theme = choice
                    } label: {
                        ThemeRow(choice: choice, selected: choice == theme)
                    }
                    .buttonStyle(.plain)
                }
            } footer: {
                Text("Light or dark follows Appearance. Palettes come from Ghostty's theme catalog.")
            }
        }
        .haptic(.pickerStep, trigger: theme)
        .navigationTitle("Theme")
        .navigationBarTitleDisplayMode(.inline)
    }
}

private struct ThemeRow: View {
    let choice: TerminalThemeChoice
    let selected: Bool

    var body: some View {
        HStack(spacing: Spacing.m) {
            HStack(spacing: Spacing.xs + Spacing.xxs) {
                ThemeCard(swatch: choice.swatch(dark: false))
                ThemeCard(swatch: choice.swatch(dark: true))
            }
            Text(choice.title)
                .frame(maxWidth: .infinity, alignment: .leading)
            Image(systemName: "checkmark")
                .font(.body.weight(.semibold))
                .opacity(selected ? 1 : 0)
                .accessibilityHidden(true)
        }
        .padding(.vertical, Spacing.xxs)
        .contentShape(.rect)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(choice.title)
        .accessibilityAddTraits(selected ? [.isButton, .isSelected] : .isButton)
    }
}

/// A palette in miniature: "Aa" and a cursor in its text colour on its page, its hues beneath.
private struct ThemeCard: View {
    let swatch: TerminalSwatch

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.xs + Spacing.xxs) {
            HStack(spacing: Spacing.xxs) {
                Text("Aa")
                    .font(.system(size: 15, weight: .medium, design: .monospaced))
                    .foregroundStyle(swatch.foreground)
                RoundedRectangle(cornerRadius: 1)
                    .fill(swatch.cursor)
                    .frame(width: 7, height: 14)
            }
            HStack(spacing: 3) {
                ForEach(swatch.hues.indices, id: \.self) { index in
                    Circle().fill(swatch.hues[index]).frame(width: 6, height: 6)
                }
            }
        }
        .padding(.horizontal, Spacing.s)
        .padding(.vertical, Spacing.s - Spacing.xxs)
        .frame(width: 68, alignment: .leading)
        .background(swatch.background, in: .rect(cornerRadius: Radius.small + Spacing.xxs, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: Radius.small + Spacing.xxs, style: .continuous)
                .strokeBorder(Color.primary.opacity(0.12), lineWidth: 0.5)
        }
    }
}
