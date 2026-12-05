import BroskiCore
import GhosttyTerminal
import SwiftUI

/// A real terminal on the machine: Ghostty's emulator fed by the terminal's bytes, under the
/// program's title and the folder it runs in. While the terminal has the keyboard the key bar rides
/// on it; otherwise the prompt bar waits under the terminal, to write or dictate a command and run
/// it whole. Pinch changes the font size, which the next terminal keeps; Settings › Terminal changes
/// the rest, in place.
struct TerminalScreen: View {
    let machine: Machine
    let machineId: String
    @State private var model: TerminalModel
    @State private var title = ""
    @State private var background: Color
    @State private var typing = false
    @State private var writing = false
    @State private var draft = ComposerDraft()
    @State private var showingSettings = false
    @State private var confirmingClose = false
    @AppStorage(Preference.terminalFontSize) private var fontSize: Double = 0
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.workspaceReachable) private var reachable
    @Environment(\.dismiss) private var dismiss

    init(machine: Machine, machineId: String, start: TerminalModel.Start, requests: WorkspaceRequests) {
        self.machine = machine
        self.machineId = machineId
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
            .safeAreaInset(edge: .top, spacing: 0) { statusStrip }
            .safeAreaInset(edge: .bottom, spacing: 0) { bottomBar }
            .animation(.snappy(duration: 0.25), value: typing)
            .navigationTitle(title.isEmpty ? "Terminal" : title)
            .navigationSubtitle(model.folder.map(\.lastPathComponent) ?? "")
            .navigationBarTitleDisplayMode(.inline)
            .background(background.ignoresSafeArea())
            .inkTint()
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
            .onReceive(model.state.$isFocused) { typing = $0 }
            .onReceive(model.state.$backgroundColor) { color in
                withAnimation(.easeOut(duration: 0.2)) { background = Color(color) }
            }
            .onReceive(model.state.$fontSize) { size in
                if let size { fontSize = Double(size) }
            }
            .onReceive(NotificationCenter.default.publisher(for: UserDefaults.didChangeNotification)) { _ in
                model.apply(.current())
            }
            .sheet(isPresented: $showingSettings) {
                NavigationStack {
                    TerminalSettingsScreen(closes: true)
                }
                .inkTint()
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
            settings: { showingSettings = true },
            close: { confirmingClose = true })
    }

    @ViewBuilder
    private var bottomBar: some View {
        if typing {
            TerminalKeyBar(state: model.state, actions: actions)
                .disabled(model.phase != .attached)
                .transition(.move(edge: .bottom).combined(with: .opacity))
        } else {
            PromptBar(
                id: "terminal:\(machineId)", isEnabled: model.phase == .attached,
                draft: $draft, focus: $writing, folder: model.folder.map { PromptFolder(machine: machine, machineId: machineId, cwd: $0) }
            ) { text in
                model.state.paste(text: text)
                model.state.sendKey(.enter)
            }
            .transition(.opacity)
        }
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
