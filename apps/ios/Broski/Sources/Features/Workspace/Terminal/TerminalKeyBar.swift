import GhosttyTerminal
import SwiftUI

/// What the commands key opens.
struct TerminalBarActions {
    var settings: () -> Void
    var close: () -> Void
    /// Stops the program its provider's way, where the provider has one.
    var interrupt: (() -> Void)?
}

/// The keys a phone keyboard lacks, as three pieces of glass under the terminal: the terminal's
/// commands and the compose box on the left; the person's keys in the middle, scrolling under
/// fading edges when they outgrow it; the arrow pad, a Return key while the keyboard is down, and
/// the keyboard toggle on the right. The outer pieces stay put so the thumbs learn them. Every key
/// goes through the emulator, which encodes it for the program's key mode and applies an armed
/// ctrl or alt to it.
struct TerminalKeyBar: View {
    let state: TerminalViewState
    let actions: TerminalBarActions
    let composing: Bool
    let keyboardUp: Bool
    let toggleCompose: () -> Void
    let toggleKeyboard: () -> Void
    @AppStorage(TerminalPreference.keyBar) private var storedLayout = ""
    @AppStorage(TerminalPreference.keySymbols) private var symbols = true
    @AppStorage(TerminalPreference.keyHaptics) private var haptics = true
    @AppStorage(TerminalPreference.repeatDelay) private var repeatDelay = 0.0
    @AppStorage(TerminalPreference.verticalInterval) private var verticalInterval = 0.0
    @AppStorage(TerminalPreference.horizontalInterval) private var horizontalInterval = 0.0
    @State private var ctrl: TerminalPublicStickyActivation = .inactive
    @State private var alt: TerminalPublicStickyActivation = .inactive

    private var layout: KeyBarLayout { KeyBarLayout.decode(storedLayout) }
    private var feel: KeyBarFeel {
        KeyBarFeel(
            symbols: symbols, haptics: haptics, storedDelay: repeatDelay,
            storedVertical: verticalInterval, storedHorizontal: horizontalInterval)
    }

    var body: some View {
        let feel = feel
        GlassEffectContainer(spacing: Spacing.s) {
            HStack(spacing: Spacing.s) {
                HStack(spacing: 0) {
                    TerminalCommandsMenu(state: state, actions: actions)
                    composeButton(feel: feel)
                }
                .glassEffect(.regular.interactive(), in: .capsule)

                FadingHorizontalScroll {
                    HStack(spacing: 0) {
                        ForEach(layout.items, id: \.self) { item in
                            itemView(item, feel: feel)
                        }
                    }
                    .padding(.horizontal, Spacing.xs)
                }
                .frame(height: KeyBarMetrics.key)
                .glassEffect(.regular, in: .capsule)

                HStack(spacing: 0) {
                    if !keyboardUp {
                        returnButton(feel: feel)
                    }
                    TerminalJoystick(feel: feel) { state.attachedPlatformView?.sendKey($0.key) }
                    keyboardButton(feel: feel)
                }
                .glassEffect(.regular.interactive(), in: .capsule)
            }
        }
        .padding(.horizontal, Spacing.s)
        .padding(.vertical, Spacing.xs + Spacing.xxs)
    }

    private func composeButton(feel: KeyBarFeel) -> some View {
        Button(action: toggleCompose) {
            Image(systemName: "square.and.pencil")
                .font(.system(size: 17))
                .contentTransition(.symbolEffect(.replace))
        }
        .buttonStyle(KeyPressStyle(state: composing ? .armed : .idle, haptics: feel.haptics))
        .accessibilityLabel(composing ? "Close Compose" : "Compose")
        .accessibilityHint(composing ? "Hides the compose box" : "Write a longer command or prompt")
        .accessibilityIdentifier("terminal.compose")
    }

    /// Herdr and Rex keep Return beside the bar while the keyboard is down; with the keyboard up,
    /// its own Return key has it.
    private func returnButton(feel: KeyBarFeel) -> some View {
        Button {
            state.attachedPlatformView?.sendKey(.enter)
        } label: {
            KeyGlyph(key: .enter, symbols: true)
        }
        .buttonStyle(KeyPressStyle(haptics: feel.haptics))
        .accessibilityLabel("Return")
        .accessibilityIdentifier("terminal.return")
    }

