import SwiftUI
import UIKit

extension View {
    /// Keeps the tab bar hidden while this screen shows, at the tab bar controller, as Apple
    /// suggests for iOS 26's tab bar: `.toolbar(.hidden, for: .tabBar)` alone lets the bar come
    /// back now and then while the screen sits there (seen on a screen pushed in Settings). The
    /// keeper spans the screen, so a tab bar coming back changes its safe area, which hides it
    /// again; leaving the screen gives it back to the screen underneath.
    func keepsTabBarHidden() -> some View {
        background(TabBarKeeper().ignoresSafeArea().accessibilityHidden(true))
    }
}

private struct TabBarKeeper: UIViewControllerRepresentable {
    func makeUIViewController(context: Context) -> Keeper { Keeper() }

    func updateUIViewController(_ controller: Keeper, context: Context) {}

    final class Keeper: UIViewController {
        override func viewDidLoad() {
            super.viewDidLoad()
            view.isUserInteractionEnabled = false
        }

        override func viewWillAppear(_ animated: Bool) {
            super.viewWillAppear(animated)
            hideTabBar(animated: animated)
        }

        override func viewSafeAreaInsetsDidChange() {
            super.viewSafeAreaInsetsDidChange()
            hideTabBar(animated: true)
        }

        override func viewWillDisappear(_ animated: Bool) {
            super.viewWillDisappear(animated)
            tabBarController?.setTabBarHidden(false, animated: animated)
        }

        private func hideTabBar(animated: Bool) {
            guard let tabBarController, !tabBarController.isTabBarHidden else { return }
            tabBarController.setTabBarHidden(true, animated: animated)
        }
    }
}
