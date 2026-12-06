import BroskiCore
import GhosttyTerminal
import SwiftUI

/// A real terminal on the machine: Ghostty's emulator fed by the terminal's bytes, under the
/// program's title and the folder it runs in. While the terminal has the keyboard the key bar rides
/// on it; otherwise the prompt bar waits under the terminal, to write or dictate a command and run
/// it whole. While the Mac sets the size the terminal is drawn at the Mac's grid, fitted, and the
/// size button says so; reaching for the keyboard or sending takes the size for this phone. Pinch
/// changes the font size, which the next terminal keeps; Settings › Terminal changes the rest, in
/// place.
struct TerminalScreen: View {
    let machine: Machine
    let machineId: String
    /// The hub's terminals, held while the screen shows so the terminal's provider is known.
    let terminals: MachineTerminals?
    @State private var model: TerminalModel
    @State private var emulatorTitle = ""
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

    init(machine: Machine, machineId: String, id: String?, source: TerminalSource, terminals: MachineTerminals? = nil) {
        self.machine = machine
        self.machineId = machineId
        self.terminals = terminals
        let model = TerminalModel(id: id, source: source, settings: .current())
        _model = State(initialValue: model)
        _background = State(initialValue: Color(model.state.backgroundColor))
    }

    var body: some View {
        TerminalFittedSurface(state: model.state, hostGrid: model.fittedGrid)
            .accessibilityLabel("Terminal")
            .accessibilityIdentifier("terminal")
            .safeAreaInset(edge: .top, spacing: 0) { statusStrip }
            .safeAreaInset(edge: .bottom, spacing: 0) { bottomBar }
            .animation(.snappy(duration: 0.25), value: typing)
            .navigationTitle(title)
            .navigationSubtitle(model.folder.map(\.lastPathComponent) ?? "")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if let traits = model.traits, traits.opensPassive {
                    ToolbarItem(placement: .primaryAction) {
                        TerminalSizeMenu(model: model, givesBack: traits.givesSizeBack)
                    }
                }
            }
            .background(background.ignoresSafeArea())
            .inkTint()
            .toolbar(.hidden, for: .tabBar)
            .task(id: active) {
                if active { await model.show() } else { model.hide() }
            }
            .task { await model.loadFolder() }
            .task { await terminals?.hold(previews: false) }
            .task(id: colorScheme) {
                model.applyColorScheme(colorScheme)
            }
            .onDisappear { model.hide() }
            .onReceive(model.state.$title) { emulatorTitle = $0 }
            .onReceive(model.state.$isFocused) { focused in
                typing = focused
                model.focusChanged(focused)
            }
            .onChange(of: model.sizeReturns) {
                _ = model.state.attachedPlatformView?.resignFirstResponder()
            }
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

    private var title: String {
        model.title ?? (emulatorTitle.isEmpty ? "Terminal" : emulatorTitle)
    }

    private var actions: TerminalBarActions {
        TerminalBarActions(
            settings: { showingSettings = true },
            close: { confirmingClose = true },
            interrupt: model.traits?.interrupts == true ? { model.interrupt() } : nil)
    }

    @ViewBuilder
    private var bottomBar: some View {
        if typing {
            TerminalKeyBar(state: model.state, actions: actions)
                .disabled(!model.isLive)
                .transition(.move(edge: .bottom).combined(with: .opacity))
        } else {
            PromptBar(
                id: "terminal:\(machineId)", isEnabled: model.isLive,
                draft: $draft, focus: $writing, folder: model.folder.map { PromptFolder(machine: machine, machineId: machineId, cwd: $0) }
            ) { text in
                await model.send(text)
            }
            .transition(.opacity)
        }
    }

    /// Attached only while on screen and in front, a backgrounded app keeps no pull; a bridge
    /// terminal only while the bridge is ready.
    private var active: Bool { scenePhase == .active && (reachable || !model.throughBridge) }

    @ViewBuilder
    private var statusStrip: some View {
        switch model.phase {
        case .opening:
            TerminalNote(text: "Opening…", symbol: "hourglass")
        case .attached:
            if model.reattaching {
                TerminalNote(text: "Reconnecting…", symbol: "arrow.triangle.2.circlepath")
            }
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
        case .ended(.closed):
            TerminalNote(text: "Closed", symbol: "xmark.circle")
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

/// Who sets the terminal's size, as the toolbar's one quiet button: the Mac, while this phone
/// watches at its size, or this phone. Its menu takes the size, or gives it back where the
/// provider can tell the Mac.
private struct TerminalSizeMenu: View {
    let model: TerminalModel
    let givesBack: Bool

    var body: some View {
        Menu {
            if model.lead.phoneLeads {
                Section(grid.map { "Sized for this \(device) · \($0)" } ?? "Sized for this \(device)") {
                    if givesBack {
                        Button("Give Size Back to Mac", systemImage: "laptopcomputer") { model.giveBack() }
                    }
                }
            } else {
                Section(grid.map { "Your Mac sets the size · \($0)" } ?? "Your Mac sets the size") {
                    Button("Fit to This \(device)", systemImage: "iphone") { model.take() }
                }
            }
        } label: {
            Label("Terminal Size", systemImage: model.lead.phoneLeads ? "iphone" : "laptopcomputer")
                .contentTransition(.symbolEffect(.replace))
        }
        .accessibilityValue(model.lead.phoneLeads ? "Sized for this \(device)" : "Your Mac sets the size")
        .accessibilityIdentifier("terminal.size")
    }

    private var device: String { UIDevice.current.model }

    private var grid: String? {
        model.lead.hostGrid.map { "\($0.cols) × \($0.rows)" }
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
