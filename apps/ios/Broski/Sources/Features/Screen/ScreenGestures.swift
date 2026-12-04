import SwiftUI
import UIKit

/// Two fingers dragged together, reported as the distance moved since the last report, as a
/// trackpad scrolls.
struct TwoFingerDrag: UIGestureRecognizerRepresentable {
    let moved: (CGSize) -> Void

    func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
        let recognizer = UIPanGestureRecognizer()
        recognizer.minimumNumberOfTouches = 2
        recognizer.maximumNumberOfTouches = 2
        return recognizer
    }

    func handleUIGestureRecognizerAction(_ recognizer: UIPanGestureRecognizer, context: Context) {
        guard recognizer.state == .changed else { return }
        let moved = recognizer.translation(in: recognizer.view)
        recognizer.setTranslation(.zero, in: recognizer.view)
        self.moved(CGSize(width: moved.x, height: moved.y))
    }
}

/// Two fingers tapping together, as a trackpad right-clicks.
struct TwoFingerTap: UIGestureRecognizerRepresentable {
    let tapped: () -> Void

    func makeUIGestureRecognizer(context: Context) -> UITapGestureRecognizer {
        let recognizer = UITapGestureRecognizer()
        recognizer.numberOfTouchesRequired = 2
        return recognizer
    }

    func handleUIGestureRecognizerAction(_ recognizer: UITapGestureRecognizer, context: Context) {
        if recognizer.state == .ended { tapped() }
    }
}

/// Points of a two-finger drag turned into the Mac's scroll steps, the content following the
/// fingers as on a trackpad; what does not make a whole step waits for the next movement.
struct ScrollSteps {
    private static let points: CGFloat = 12
    private var pending = CGSize.zero

    mutating func steps(for moved: CGSize) -> (x: Int8, y: Int8) {
        pending.width += moved.width
        pending.height += moved.height
        let x = Int((pending.width / Self.points).rounded(.towardZero))
        let y = Int((pending.height / Self.points).rounded(.towardZero))
        pending.width -= CGFloat(x) * Self.points
        pending.height -= CGFloat(y) * Self.points
        return (Int8(clamping: x), Int8(clamping: y))
    }
}
