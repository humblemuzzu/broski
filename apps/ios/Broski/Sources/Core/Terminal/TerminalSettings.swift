import Foundation

/// The terminal's look and its key bar, in `UserDefaults` (`@AppStorage`) under these keys. Every
/// terminal reads them when it opens and again when one changes.
nonisolated enum TerminalPreference {
    /// Points; 0 is the standard size. Pinching a terminal writes it too. The same key as
    /// `Preference.terminalFontSize`, which terminals have kept since before these settings.
    static let fontSize = "terminal.fontSize"
    static let font = "terminal.font"
    static let theme = "terminal.theme"
    static let cursor = "terminal.cursor"
    static let cursorBlinks = "terminal.cursorBlinks"
    static let improvesContrast = "terminal.improvesContrast"
    /// `KeyBarLayout` as JSON.
    static let keyBar = "terminal.keyBar"
    static let keySymbols = "terminal.keySymbols"
    static let keyHaptics = "terminal.keyHaptics"
    /// Seconds a joystick is held in one direction before its arrow repeats.
    static let repeatDelay = "terminal.repeatDelay"
    static let verticalInterval = "terminal.verticalInterval"
    static let horizontalInterval = "terminal.horizontalInterval"
    /// The compose sheet's last commands, as a JSON list.
    static let recentCommands = "terminal.recentCommands"
    static let composeReturns = "terminal.composeReturns"
}

nonisolated enum TerminalFont: String, CaseIterable, Identifiable {
    case jetBrainsMono
    case sfMono
    case menlo
    case courier

    var id: Self { self }

    var title: String {
        switch self {
        case .jetBrainsMono: "JetBrains Mono"
        case .sfMono: "SF Mono"
        case .menlo: "Menlo"
        case .courier: "Courier New"
        }
    }
}

nonisolated enum TerminalCursor: String, CaseIterable, Identifiable {
    case block
    case bar
    case underline

    var id: Self { self }

    var title: String {
        switch self {
        case .block: "Block"
        case .bar: "Bar"
        case .underline: "Underline"
        }
    }
}

/// A theme as a light and a dark palette from Ghostty's catalog, picked by the appearance; Broski's
/// own is the app's neutral greys with the emulator's standard colours.
nonisolated enum TerminalThemeChoice: String, CaseIterable, Identifiable {
    case broski
    case github
    case xcode
    case catppuccin
    case tokyoNight
    case rosePine
    case gruvbox
    case nord
    case everforest
    case kanagawa
    case flexoki
    case solarized
    case one
    case ayu

    var id: Self { self }

    var title: String {
        switch self {
        case .broski: "Broski"
        case .github: "GitHub"
        case .xcode: "Xcode"
        case .catppuccin: "Catppuccin"
        case .tokyoNight: "Tokyo Night"
        case .rosePine: "Rosé Pine"
        case .gruvbox: "Gruvbox"
        case .nord: "Nord"
        case .everforest: "Everforest"
        case .kanagawa: "Kanagawa"
        case .flexoki: "Flexoki"
        case .solarized: "Solarized"
        case .one: "One"
        case .ayu: "Ayu"
        }
    }

    /// The catalog's names for the light and the dark palette; `nil` for Broski's own.
    var catalogNames: (light: String, dark: String)? {
        switch self {
        case .broski: nil
        case .github: ("GitHub Light Default", "GitHub Dark Default")
        case .xcode: ("Xcode Light", "Xcode Dark")
        case .catppuccin: ("Catppuccin Latte", "Catppuccin Mocha")
        case .tokyoNight: ("TokyoNight Day", "TokyoNight")
        case .rosePine: ("Rose Pine Dawn", "Rose Pine")
        case .gruvbox: ("Gruvbox Light", "Gruvbox Dark")
        case .nord: ("Nord Light", "Nord")
        case .everforest: ("Everforest Light Med", "Everforest Dark Hard")
        case .kanagawa: ("Kanagawa Lotus", "Kanagawa Wave")
        case .flexoki: ("Flexoki Light", "Flexoki Dark")
        case .solarized: ("iTerm2 Solarized Light", "iTerm2 Solarized Dark")
        case .one: ("Atom One Light", "Atom One Dark")
        case .ayu: ("Ayu Light", "Ayu")
        }
    }
}

/// What a terminal is drawn with, read when it opens and whenever a setting changes.
nonisolated struct TerminalSettings: Equatable, Sendable {
    static let standardFontSize: Float = 13
    static let fontSizeRange: ClosedRange<Float> = 8...24

    var font: TerminalFont = .jetBrainsMono
    var fontSize: Float = standardFontSize
    var theme: TerminalThemeChoice = .broski
    var cursor: TerminalCursor = .block
    var cursorBlinks = true
    var improvesContrast = true

    static func current(_ defaults: UserDefaults = .standard) -> TerminalSettings {
        let size = Float(defaults.double(forKey: TerminalPreference.fontSize))
        return TerminalSettings(
            font: defaults.string(forKey: TerminalPreference.font).flatMap(TerminalFont.init) ?? .jetBrainsMono,
            fontSize: size > 0 ? min(max(size, fontSizeRange.lowerBound), fontSizeRange.upperBound) : standardFontSize,
            theme: defaults.string(forKey: TerminalPreference.theme).flatMap(TerminalThemeChoice.init) ?? .broski,
            cursor: defaults.string(forKey: TerminalPreference.cursor).flatMap(TerminalCursor.init) ?? .block,
            cursorBlinks: defaults.object(forKey: TerminalPreference.cursorBlinks) as? Bool ?? true,
            improvesContrast: defaults.object(forKey: TerminalPreference.improvesContrast) as? Bool ?? true)
    }
}

/// How the key bar behaves: its labels, its haptics and the joystick's timing.
nonisolated struct KeyBarFeel: Equatable, Sendable {
    static let delayRange = 0.2...1.0
    static let intervalRange = 0.03...0.5

    static let standardDelay = 0.45
    static let standardVertical = 0.22
    static let standardHorizontal = 0.08

    var symbols: Bool
    var haptics: Bool
    var repeatDelay: Double
    var verticalInterval: Double
    var horizontalInterval: Double

    /// From what is stored, where 0 is a time never set.
    init(symbols: Bool = true, haptics: Bool = true, storedDelay: Double = 0, storedVertical: Double = 0, storedHorizontal: Double = 0) {
        func seconds(_ stored: Double, _ fallback: Double, _ range: ClosedRange<Double>) -> Double {
            stored > 0 ? min(max(stored, range.lowerBound), range.upperBound) : fallback
        }
        self.symbols = symbols
        self.haptics = haptics
        repeatDelay = seconds(storedDelay, Self.standardDelay, Self.delayRange)
        verticalInterval = seconds(storedVertical, Self.standardVertical, Self.intervalRange)
        horizontalInterval = seconds(storedHorizontal, Self.standardHorizontal, Self.intervalRange)
    }
}
