import BroskiCore
import SwiftUI

/// The Mac's screen over Broski Link: its picture edge to edge on black, the pointer and keys on
/// a control bar under it that rides on the keyboard while the person types into the Mac, and under
/// that the prompt bar, to write or dictate text and type it into the Mac in one go. On black, it is
/// dark whatever the app's appearance, as a video player is; its sheets keep the app's own.
struct ScreenFeatureView: View {
    let machineId: String
    @Environment(AppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @State private var model: ScreenModel
    @State private var showingPasswordSheet = false
    @State private var typing = false
    @State private var writing = false
    @State private var draft = ComposerDraft()

    init(machineId: String) {
        self.machineId = machineId
        _model = State(initialValue: ScreenModel(machineId: machineId))
    }

    private var machine: MachineModel? {
        appModel.machine(id: machineId)
    }

    var body: some View {
        content
            .background(showsCanvas ? Color.black.ignoresSafeArea() : nil)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if case .live = model.phase { controls }
            }
            .environment(\.colorScheme, showsCanvas ? .dark : colorScheme)
            .toolbarColorScheme(showsCanvas ? .dark : nil, for: .navigationBar)
            .navigationTitle(model.desktopName.isEmpty ? (machine?.name ?? "Mac Screen") : model.desktopName)
            .navigationSubtitle(subtitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar(.hidden, for: .tabBar)
            .keepsTabBarHidden()
            .inkTint()
            .onAppear(perform: connectOnAppear)
            .onDisappear { model.disconnect() }
            .onChange(of: model.pointerMode) { _, mode in
                UserDefaults.standard.set(mode.rawValue, forKey: Preference.screenPointer)
            }
            .sheet(isPresented: authPresented) { authSheet }
            .sheet(isPresented: $showingPasswordSheet) { passwordSheet }
    }

    private var controls: some View {
        VStack(spacing: 0) {
            if !writing {
                ScreenControlBar(model: model, typing: $typing, typePassword: { showingPasswordSheet = true })
                    .transition(.opacity)
            }
            if !typing {
                PromptBar(
                    id: "screen:\(machineId)", isEnabled: true, draft: $draft, focus: $writing
                ) { text in
                    model.typeText(text)
                    return true
                }
                .transition(.opacity)
            }
        }
        .overlay(alignment: .topLeading) {
            ScreenKeyboard(active: $typing, type: model.typeLive) { model.tapKey(ScreenKeysym.backspace) }
                .frame(width: 1, height: 1)
                .opacity(0)
                .accessibilityHidden(true)
        }
        .animation(.snappy(duration: 0.25), value: writing)
        .animation(.snappy(duration: 0.25), value: typing)
    }

    private var showsCanvas: Bool {
        switch model.phase {
        case .connecting, .live, .authRequired: true
        case .disabled, .closed: false
        }
    }

    /// The screen's size and how the pointer moves, once it shows.
    private var subtitle: String {
        guard case .live = model.phase, model.frameWidth > 0 else { return "" }
        let mode = model.pointerMode == .trackpad ? "Trackpad" : "Touch"
        return "\(model.frameWidth) \u{00D7} \(model.frameHeight) \u{00B7} \(mode)"
    }

    @ViewBuilder
    private var authSheet: some View {
        if case .authRequired(let schemes, let errorMessage) = model.phase {
            ScreenAuthSheet(
                machineName: machine?.name ?? "your Mac",
                schemes: schemes,
                initialUsername: model.savedUsername,
                errorMessage: errorMessage,
                onSubmit: { user, pass, remember in model.submitCredentials(username: user, password: pass, remember: remember) },
                onCancel: { dismiss() }
            )
            .presentationDetents([.medium, .large])
        }
    }

    private var passwordSheet: some View {
        ScreenTextEntrySheet(
            isPassword: true,
            onSend: { text, submit in
                showingPasswordSheet = false
                model.typeText(text)
                if submit { model.sendShortcut(.return) }
            },
            onCancel: { showingPasswordSheet = false }
        )
        .presentationDetents([.medium])
    }

    private func connectOnAppear() {
        #if DEBUG
            if ScreenDemo.isOn, let desktop = ScreenDemo.desktop() {
                model.showDemo(desktop, name: "Studio Mac")
                return
            }
        #endif
        if let machine {
            model.connect(using: machine)
        } else {
            model.markMachineUnavailable()
        }
    }

    @ViewBuilder
    private var content: some View {
        switch model.phase {
        case .connecting, .live, .authRequired:
            ScreenCanvasView(model: model)
        case .disabled(let detail):
            ScreenDisabledView(
                machineName: machine?.name ?? "your Mac",
                detail: detail,
                onRetry: { model.retry() }
            )
        case .closed(let reason):
            ContentUnavailableView {
                Label("Screen Disconnected", systemImage: "display")
            } description: {
                Text(reason)
            } actions: {
                if machine != nil {
                    Button("Reconnect") { model.retry() }
                        .primaryActionStyle()
                }
            }
        }
    }

    private var authPresented: Binding<Bool> {
        Binding(
            get: {
                if case .authRequired = model.phase { return true }
                return false
            },
            set: { presented in
                if !presented, case .authRequired = model.phase {
                    dismiss()
                }
            }
        )
    }
}
