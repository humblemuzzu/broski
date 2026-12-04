import SwiftUI

/// Light, dark or the system's, each shown as a small phone in that look: the chosen one ringed in
/// ink, its name under it.
struct AppearancePicker: View {
    @Binding var selection: Appearance

    var body: some View {
        HStack(spacing: Spacing.m) {
            ForEach(Appearance.allCases) { option in
                Button {
                    selection = option
                } label: {
                    VStack(spacing: Spacing.s) {
                        PhoneThumbnail(appearance: option, selected: option == selection)
                        Text(option.title)
                            .font(.subheadline.weight(option == selection ? .semibold : .regular))
                            .foregroundStyle(option == selection ? .primary : .secondary)
                    }
                    .frame(maxWidth: .infinity)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(option.title)
                .accessibilityAddTraits(option == selection ? [.isButton, .isSelected] : .isButton)
            }
        }
        .padding(.vertical, Spacing.s)
        .haptic(.pickerStep, trigger: selection)
    }
}

/// A phone in miniature: a few rows, the tab bar's capsule, in light, dark, or split across for
/// the system's own.
private struct PhoneThumbnail: View {
    let appearance: Appearance
    let selected: Bool

    private static let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)

    var body: some View {
        ZStack {
            switch appearance {
            case .light: Screen(dark: false)
            case .dark: Screen(dark: true)
            case .system:
                Screen(dark: false)
                Screen(dark: true).mask(Diagonal())
            }
        }
        .frame(width: 66, height: 116)
        .clipShape(Self.shape)
        .overlay { Self.shape.strokeBorder(Color.primary.opacity(0.14), lineWidth: 0.5) }
        .padding(4)
        .overlay {
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .strokeBorder(selected ? Palette.ink : .clear, lineWidth: 2.5)
        }
        .animation(.snappy(duration: 0.2), value: selected)
    }

    private struct Screen: View {
        let dark: Bool

        var body: some View {
            let page = dark ? Color(white: 0.07) : Color(white: 0.98)
            let ink = dark ? Color.white : Color.black
            VStack(alignment: .leading, spacing: 5) {
                Capsule().fill(ink.opacity(0.85)).frame(width: 26, height: 4).padding(.bottom, 3)
                ForEach(0..<3, id: \.self) { index in
                    RoundedRectangle(cornerRadius: 4, style: .continuous)
                        .fill(ink.opacity(dark ? 0.12 : 0.07))
                        .frame(height: 16)
                        .overlay(alignment: .leading) {
                            Capsule().fill(ink.opacity(0.5)).frame(width: CGFloat(28 - index * 5), height: 3).padding(.leading, 6)
                        }
                }
                Spacer(minLength: 0)
                Capsule().fill(ink.opacity(dark ? 0.16 : 0.1)).frame(height: 12)
            }
            .padding(EdgeInsets(top: 12, leading: 7, bottom: 7, trailing: 7))
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(page)
        }
    }

    /// The lower right half, cut corner to corner.
    private nonisolated struct Diagonal: Shape {
        func path(in rect: CGRect) -> Path {
            Path { path in
                path.move(to: CGPoint(x: rect.maxX, y: rect.minY))
                path.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY))
                path.addLine(to: CGPoint(x: rect.minX, y: rect.maxY))
                path.closeSubpath()
            }
        }
    }
}
