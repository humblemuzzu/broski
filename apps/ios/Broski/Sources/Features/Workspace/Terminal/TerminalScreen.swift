import BroskiCore
import GhosttyTerminal
import SwiftUI

/// A real terminal on the machine: Ghostty's emulator fed by the terminal's bytes, under the
/// program's title and the folder it runs in, over the key bar. Pinch changes the font size,
/// which the next terminal keeps; Settings › Terminal changes the rest, in place.
struct TerminalScreen: View {
    @State private var model: TerminalModel
    @State private var title = ""
    @State private var background: Color
    @State private var composing = false
    @State private var showingSettings = false
    @State private var confirmingClose = false
    @AppStorage(Preference.terminalFontSize) private var fontSize: Double = 0
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.workspaceReachable) private var reachable
    @Environment(\.dismiss) private var dismiss

    init(machine: Machine, start: TerminalModel.Start, requests: WorkspaceRequests) {
        let model = TerminalModel(
            start: start, requests: requests, settings: .current(),
            attach: { try machine.terminal(id: $0) })
        _model = State(initialValue: model)
        _background = State(initialValue: Color(model.state.backgroundColor))
    }

    var body: some View {
        TerminalSurfaceView(context: model.state)
            .accessibilityLabel("Terminal")
            .accessibilityIdentifier("terminal")
            .ignoresSafeArea(.container, edges: .bottom)
            .safeAreaInset(edge: .top, spacing: 0) { statusStrip }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                TerminalKeyBar(state: model.state, actions: actions)
                    .disabled(model.phase != .attached)
            }
            .navigationTitle(title.isEmpty ? "Terminal" : title)
            .navigationSubtitle(model.folder.map(\.lastPathComponent) ?? "")
            .navigationBarTitleDisplayMode(.inline)
            .background(background.ignoresSafeArea())
            .tint(Palette.ink)
            .toolbar(.hidden, for: .tabBar)
            .task(id: active) {
                if active { await model.show() } else { model.hide() }
            }
            .task { await model.loadFolder() }
            .task(id: colorScheme) {
                model.applyColorScheme(colorScheme)
            }
            .onDisappear { model.hide() }
            .onReceive(model.state.$title) { title = $0 }
            .onReceive(model.state.$backgroundColor) { color in
                withAnimation(.easeOut(duration: 0.2)) { background = Color(color) }
            }
            .onReceive(model.state.$fontSize) { size in
                if let size { fontSize = Double(size) }
            }
            .onReceive(NotificationCenter.default.publisher(for: UserDefaults.didChangeNotification)) { _ in
                model.apply(.current())
            }
            .sheet(isPresented: $composing) {
                TerminalComposeSheet { text, pressReturn in
                    model.state.paste(text: text)
                    if pressReturn { model.state.sendKey(.enter) }
                }
            }
            .sheet(isPresented: $showingSettings) {
                NavigationStack {
                    TerminalSettingsScreen(closes: true)
                }
                .tint(Palette.ink)
            }
            .confirmationDialog("Close this terminal?", isPresented: $confirmingClose, titleVisibility: .visible) {
                Button("Close Terminal", role: .destructive) {
                    Task { if await model.close() { dismiss() } }
                }
            } message: {
                Text("Its program ends on your Mac.")
            }
    }

    private var actions: TerminalBarActions {
        TerminalBarActions(
            compose: { composing = true },
            settings: { showingSettings = true },
            close: { confirmingClose = true })
    }

    /// Attached only while on screen, in front, and reachable; a backgrounded app keeps no pull.
    private var active: Bool { scenePhase == .active && reachable }

    @ViewBuilder
    private var statusStrip: some View {
        switch model.phase {
        case .opening:
            TerminalNote(text: "Opening…", symbol: "hourglass")
        case .attached:
            if let problem = model.problem {
                Banner(problem: problem).padding(Spacing.s)
            }
        case .detached, .ended(.detached):
            Banner(style: .info, message: "This terminal is open somewhere else.") {
                Button("Show It Here") { Task { await model.show() } }
            }
            .padding(Spacing.s)
        case .ended(.exited(let code, let signal)):
            TerminalNote(text: exitText(code: code, signal: signal), symbol: "stop.circle")
        case .ended(.failed(let message)):
            TerminalNote(text: message, symbol: "exclamationmark.triangle")
        case .failed(let problem):
            Banner(problem: problem).padding(Spacing.s)
        }
    }

    private func exitText(code: Int64?, signal: String?) -> String {
        if let signal { return "Ended by \(signal)" }
        if let code { return code == 0 ? "Exited" : "Exited with code \(code)" }
        return "Exited"
    }
}

private struct TerminalNote: View {
    let text: String
    let symbol: String

    var body: some View {
        Label(text, systemImage: symbol)
            .font(.footnote.weight(.medium))
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity)
            .padding(.vertical, Spacing.s)
    }
}
