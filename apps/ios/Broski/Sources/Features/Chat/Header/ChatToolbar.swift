import BroskiCore
import SwiftUI
import UIKit

/// What the header asks or shows before it acts.
enum ChatDialog: Identifiable {
    case rename
    case delete
    case info
    case model

    var id: Self { self }
}

/// The header's controls: the title (tap to rename) and one overflow, which opens on how full the
/// context is, then the session's folder (Files, Changes, Terminal) and Open Live Terminal, its own marks (Pin, Rename, Mute, Mark as
/// Unread), then what acts on its conversation (Compact, Fork, Continue in a Terminal, Export,
/// Session Info), then Delete.
/// Its dialogs hang on the screen (`chatDialogs`), not in the bar.
struct ChatToolbar: ToolbarContent {
    let chat: ChatModel
    let machine: MachineModel
    let title: String
    let cwd: String?
    let capabilities: Capabilities?
    let canPickModel: Bool
    /// Set while the session is settled: marks it unread and leaves the chat.
    let markUnread: (() -> Void)?
    /// The Mac terminal running the conversation, while one does.
    let liveTerminal: TerminalTarget?
    /// Set while the conversation can move to a new terminal on the Mac.
    let handoff: (() -> Void)?
    @Binding var dialog: ChatDialog?
    @Environment(AppModel.self) private var app
    @Environment(\.openSession) private var openSession
    @Environment(\.openRoute) private var openRoute

    var body: some ToolbarContent {
        ToolbarItem(placement: .principal) {
            ChatTitle(
                title: title, subtitle: cwd?.lastPathComponent, machineProblem: chat.connectionProblem(machine.summary),
                canRename: capabilities?.rename ?? false
            ) {
                dialog = .rename
            }
        }
        .sharedBackgroundVisibility(.hidden)
        ToolbarItem(placement: .topBarTrailing) {
            Menu {
                if let fraction = chat.snapshot.usage?.contextFraction(window: nil) {
                    Section {
                        Label("Context \(Int((fraction * 100).rounded()))% full", systemImage: "gauge.with.dots.needle.33percent")
                    }
                }
                if cwd != nil || liveTerminal != nil { workspace }
                marks
                actions
                if capabilities?.delete ?? false {
                    Section {
                        Button("Delete Session", systemImage: "trash", role: .destructive) { dialog = .delete }
                    }
                }
            } label: {
                Image(systemName: "ellipsis")
                    .frame(width: 28, height: 28)
                    .accessibilityLabel("More")
            }
        }
    }

    private var preferences: SessionPreferences { app.sessionPreferences }

    /// The session's folder on the Mac (its files, what changed in its repository, a terminal in it),
    /// and the terminal whose program runs the conversation.
    private var workspace: some View {
        Section {
            if let cwd {
                Button("Files", systemImage: "folder") { open(.folder(cwd)) }
                Button("Changes", systemImage: "arrow.triangle.branch") { open(.git(cwd: cwd)) }
                Button("Terminal", systemImage: "apple.terminal") { open(.newMuxTerminal(cwd: cwd, provider: nil)) }
                    .disabled(machine.lacksTerminals)
            }
            if let liveTerminal {
                Button("Open Live Terminal", systemImage: "apple.terminal.fill") { openRoute(.terminal(liveTerminal)) }
            }
        }
    }

    private func open(_ place: WorkspacePlace) {
        openRoute(.workspace(machineId: machine.id, place: place))
    }

    private var marks: some View {
        Section {
            let pinned = preferences.pinned.contains(chat.target)
            Button(pinned ? "Unpin" : "Pin", systemImage: pinned ? "pin.slash" : "pin") {
                preferences.setPinned(!pinned, chat.target)
            }
            if capabilities?.rename ?? false {
                Button("Rename", systemImage: "pencil") { dialog = .rename }
            }
            let muted = preferences.muted.contains(chat.target)
            Button(muted ? "Unmute" : "Mute", systemImage: muted ? "bell" : "bell.slash") {
                preferences.setMuted(!muted, chat.target)
            }
            if let markUnread {
                Button("Mark as Unread", systemImage: "envelope.badge", action: markUnread)
            }
        }
    }

    private var actions: some View {
        Section {
            if canPickModel {
                Button("Model", systemImage: "slider.horizontal.3") { dialog = .model }
            }
            if chat.state.capabilities?.compact ?? false {
                Button("Compact", systemImage: "rectangle.compress.vertical") { Task { await chat.compact() } }
            }
            if capabilities?.fork ?? false {
                Button("Fork", systemImage: "arrow.triangle.branch") {
                    Task {
                        if let forked = await chat.fork() { openSession(SessionTarget(machineId: machine.id, session: forked)) }
                    }
                }
            }
            if let handoff {
                Button("Continue in a Terminal", systemImage: "apple.terminal.on.rectangle", action: handoff)
            }
            Menu("Export", systemImage: "square.and.arrow.up.on.square") {
                ShareLink(item: chat.conversation, subject: Text(title), preview: SharePreview(title)) {
                    Label("Share Conversation", systemImage: "square.and.arrow.up")
                }
                Button("Copy Conversation", systemImage: "doc.on.doc") {
                    UIPasteboard.general.string = chat.conversation.text
                    chat.play(.confirmed)
                }
            }
            Button("Session Info", systemImage: "info.circle") { dialog = .info }
        }
    }
}

/// Rename (a title field) and Delete (a confirmation) for the chat's header.
private struct ChatDialogs: ViewModifier {
    let chat: ChatModel
    let agent: String
    let machineName: String
    let title: String
    @Binding var dialog: ChatDialog?
    @State private var newTitle = ""
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss

    func body(content: Content) -> some View {
        content
            .alert("Rename Session", isPresented: showing(.rename)) {
                TextField("Title", text: $newTitle)
                Button("Rename") { Task { await chat.rename(to: newTitle) } }
                Button("Cancel", role: .cancel) {}
            }
            .confirmationDialog("Delete this session?", isPresented: showing(.delete), titleVisibility: .visible) {
                Button("Delete Session", role: .destructive) {
                    Task {
                        guard await chat.delete() else { return }
                        app.sessionDeleted(chat.target)
                        dismiss()
                    }
                }
            } message: {
                Text("\(agent) deletes it on \(machineName).")
            }
            .onChange(of: dialog) { _, shown in
                if shown == .rename { newTitle = title }
            }
    }

    private func showing(_ kind: ChatDialog) -> Binding<Bool> {
        Binding { dialog == kind } set: { if !$0 { dialog = nil } }
    }
}

extension View {
    func chatDialogs(
        _ chat: ChatModel, agent: String, machineName: String, title: String, dialog: Binding<ChatDialog?>
    ) -> some View {
        modifier(ChatDialogs(chat: chat, agent: agent, machineName: machineName, title: title, dialog: dialog))
    }
}

/// Opens a session on the stack the chat is on (a fork); the inbox provides it.
struct OpenSessionAction {
    let open: @MainActor (SessionTarget) -> Void

    func callAsFunction(_ target: SessionTarget) {
        open(target)
    }
}

/// Pushes a screen on the stack the chat is on, from a menu item, where a link cannot sit; the inbox
/// provides it.
struct OpenRouteAction {
    let open: @MainActor (Route) -> Void

    func callAsFunction(_ route: Route) {
        open(route)
    }
}

extension EnvironmentValues {
    @Entry var openSession = OpenSessionAction { _ in }
    @Entry var openRoute = OpenRouteAction { _ in }
}