    private func keyboardButton(feel: KeyBarFeel) -> some View {
        Button(action: toggleKeyboard) {
            Image(systemName: keyboardUp ? "keyboard.chevron.compact.down" : "keyboard")
                .font(.system(size: 17))
                .contentTransition(.symbolEffect(.replace))
        }
        .buttonStyle(KeyPressStyle(haptics: feel.haptics))
        .accessibilityLabel(keyboardUp ? "Hide Keyboard" : "Show Keyboard")
        .accessibilityIdentifier("terminal.keyboard")
    }

    @ViewBuilder
    private func itemView(_ item: KeyBarItem, feel: KeyBarFeel) -> some View {
        switch item {
        case .character(let character):
            Button {
                guard let view = state.attachedPlatformView, let press = TerminalKeyPress(typing: Character(character)) else { return }
                view.sendKey(press)
            } label: {
                Text(character).font(.system(size: 17, weight: .regular, design: .monospaced))
            }
            .buttonStyle(KeyPressStyle(haptics: feel.haptics))
            .accessibilityLabel(character)
        case .key(let key):
            keyView(key, feel: feel)
        }
    }

    @ViewBuilder
    private func keyView(_ key: KeyBarKey, feel: KeyBarFeel) -> some View {
        switch key {
        case .control:
            modifierKey(.ctrl, key: key, activation: ctrl, feel: feel)
        case .option:
            modifierKey(.alt, key: key, activation: alt, feel: feel)
        case .characters, .controlKeys, .functionKeys:
            TerminalGroupMenu(group: key, characters: layout.characters, symbols: feel.symbols) {
                state.attachedPlatformView?.sendKey($0)
            }
        case .paste:
            PasteButton(payloadType: String.self) { texts in
                state.paste(text: texts.joined())
            }
            .labelStyle(.iconOnly)
            .buttonBorderShape(.capsule)
            .buttonStyle(.borderless)
            .tint(.primary)
            .frame(minWidth: KeyBarMetrics.key, minHeight: KeyBarMetrics.key)
        default:
            if let terminalKey = key.terminalKey {
                let button = Button {
                    state.attachedPlatformView?.sendKey(terminalKey)
                } label: {
                    KeyGlyph(key: key, symbols: feel.symbols)
                }
                .accessibilityLabel(key.title)
                if key.repeats {
                    let interval = key == .up || key == .down ? feel.verticalInterval : feel.horizontalInterval
                    button.buttonStyle(KeyRepeatStyle(delay: feel.repeatDelay, interval: interval, haptics: feel.haptics))
                } else {
                    button.buttonStyle(KeyPressStyle(haptics: feel.haptics))
                }
            }
        }
    }

    private func modifierKey(
        _ modifier: TerminalPublicStickyModifier, key: KeyBarKey, activation: TerminalPublicStickyActivation, feel: KeyBarFeel
    ) -> some View {
        Button {
            guard let view = state.attachedPlatformView else { return }
            view.setStickyModifierChangeHandler { [weak view] in
                ctrl = view?.stickyActivation(for: .ctrl) ?? .inactive
                alt = view?.stickyActivation(for: .alt) ?? .inactive
            }
            view.toggleStickyModifier(modifier)
            ctrl = view.stickyActivation(for: .ctrl)
            alt = view.stickyActivation(for: .alt)
        } label: {
            KeyGlyph(key: key, symbols: feel.symbols)
        }
        .buttonStyle(KeyPressStyle(state: activation.capState, haptics: feel.haptics))
        .accessibilityLabel(key.title)
        .accessibilityValue(activation == .locked ? "Locked" : activation == .armed ? "On for the next key" : "Off")
        .accessibilityHint("Applies \(key.title) to the next key. Tap twice to keep it on.")
    }
}

private extension TerminalPublicStickyActivation {
    var capState: KeyCapState {
        switch self {
        case .inactive: .idle
        case .armed: .armed
        case .locked: .locked
        }
    }
}
