import GhosttyTerminal
import SwiftUI

/// The arrow keys under one thumb: drag from the pad toward a direction and its arrow is pressed
/// once, then, held past the delay, again at the direction's interval; sliding round to another
/// direction switches the arrow without lifting. The pad leans the way it is pushed.
struct TerminalJoystick: View {
    let feel: KeyBarFeel
    let press: (TerminalKey) -> Void
    @State private var direction: Direction?
    @State private var lean: CGSize = .zero

    enum Direction: CaseIterable {
        case up
        case down
        case left
        case right

        var key: TerminalKey {
            switch self {
            case .up: .arrowUp
            case .down: .arrowDown
            case .left: .arrowLeft
            case .right: .arrowRight
            }
        }

        var symbol: String {
            switch self {
            case .up: "dpad.up.filled"
            case .down: "dpad.down.filled"
            case .left: "dpad.left.filled"
            case .right: "dpad.right.filled"
            }
        }

        var isVertical: Bool { self == .up || self == .down }
    }

    /// How far a finger travels before it picks a direction.
    private static let threshold: CGFloat = 10
    /// How far the pad leans after the finger.
    private static let reach: CGFloat = 5

    var body: some View {
        Image(systemName: direction?.symbol ?? "dpad")
            .font(.system(size: 19, weight: .regular))
            .contentTransition(.symbolEffect(.replace.offUp))
            .offset(lean)
            .modifier(KeyCap(pressed: direction != nil))
            .highPriorityGesture(drag)
            .haptic(.keyPressed, trigger: direction) { feel.haptics && $1 != nil && $0 != $1 }
            .task(id: direction) { await repeatArrow() }
            .accessibilityElement()
            .accessibilityLabel("Arrow Keys")
            .accessibilityHint("Drag in a direction to move the cursor. Hold to repeat.")
            .accessibilityAdjustableAction { change in
                switch change {
                case .increment: press(.arrowUp)
                case .decrement: press(.arrowDown)
                @unknown default: break
                }
            }
            .accessibilityAction(named: "Left Arrow") { press(.arrowLeft) }
            .accessibilityAction(named: "Right Arrow") { press(.arrowRight) }
    }

    private var drag: some Gesture {
        DragGesture(minimumDistance: 0)
            .onChanged { value in
                let move = value.translation
                let distance = (move.width * move.width + move.height * move.height).squareRoot()
                lean = distance > 0
                    ? CGSize(width: move.width / distance * min(distance, Self.reach), height: move.height / distance * min(distance, Self.reach))
                    : .zero
                guard distance >= Self.threshold else { return }
                let picked: Direction = abs(move.width) > abs(move.height)
                    ? (move.width > 0 ? .right : .left)
                    : (move.height > 0 ? .down : .up)
                if picked != direction { direction = picked }
            }
            .onEnded { _ in
                direction = nil
                withAnimation(.snappy(duration: 0.2)) { lean = .zero }
            }
    }

    private func repeatArrow() async {
        guard let direction else { return }
        press(direction.key)
        try? await Task.sleep(for: .seconds(feel.repeatDelay))
        let interval = direction.isVertical ? feel.verticalInterval : feel.horizontalInterval
        while !Task.isCancelled {
            press(direction.key)
            try? await Task.sleep(for: .seconds(interval))
        }
    }
}
