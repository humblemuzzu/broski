import SwiftUI

/// Settings › Terminal › Key Bar: which keys the bar carries, how they look and feel, and how fast
/// the arrow pad repeats.
struct KeyBarSettingsScreen: View {
    @AppStorage(TerminalPreference.keyBar) private var storedLayout = ""
    @AppStorage(TerminalPreference.keySymbols) private var symbols = true
    @AppStorage(TerminalPreference.keyHaptics) private var haptics = true
    @AppStorage(TerminalPreference.repeatDelay) private var repeatDelay = 0.0
    @AppStorage(TerminalPreference.verticalInterval) private var verticalInterval = 0.0
    @AppStorage(TerminalPreference.horizontalInterval) private var horizontalInterval = 0.0

    private var feel: KeyBarFeel {
        KeyBarFeel(
            symbols: symbols, haptics: haptics, storedDelay: repeatDelay,
            storedVertical: verticalInterval, storedHorizontal: horizontalInterval)
    }

    private var layout: KeyBarLayout { KeyBarLayout.decode(storedLayout) }

    var body: some View {
        Form {
            Section {
                NavigationLink {
                    KeyBarLayoutScreen()
                } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Layout")
                        Text("^[\(layout.items.count) key](inflect: true) · arrange and hide")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                }
                Toggle("Use Symbols", isOn: $symbols)
                Toggle("Haptic Feedback", isOn: $haptics)
            } footer: {
                Text("Symbols draw esc, ctrl, alt and tab as ⎋ ⌃ ⌥ ⇥; off, they're spelled out.")
            }

            Section {
                SecondsStepper(title: "Repeat Delay", detail: "How long to hold before an arrow repeats.", seconds: feel.repeatDelay, range: KeyBarFeel.delayRange, step: 0.05) {
                    repeatDelay = $0
                }
                SecondsStepper(title: "Up and Down", seconds: feel.verticalInterval, range: KeyBarFeel.intervalRange, step: 0.01) {
                    verticalInterval = $0
                }
                SecondsStepper(title: "Left and Right", seconds: feel.horizontalInterval, range: KeyBarFeel.intervalRange, step: 0.01) {
                    horizontalInterval = $0
                }
            } header: {
                Text("Arrow Pad")
            } footer: {
                Text("Drag the pad toward an arrow to press it; keep holding and it repeats. Up and down repeat slower, for menus and history.")
            }

            Section {
                Note(symbol: "control", text: "Tap ctrl or alt, then a key, to send the pair. It lets go after one key; tap it twice to keep it on.")
                Note(symbol: "command", text: "The first key holds the terminal's commands: clear, text size, reset, settings and close.")
                Note(symbol: "keyboard", text: "The bar rides on the keyboard while you type into the terminal. Hide the keyboard and the prompt bar takes its place, to write or dictate a command and run it whole; tap the terminal to type into it again.")
            }
        }
        .headerProminence(.increased)
        .haptic(.pickerStep, trigger: feel)
        .navigationTitle("Key Bar")
        .navigationBarTitleDisplayMode(.inline)
    }
}

/// A time in seconds with its own stepper, two decimals, for the arrow pad.
private struct SecondsStepper: View {
    let title: String
    var detail: String?
    let seconds: Double
    let range: ClosedRange<Double>
    let step: Double
    let set: (Double) -> Void

    var body: some View {
        Stepper(value: Binding(get: { seconds }, set: { set(($0 / step).rounded() * step) }), in: range, step: step) {
            LabeledContent {
                Text("\(seconds, format: .number.precision(.fractionLength(2))) s").monospacedDigit()
            } label: {
                Text(title)
                if let detail { Text(detail) }
            }
        }
    }
}

private struct Note: View {
    let symbol: String
    let text: String

    var body: some View {
        Label {
            Text(text)
                .font(.subheadline)
                .foregroundStyle(.secondary)
        } icon: {
            Image(systemName: symbol)
                .foregroundStyle(.secondary)
        }
    }
}
