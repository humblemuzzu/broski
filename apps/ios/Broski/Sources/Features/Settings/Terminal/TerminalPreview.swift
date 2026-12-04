import GhosttyTerminal
import SwiftUI

/// The terminal's settings drawn by the emulator itself, over a few lines a shell would print, so
/// a font, size, cursor or theme is judged as the terminal will show it. It takes no touches.
struct TerminalPreview: View {
    let settings: TerminalSettings
    @Environment(\.colorScheme) private var colorScheme
    @State private var preview = Preview()

    var body: some View {
        TerminalSurfaceView(context: preview.state)
            .allowsHitTesting(false)
            .frame(height: height)
            .background(Color(preview.background))
            .clipShape(.rect(cornerRadius: Radius.small + Spacing.xs, style: .continuous))
            .accessibilityElement()
            .accessibilityLabel("Preview of the terminal with these settings")
            .onChange(of: settings, initial: true) { _, settings in preview.apply(settings) }
            .onChange(of: colorScheme, initial: true) { _, scheme in
                preview.state.controller.setColorScheme(scheme == .dark ? .dark : .light)
            }
            .onReceive(preview.state.$backgroundColor) { preview.background = $0 }
            .animation(.snappy(duration: 0.2), value: height)
    }

    /// Five lines at the chosen size and the padding around them.
    private var height: CGFloat { CGFloat(settings.fontSize) * 1.7 * 5 + 24 }

    @Observable
    final class Preview {
        @ObservationIgnored let state: TerminalViewState
        var background: TerminalColor

        /// The sample is cut to the width rather than wrapped, so its five lines always show, and is
        /// printed again at each new width.
        init() {
            let redraw = SampleRedraw()
            let session = InMemoryTerminalSession(write: { _ in }, resize: { redraw.request(columns: Int($0.columns)) })
            redraw.session = session
            let settings = TerminalSettings.current()
            state = TerminalViewState(theme: settings.terminalTheme, terminalConfiguration: settings.configuration)
            state.configuration = TerminalSurfaceOptions(backend: .inMemory(session), fontSize: settings.fontSize)
            background = state.backgroundColor
            session.receiveReplay(Data(Self.sample(columns: 80).utf8))
        }

        func apply(_ settings: TerminalSettings) {
            state.controller.setTheme(settings.terminalTheme)
            state.controller.setTerminalConfiguration(settings.configuration)
            if state.fontSize != settings.fontSize {
                state.performBindingAction("set_font_size:\(String(format: "%g", settings.fontSize))")
            }
        }

        /// Each line as runs of an SGR style and the text drawn in it.
        private nonisolated static let lines: [[(style: String, text: String)]] = [
            [("32", "sam@studio"), ("0", ":"), ("34", "~"), ("0", "$ git status -s")],
            [("33", " M"), ("0", " apps/ios/Sources/App.swift")],
            [("31", " D"), ("0", " docs/old-notes.md")],
            [("35", "->"), ("0", " != => "), ("1", "bold"), ("0", " "), ("3", "italic"), ("0", " "), ("36", "0x1F")],
            [("32", "sam@studio"), ("0", ":"), ("34", "~"), ("0", "$ ")],
        ]

        nonisolated static func sample(columns: Int) -> String {
            lines.map { runs in
                var room = max(columns, 1)
                var line = ""
                for run in runs where room > 0 {
                    line += "\u{1B}[\(run.style)m" + run.text.prefix(room)
                    room -= min(room, run.text.count)
                }
                return line + "\u{1B}[0m"
            }
            .joined(separator: "\r\n")
        }

        private nonisolated final class SampleRedraw: @unchecked Sendable {
            weak var session: InMemoryTerminalSession?

            func request(columns: Int) {
                let screen = "\u{1B}[H\u{1B}[2J\u{1B}[3J" + Preview.sample(columns: columns)
                DispatchQueue.main.async { [weak self] in
                    self?.session?.receive(Data(screen.utf8))
                }
            }
        }
    }
}
