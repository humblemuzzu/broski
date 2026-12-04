import SwiftUI
import UIKit

/// The system keyboard typing straight into the Mac: an invisible view that takes the keyboard's
/// input while `active`, each character going over as it is typed, Delete as Backspace and Return as
/// Return. No autocorrection or smart punctuation, which would rewrite what was already sent.
///
/// Once it has the keyboard it keeps first responder: putting the keyboard away swaps in an empty
/// input view instead of resigning. A resign moves first responder to whatever the system finds,
/// which can be in the screen pushed under this one, and with it that screen's tab bar comes back.
struct ScreenKeyboard: UIViewRepresentable {
    @Binding var active: Bool
    let type: (String) -> Void
    let backspace: () -> Void

    func makeUIView(context: Context) -> KeyInputView {
        let view = KeyInputView()
        view.onResign = { Task { @MainActor in active = false } }
        return view
    }

    func updateUIView(_ view: KeyInputView, context: Context) {
        view.type = type
        view.backspace = backspace
        guard active != view.showsKeyboard else { return }
        Task { @MainActor in view.show(active) }
    }

    final class KeyInputView: UIView, UIKeyInput {
        var type: (String) -> Void = { _ in }
        var backspace: () -> Void = {}
        var onResign: () -> Void = {}
        private var away: UIView?

        var showsKeyboard: Bool { isFirstResponder && away == nil }

        override var inputView: UIView? { away }

        func show(_ shown: Bool) {
            away = shown ? nil : UIView(frame: .zero)
            if isFirstResponder {
                reloadInputViews()
            } else if shown {
                _ = becomeFirstResponder()
            }
        }

        override init(frame: CGRect) {
            super.init(frame: frame)
            inputAssistantItem.leadingBarButtonGroups = []
            inputAssistantItem.trailingBarButtonGroups = []
        }

        required init?(coder: NSCoder) {
            fatalError("KeyInputView is made in code")
        }

        override var canBecomeFirstResponder: Bool { true }
        var hasText: Bool { true }

        var autocorrectionType: UITextAutocorrectionType = .no
        var autocapitalizationType: UITextAutocapitalizationType = .none
        var spellCheckingType: UITextSpellCheckingType = .no
        var smartQuotesType: UITextSmartQuotesType = .no
        var smartDashesType: UITextSmartDashesType = .no
        var smartInsertDeleteType: UITextSmartInsertDeleteType = .no
        var keyboardType: UIKeyboardType = .asciiCapable
        var returnKeyType: UIReturnKeyType = .default

        func insertText(_ text: String) { type(text) }

        func deleteBackward() { backspace() }

        override func resignFirstResponder() -> Bool {
            let resigned = super.resignFirstResponder()
            if resigned { onResign() }
            return resigned
        }
    }
}
