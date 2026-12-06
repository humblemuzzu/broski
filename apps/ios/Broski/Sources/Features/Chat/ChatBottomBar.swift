import BroskiCore
import SwiftUI
import ThinkingOrbsKit

/// Everything under the transcript: the pinned panel, then the composer, in one glass container.
/// The composer is there from the first frame, typing included, whatever the link is doing; only
/// sending waits for a session this phone may drive. A session a terminal on the Mac runs says so
/// in its place, until the Mac knows which terminal: then Open Live Terminal, and a composer whose
/// text goes to that terminal alone, typed there only while its agent is idle. An ask takes the
/// composer's place, its answers where the thumb is; folded, it becomes a pill over the composer.
struct ChatBottomBar: View {
    let chat: ChatModel
    let catalog: ComposerCatalog
    let agent: String
    let capabilities: Capabilities?
    let isReady: Bool
    let dictation: DictationTarget
    var fileSearch: FileSearchSource? = nil
    /// The terminal running the conversation, when the Mac links one to it.
    var liveTerminal: LiveTerminal? = nil
    /// The Mac's name while the conversation moves to a terminal there.
    var handingOffTo: String? = nil
    @Binding var composing: Bool
    /// The ask the person folded away, so the composer shows under its pill.
    @State private var folded: String?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.openRoute) private var openRoute

    /// A terminal takes text alone: no model, mode or command chips for it.
    private static let noCatalog = ComposerCatalog()

    private var modes: [PromptMode] { capabilities?.promptModes ?? [.start] }

    /// The terminal itself decides whether its agent takes a message now, so one for it is a plain
    /// Send whatever the run does.
    private var action: SendAction {
        terminalPrompt != nil ? .send : SendAction.resolve(running: chat.isRunning, hasContent: chat.draft.hasContent, modes: modes)
    }

    /// A session the bridge said this phone may not drive: no composer, unless its terminal takes it.
    private var watchesOnly: Bool { chat.state.capabilities.map { !$0.controllable } ?? false }

    /// Where the composer's text goes instead of the bridge: the live terminal of a session this
    /// phone may only watch. A session it drives keeps sending through the bridge, linked or not.
    private var terminalPrompt: LiveTerminal? { watchesOnly ? liveTerminal : nil }

    var body: some View {
        GlassEffectContainer(spacing: Spacing.m) {
            VStack(alignment: .trailing, spacing: Spacing.s) {
                PinnedPanel(chat: chat, agent: agent)
                if let ask = chat.interactions.first, folded != ask.id {
                    InteractionPanel(chat: chat, interaction: ask, agent: agent) { folded = ask.id }
                        .id(ask.id)
                        .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
                } else {
                    if let ask = chat.interactions.first {
                        AskPill(interaction: ask, waiting: chat.interactions.count - 1) { folded = nil }
                            .transition(.opacity)
                    }
                    if let handingOffTo {
                        HandoffBar(machineName: handingOffTo)
                    } else if let terminalPrompt {
                        OpenLiveTerminalButton { openRoute(.terminal(terminalPrompt.target)) }
                            .transition(.opacity)
                        composer
                    } else if watchesOnly {
                        WatchingBar(canAnswer: chat.canAnswer)
                    } else {
                        composer
                    }
                }
            }
        }
        .padding(.horizontal, Spacing.m)
        .padding(.bottom, Spacing.xs)
        .animation(reduceMotion ? .easeOut(duration: 0.14) : .spring(duration: 0.32, bounce: 0.12), value: shownAsk)
        .onChange(of: shownAsk) { _, ask in
            if ask != nil { composing = false }
        }
    }

    /// The ask on screen in the composer's place, if one is.
    private var shownAsk: String? {
        chat.interactions.first.map(\.id).flatMap { $0 == folded ? nil : $0 }
    }

    private var composer: some View {
        ComposerView(
            draft: Binding { chat.draft } set: { chat.draft = $0 },
            backend: chat.session.backend, action: action, modes: modes,
            attachments: terminalPrompt == nil && capabilities?.attachments.contains(.image) == true ? .images : .none,
            isEnabled: isReady && (chat.canControl || terminalPrompt != nil),
            catalog: terminalPrompt == nil ? catalog : Self.noCatalog,
            choices: terminalPrompt == nil ? ComposerChoices(chat.snapshot, pending: chat.pendingChoice) : ComposerChoices(),
            choose: choose, perform: perform,
            refuse: { chat.report(ChatProblem(message: $0)) }, focus: $composing, dictation: dictation,
            fileSearch: fileSearch, cache: chat.snapshot.usage?.cache)
    }

    private func perform(_ action: SendAction) {
        if action == .stop {
            Task { await chat.stop() }
            return
        }
        composing = false
        if let terminalPrompt {
            Task {
                if let arrival = await chat.send(to: terminalPrompt) { openRoute(.terminal(terminalPrompt.target, arrival: arrival)) }
            }
        } else {
            Task { await chat.send(action) }
        }
    }

    private func choose(_ choice: ComposerChoice) {
        Task {
            switch choice {
            case .model(let id, let thinking): await chat.setModel(id, thinking: thinking)
            case .thinking(let value): await chat.setThinking(value)
            case .mode(let axis, let value): await chat.setMode(axis: axis, value: value)
            }
        }
    }
}

/// Opens the Mac terminal running the conversation, over the note that says the phone only watches.
private struct OpenLiveTerminalButton: View {
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            Label("Open Live Terminal", systemImage: "apple.terminal.fill")
                .font(.subheadline.weight(.medium))
                .padding(.horizontal, Spacing.l)
                .padding(.vertical, Spacing.m)
                .contentShape(.capsule)
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: .capsule)
        .accessibilityIdentifier("chat.liveTerminal")
    }
}

/// The conversation on its way to a new terminal on the Mac: nothing can be sent meanwhile.
private struct HandoffBar: View {
    let machineName: String

    var body: some View {
        HStack(spacing: Spacing.s) {
            Orb(.working, side: 18, relativeTo: .footnote)
            Text("Moving to a terminal on \(machineName)…")
                .font(.footnote)
                .foregroundStyle(.secondary)
        }
        .padding(.horizontal, Spacing.l)
        .padding(.vertical, Spacing.m)
        .frame(maxWidth: .infinity)
        .glassEffect(.regular, in: .capsule)
        .accessibilityElement(children: .combine)
    }
}

/// A session this phone may watch but not drive (one a terminal on the Mac runs).
private struct WatchingBar: View {
    let canAnswer: Bool

    var body: some View {
        Label(
            canAnswer
                ? "Running in your Mac's terminal. You can answer here and reply once this turn finishes."
                : "Running in your Mac's terminal. You can reply once this turn finishes.",
            systemImage: "terminal")
            .font(.footnote)
            .foregroundStyle(.secondary)
            .padding(.horizontal, Spacing.l)
            .padding(.vertical, Spacing.m)
            .frame(maxWidth: .infinity)
            .glassEffect(.regular, in: .capsule)
    }
}
