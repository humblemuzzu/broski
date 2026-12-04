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

        init() {
            let session = InMemoryTerminalSession(write: { _ in }, resize: { _ in })
            let settings = TerminalSettings.current()
            state = TerminalViewState(theme: settings.terminalTheme, terminalConfiguration: settings.configuration)
            state.configuration = TerminalSurfaceOptions(backend: .inMemory(session), fontSize: settings.fontSize)
            background = state.backgroundColor
            session.receiveReplay(Data(Self.sample.utf8))
        }

        func apply(_ settings: TerminalSettings) {
            state.controller.setTheme(settings.terminalTheme)
            state.controller.setTerminalConfiguration(settings.configuration)
            if state.fontSize != settings.fontSize {
                state.performBindingAction("set_font_size:\(String(format: "%g", settings.fontSize))")
            }
        }

        private static let sample = [
            "\u{1B}[32msam@studio\u{1B}[0m:\u{1B}[34m~/broski\u{1B}[0m$ git status --short",
            "\u{1B}[33m M\u{1B}[0m apps/ios/Sources/App.swift",
            "\u{1B}[31m D\u{1B}[0m docs/old-notes.md",
            "\u{1B}[35m->\u{1B}[0m != => \u{1B}[1mbold\u{1B}[0m \u{1B}[3mitalic\u{1B}[0m \u{1B}[36m0x1F\u{1B}[0m",
            "\u{1B}[32msam@studio\u{1B}[0m:\u{1B}[34m~/broski\u{1B}[0m$ ",
        ].joined(separator: "\r\n")
    }
}
