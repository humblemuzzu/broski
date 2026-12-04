import SwiftUI
import UIKit

extension View {
    /// Keeps the tab bar hidden after the keyboard goes away. The tab bar controller shows its bar
    /// again when the keyboard hides, and SwiftUI, whose state already says hidden, does not hide it
    /// again; this hides it at the controller each time the keyboard is gone. Use it beside
    /// `.toolbar(.hidden, for: .tabBar)` on a screen whose own keyboard comes and goes.
    func keepsTabBarHidden() -> some View {
        background(TabBarKeeper().frame(width: 0, height: 0).accessibilityHidden(true))
    }
}

private struct TabBarKeeper: UIViewRepresentable {
    func makeUIView(context: Context) -> Probe { Probe() }

    func updateUIView(_ view: Probe, context: Context) {}

    final class Probe: UIView {
        private var observer: NSObjectProtocol?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            if let observer { NotificationCenter.default.removeObserver(observer) }
            observer = nil
            guard window != nil else { return }
            observer = NotificationCenter.default.addObserver(
                forName: UIResponder.keyboardDidHideNotification, object: nil, queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated { self?.tabBarController?.setTabBarHidden(true, animated: true) }
            }
        }

        private var tabBarController: UITabBarController? {
            var responder: UIResponder? = self
            while let next = responder?.next {
                if let controller = next as? UITabBarController { return controller }
                responder = next
            }
            return nil
        }
    }
}
