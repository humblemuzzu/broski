import SwiftUI
import UIKit

/// The system keyboard typing straight into the Mac: an invisible view that takes the keyboard's
/// input while `active`, each character going over as it is typed, Delete as Backspace and Return as
/// Return. No autocorrection or smart punctuation, which would rewrite what was already sent.
///
/// Putting the keyboard away hands first responder to a sibling that takes no text, rather than
/// resigning it: resigned, it goes to whatever focusable view the system finds, which can be the
/// list of the screen pushed under this one, and with it that screen's tab bar comes back.
struct ScreenKeyboard: UIViewRepresentable {
    @Binding var active: Bool
    let type: (String) -> Void
    let backspace: () -> Void

    func makeUIView(context: Context) -> Container {
        let container = Container()
        container.input.onResign = { Task { @MainActor in active = false } }
        return container
    }

    func updateUIView(_ container: Container, context: Context) {
        container.input.type = type
        container.input.backspace = backspace
        guard active != container.input.isFirstResponder else { return }
        Task { @MainActor in
            if active { _ = container.input.becomeFirstResponder() } else { _ = container.rest.becomeFirstResponder() }
        }
    }

    final class Container: UIView {
        let input = KeyInputView()
        let rest = Rest()

        override init(frame: CGRect) {
            super.init(frame: frame)
            addSubview(input)
            addSubview(rest)
        }

        required init?(coder: NSCoder) {
            fatalError("Container is made in code")
        }
    }

    /// Holds first responder while the keyboard is put away; it takes no text, so no keyboard shows.
    final class Rest: UIView {
        override var canBecomeFirstResponder: Bool { true }
    }

    final class KeyInputView: UIView, UIKeyInput {
        var type: (String) -> Void = { _ in }
        var backspace: () -> Void = {}
        var onResign: () -> Void = {}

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
