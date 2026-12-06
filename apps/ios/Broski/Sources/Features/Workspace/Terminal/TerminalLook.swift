import GhosttyTerminal
import GhosttyTheme
import SwiftUI
import UIKit

extension TerminalSettings {
    /// The emulator's padding inside its frame on each side, in points.
    nonisolated static let padding = CGSize(width: 10, height: 6)

    /// The emulator's configuration for these settings, over the package's defaults.
    var configuration: TerminalConfiguration {
        TerminalConfiguration { builder in
            if let family = font.family { builder.withFontFamily(family) }
            builder.withFontSize(fontSize)
            builder.withCursorStyle(cursor.ghostty)
            builder.withCursorStyleBlink(cursorBlinks)
            builder.withMinimumContrast(improvesContrast ? 1.6 : 1)
            builder.withWindowPaddingX(Int(Self.padding.width))
            builder.withWindowPaddingY(Int(Self.padding.height))
        }
    }

    var terminalTheme: TerminalTheme {
        TerminalTheme(
            light: theme.definition(dark: false).toTerminalConfiguration(),
            dark: theme.definition(dark: true).toTerminalConfiguration())
    }
}

extension TerminalFont {
    /// The family the emulator asks the system for; `nil` for JetBrains Mono, the one it carries
    /// itself. The system's monospaced face goes by a private name, read from the system.
    var family: String? {
        switch self {
        case .jetBrainsMono: nil
        case .sfMono: UIFont.monospacedSystemFont(ofSize: 13, weight: .regular).familyName
        case .menlo: "Menlo"
        case .courier: "Courier New"
        }
    }
}

extension TerminalCursor {
    var ghostty: TerminalCursorStyle {
        switch self {
        case .block: .block
        case .bar: .bar
        case .underline: .underline
        }
    }
}

extension TerminalThemeChoice {
    /// The palette drawn in this appearance. A catalog name the pinned package dropped falls back
    /// to Broski's own, so a theme never draws as nothing.
    func definition(dark: Bool) -> GhosttyThemeDefinition {
        guard let names = catalogNames,
              let found = GhosttyThemeCatalog.theme(named: dark ? names.dark : names.light)
        else { return dark ? Self.broskiDark : Self.broskiLight }
        return found
    }

    func swatch(dark: Bool) -> TerminalSwatch {
        TerminalSwatch(definition(dark: dark))
    }

    /// The app's graphite under the emulator's standard colours.
    private static let broskiDark = GhosttyThemeDefinition(
        name: "Broski Dark", background: "111114", foreground: "f2f2f7",
        cursorColor: "e5e5ea", cursorText: "111114",
        selectionBackground: "3a3a3c", selectionForeground: "f2f2f7",
        palette: [
            0: "1d1f21", 1: "cc6566", 2: "b6bd68", 3: "f0c674", 4: "82a2be", 5: "b294bb", 6: "8abeb7", 7: "c4c8c6",
            8: "666666", 9: "d54e53", 10: "b9ca4b", 11: "e7c547", 12: "7aa6da", 13: "c397d8", 14: "70c0b1", 15: "eaeaea",
        ])

    /// White under colours dark enough to read on it.
    private static let broskiLight = GhosttyThemeDefinition(
        name: "Broski Light", background: "ffffff", foreground: "1c1c1e",
        cursorColor: "1c1c1e", cursorText: "ffffff",
        selectionBackground: "d1d1d6", selectionForeground: "1c1c1e",
        palette: [
            0: "24292f", 1: "cf222e", 2: "116329", 3: "4d2d00", 4: "0969da", 5: "8250df", 6: "1b7c83", 7: "6e7781",
            8: "57606a", 9: "a40e26", 10: "1a7f37", 11: "633c01", 12: "218bff", 13: "a475f9", 14: "3192aa", 15: "8c959f",
        ])
}

/// A theme's colours as its card draws them: the page, the text, and the six hues programs use.
struct TerminalSwatch {
    let background: Color
    let foreground: Color
    let cursor: Color
    let hues: [Color]
    let isDark: Bool

    init(_ definition: GhosttyThemeDefinition) {
        background = Color(hex: definition.background)
        foreground = Color(hex: definition.foreground)
        cursor = Color(hex: definition.cursorColor ?? definition.foreground)
        hues = (1...6).map { Color(hex: definition.palette[$0] ?? definition.foreground) }
        isDark = definition.isDark
    }
}

private extension Color {
    /// `rrggbb`, with or without its `#`.
    init(hex: String) {
        let digits = hex.hasPrefix("#") ? String(hex.dropFirst()) : hex
        let value = UInt32(digits.prefix(6), radix: 16) ?? 0
        self.init(
            .sRGB,
            red: Double((value >> 16) & 0xFF) / 255,
            green: Double((value >> 8) & 0xFF) / 255,
            blue: Double(value & 0xFF) / 255)
    }
}
