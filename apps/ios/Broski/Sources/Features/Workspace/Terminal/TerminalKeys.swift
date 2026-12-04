import GhosttyTerminal
import SwiftUI

extension KeyBarKey {
    /// The key it presses, for the keys that are one key.
    var terminalKey: TerminalKey? {
        switch self {
        case .escape: .escape
        case .tab: .tab
        case .left: .arrowLeft
        case .up: .arrowUp
        case .down: .arrowDown
        case .right: .arrowRight
        case .home: .home
        case .end: .end
        case .pageUp: .pageUp
        case .pageDown: .pageDown
        case .backspace: .backspace
        case .delete: .delete
        case .enter: .enter
        case .control, .option, .characters, .controlKeys, .functionKeys, .paste: nil
        }
    }

    /// Held, it presses again and again, as a keyboard repeats.
    var repeats: Bool {
        switch self {
        case .left, .up, .down, .right, .backspace, .delete, .pageUp, .pageDown: true
        default: false
        }
    }
}

/// The face of a key: its symbol, or its short name in the terminal's own type.
struct KeyGlyph: View {
    let key: KeyBarKey
    let symbols: Bool

    var body: some View {
        if symbols || key.caption == nil {
            Image(systemName: key.symbol)
                .font(.system(size: 17, weight: .regular))
        } else if let caption = key.caption {
            Text(caption)
                .font(.system(size: 15, weight: .medium, design: .monospaced))
        }
    }
}

/// Where a key is in its press: up, down under the finger, or a modifier armed for the next key
/// or locked on.
enum KeyCapState {
    case idle
    case armed
    case locked
}

/// A key on the bar's glass: no cap of its own, a soft round fill while pressed or armed, and an
/// inverted one while locked, so the glass reads as one surface of keys.
struct KeyCap: ViewModifier {
    var state: KeyCapState = .idle
    var pressed = false

    func body(content: Content) -> some View {
        content
            .lineLimit(1)
            .fixedSize()
            .foregroundStyle(state == .locked ? Palette.onAccent : Color.primary)
            .frame(minWidth: KeyBarMetrics.key, minHeight: KeyBarMetrics.key)
            .padding(.horizontal, KeyBarMetrics.keyPadding)
            .background { fill.padding(KeyBarMetrics.inset) }
            .contentShape(.capsule)
            .animation(.snappy(duration: 0.16), value: pressed)
            .animation(.snappy(duration: 0.16), value: state)
    }

    @ViewBuilder
    private var fill: some View {
        switch state {
        case .locked: Capsule().fill(Palette.ink)
        case .armed: Capsule().fill(Color.primary.opacity(0.2))
        case .idle: Capsule().fill(Color.primary.opacity(pressed ? 0.14 : 0))
        }
    }
}

enum KeyBarMetrics {
    /// The bar's height, and the side of a key: the 44 pt touch target.
    static let key: CGFloat = 44
    static let keyPadding: CGFloat = 1
    /// How far a key's fill sits inside its touch area.
    static let inset: CGFloat = 5
}

/// A key that presses once when lifted, with a tick when touched if the person wants them.
struct KeyPressStyle: ButtonStyle {
    var state: KeyCapState = .idle
    let haptics: Bool

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .modifier(KeyCap(state: state, pressed: configuration.isPressed))
            .haptic(.keyPressed, trigger: configuration.isPressed) { haptics && !$0 && $1 }
    }
}

/// A key that presses on touch down, then again and again while held.
struct KeyRepeatStyle: PrimitiveButtonStyle {
    let delay: Double
    let interval: Double
    let haptics: Bool

    func makeBody(configuration: Configuration) -> some View {
        RepeatingKey(configuration: configuration, delay: delay, interval: interval, haptics: haptics)
    }
}

private struct RepeatingKey: View {
    let configuration: PrimitiveButtonStyle.Configuration
    let delay: Double
    let interval: Double
    let haptics: Bool
    @State private var pressed = false

    var body: some View {
        configuration.label
            .modifier(KeyCap(pressed: pressed))
            .onLongPressGesture(minimumDuration: .infinity, maximumDistance: KeyBarMetrics.key, perform: {}) { pressed = $0 }
            .haptic(.keyPressed, trigger: pressed) { haptics && !$0 && $1 }
            .task(id: pressed) {
                guard pressed else { return }
                configuration.trigger()
                try? await Task.sleep(for: .seconds(delay))
                while !Task.isCancelled {
                    configuration.trigger()
                    try? await Task.sleep(for: .seconds(interval))
                }
            }
            .accessibilityAction { configuration.trigger() }
    }
}
