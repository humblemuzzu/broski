import BroskiCore
import SwiftUI

/// The Mac's keys and controls as three pieces of glass under its screen, as the terminal's key bar
/// is laid out: the Mac's commands and Type Text on the left; the modifiers, keys, arrows, right
/// click, scrolling and paste in the middle, scrolling under fading edges; the pointer's mode and
/// the live keyboard on the right. A modifier is held down on the Mac until the next key lets it go.
struct ScreenControlBar: View {
    let model: ScreenModel
    @Binding var typing: Bool
    let typeText: () -> Void
    let typePassword: () -> Void
    @AppStorage(TerminalPreference.keyHaptics) private var haptics = true
    @AppStorage(TerminalPreference.repeatDelay) private var repeatDelay = 0.0
    @AppStorage(TerminalPreference.horizontalInterval) private var repeatInterval = 0.0

    private var feel: KeyBarFeel { KeyBarFeel(haptics: haptics, storedDelay: repeatDelay, storedHorizontal: repeatInterval) }

    var body: some View {
        let feel = feel
        GlassEffectContainer(spacing: Spacing.s) {
            HStack(spacing: Spacing.s) {
                HStack(spacing: 0) {
                    ScreenCommandsMenu(model: model, typePassword: typePassword)
                    Button(action: typeText) {
                        Image(systemName: "character.cursor.ibeam").font(.system(size: 17))
                    }
                    .buttonStyle(KeyPressStyle(haptics: feel.haptics))
                    .accessibilityLabel("Type Text")
                    .accessibilityHint("Write text, then send it to the Mac in one go")
                }
                .glassEffect(.regular.interactive(), in: .capsule)

                FadingHorizontalScroll {
                    HStack(spacing: 0) {
                        ForEach(ModifierKeys.ordered, id: \.title) { modifier in
                            modifierKey(modifier.0, title: modifier.title, symbol: modifier.symbol, feel: feel)
                        }
                        ForEach(ScreenKey.editing + ScreenKey.arrows) { key in keyButton(key, feel: feel) }
                        repeating("Scroll Up", symbol: "arrow.up.and.line.horizontal.and.arrow.down", feel: feel) { model.scroll(deltaX: 0, deltaY: 3) }
                        repeating("Scroll Down", symbol: "arrow.down.and.line.horizontal.and.arrow.up", feel: feel) { model.scroll(deltaX: 0, deltaY: -3) }
                        Button { model.click(button: 4) } label: {
                            Image(systemName: "cursorarrow.click.2").font(.system(size: 17))
                        }
                        .buttonStyle(KeyPressStyle(haptics: feel.haptics))
                        .accessibilityLabel("Right Click")
                        PasteButton(payloadType: String.self) { texts in model.paste(texts.joined()) }
                            .labelStyle(.iconOnly)
                            .buttonBorderShape(.capsule)
                            .buttonStyle(.borderless)
                            .tint(.primary)
                            .frame(minWidth: KeyBarMetrics.key, minHeight: KeyBarMetrics.key)
                    }
                    .padding(.horizontal, Spacing.xs)
                }
                .frame(height: KeyBarMetrics.key)
                .glassEffect(.regular, in: .capsule)

                HStack(spacing: 0) {
                    pointerModeButton(feel: feel)
                    Button { typing.toggle() } label: {
                        Image(systemName: typing ? "keyboard.chevron.compact.down" : "keyboard")
                            .font(.system(size: 17))
                            .contentTransition(.symbolEffect(.replace))
                    }
                    .buttonStyle(KeyPressStyle(haptics: feel.haptics))
                    .accessibilityLabel(typing ? "Hide Keyboard" : "Type on the Mac")
                }
                .glassEffect(.regular.interactive(), in: .capsule)
            }
        }
        .padding(.horizontal, Spacing.s)
        .padding(.vertical, Spacing.xs + Spacing.xxs)
    }

    private func modifierKey(_ modifier: ModifierKeys, title: String, symbol: String, feel: KeyBarFeel) -> some View {
        let held = model.activeModifiers.contains(modifier)
        return Button { model.toggleModifier(modifier) } label: {
            Image(systemName: symbol).font(.system(size: 17))
        }
        .buttonStyle(KeyPressStyle(state: held ? .armed : .idle, haptics: feel.haptics))
        .accessibilityLabel(title)
        .accessibilityValue(held ? "Held for the next key" : "Off")
    }

    @ViewBuilder
    private func keyButton(_ key: ScreenKey, feel: KeyBarFeel) -> some View {
        if key.repeats {
            repeating(key.title, symbol: key.symbol, feel: feel) { model.tapKey(key.keysym) }
        } else {
            Button { model.tapKey(key.keysym) } label: {
                Image(systemName: key.symbol).font(.system(size: 17))
            }
            .buttonStyle(KeyPressStyle(haptics: feel.haptics))
            .accessibilityLabel(key.title)
        }
    }

    private func repeating(_ title: String, symbol: String, feel: KeyBarFeel, press: @escaping () -> Void) -> some View {
        Button(action: press) {
            Image(systemName: symbol).font(.system(size: 17))
        }
        .buttonStyle(KeyRepeatStyle(delay: feel.repeatDelay, interval: feel.horizontalInterval, haptics: feel.haptics))
        .accessibilityLabel(title)
    }

    private func pointerModeButton(feel: KeyBarFeel) -> some View {
        let trackpad = model.pointerMode == .trackpad
        return Button {
            model.pointerMode = trackpad ? .directTouch : .trackpad
        } label: {
            Image(systemName: trackpad ? "hand.draw" : "hand.tap")
                .font(.system(size: 17))
                .contentTransition(.symbolEffect(.replace))
        }
        .buttonStyle(KeyPressStyle(haptics: feel.haptics))
        .accessibilityLabel("Pointer")
        .accessibilityValue(trackpad ? "Trackpad: drag to move the pointer, tap to click" : "Touch: tap where you want to click")
    }
}
