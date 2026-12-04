import SwiftUI

/// Settings › Terminal: the type, the colours and the cursor every terminal is drawn with, shown
/// live in a real terminal above them, and the key bar under it. Open terminals change in place.
struct TerminalSettingsScreen: View {
    /// Shown in a sheet from a terminal, with a Done button.
    var closes = false
    @Environment(\.dismiss) private var dismiss
    @AppStorage(TerminalPreference.font) private var font: TerminalFont = .jetBrainsMono
    @AppStorage(TerminalPreference.fontSize) private var storedSize: Double = 0
    @AppStorage(TerminalPreference.theme) private var theme: TerminalThemeChoice = .broski
    @AppStorage(TerminalPreference.cursor) private var cursor: TerminalCursor = .block
    @AppStorage(TerminalPreference.cursorBlinks) private var cursorBlinks = true
    @AppStorage(TerminalPreference.improvesContrast) private var improvesContrast = true

    private var settings: TerminalSettings {
        var settings = TerminalSettings(
            font: font, theme: theme, cursor: cursor, cursorBlinks: cursorBlinks, improvesContrast: improvesContrast)
        if storedSize > 0 { settings.fontSize = Float(storedSize) }
        return settings
    }

    private var size: Binding<Double> {
        Binding(
            get: { Double(settings.fontSize) },
            set: { storedSize = $0 })
    }

    var body: some View {
        Form {
            Section {
                Picker("Font", selection: $font) {
                    ForEach(TerminalFont.allCases) { Text($0.title).tag($0) }
                }
                Stepper(value: size, in: Double(TerminalSettings.fontSizeRange.lowerBound)...Double(TerminalSettings.fontSizeRange.upperBound)) {
                    LabeledContent("Font Size") {
                        Text("\(Int(settings.fontSize)) pt").monospacedDigit()
                    }
                }
                TerminalPreview(settings: settings)
                    .listRowInsets(EdgeInsets(top: Spacing.s, leading: Spacing.s, bottom: Spacing.s, trailing: Spacing.s))
            } header: {
                Text("Typography")
            } footer: {
                Text("Pinch a terminal to change its size; the next one opens at that size too.")
            }

            Section {
                NavigationLink {
                    TerminalThemeScreen()
                } label: {
                    LabeledContent("Theme", value: theme.title)
                }
                Toggle(isOn: $improvesContrast) {
                    Text("Improve Text Contrast")
                    Text("Lightens or darkens text a program colours too close to its background.")
                }
            } header: {
                Text("Colors")
            }

            Section {
                Picker("Cursor Style", selection: $cursor) {
                    ForEach(TerminalCursor.allCases) { Text($0.title).tag($0) }
                }
                Toggle("Blink", isOn: $cursorBlinks)
            } header: {
                Text("Cursor")
            } footer: {
                Text("A program can still ask for another shape, as editors do in insert mode.")
            }

            Section {
                NavigationLink {
                    KeyBarSettingsScreen()
                } label: {
                    Text("Key Bar")
                    Text("Keys, arrow pad and haptics")
                }
            } header: {
                Text("Keyboard")
            }
        }
        .headerProminence(.increased)
        .navigationTitle("Terminal")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if closes {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done", systemImage: "checkmark") { dismiss() }
                }
            }
        }
    }
}
