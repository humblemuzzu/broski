import Foundation

/// A key the terminal's key bar can carry. The groups open a menu of their keys, or, for the
/// characters when they are expanded, show each one as its own key.
nonisolated enum KeyBarKey: String, CaseIterable, Codable, Identifiable, Sendable {
    case escape
    case control
    case option
    case tab
    case left
    case up
    case down
    case right
    case characters
    case controlKeys
    case functionKeys
    case home
    case end
    case pageUp
    case pageDown
    case paste
    case backspace
    case delete
    case enter

    var id: Self { self }

    var title: String {
        switch self {
        case .escape: "Escape"
        case .control: "Control"
        case .option: "Option"
        case .tab: "Tab"
        case .left: "Left Arrow"
        case .up: "Up Arrow"
        case .down: "Down Arrow"
        case .right: "Right Arrow"
        case .characters: "Characters"
        case .controlKeys: "Control Keys"
        case .functionKeys: "Function Keys"
        case .home: "Home"
        case .end: "End"
        case .pageUp: "Page Up"
        case .pageDown: "Page Down"
        case .paste: "Paste"
        case .backspace: "Backspace"
        case .delete: "Delete"
        case .enter: "Return"
        }
    }

    /// The SF Symbol drawn for the key, in settings always and on the bar when symbols are on.
    var symbol: String {
        switch self {
        case .escape: "escape"
        case .control: "control"
        case .option: "option"
        case .tab: "arrow.right.to.line"
        case .left: "arrow.left"
        case .up: "arrow.up"
        case .down: "arrow.down"
        case .right: "arrow.right"
        case .characters: "textformat.characters"
        case .controlKeys: "chevron.up.circle"
        case .functionKeys: "fn"
        case .home: "arrow.up.to.line"
        case .end: "arrow.down.to.line"
        case .pageUp: "chevron.up.2"
        case .pageDown: "chevron.down.2"
        case .paste: "doc.on.clipboard"
        case .backspace: "delete.left"
        case .delete: "delete.right"
        case .enter: "return"
        }
    }

    /// The key's name on the bar when symbols are off.
    var caption: String? {
        switch self {
        case .escape: "esc"
        case .control: "ctrl"
        case .option: "alt"
        case .tab: "tab"
        case .characters: "#$"
        case .controlKeys: "^C"
        case .functionKeys: "F1"
        case .home: "home"
        case .end: "end"
        case .pageUp: "pgup"
        case .pageDown: "pgdn"
        case .enter: "ret"
        default: nil
        }
    }
}

/// The bar's sections, laid left to right in the person's order.
nonisolated enum KeyBarSection: String, CaseIterable, Codable, Identifiable, Sendable {
    case primary
    case arrows
    case groups
    case navigation
    case editing

    var id: Self { self }

    var title: String {
        switch self {
        case .primary: "Primary"
        case .arrows: "Arrows"
        case .groups: "Shortcut Groups"
        case .navigation: "Navigation"
        case .editing: "Editing"
        }
    }

    var keys: [KeyBarKey] {
        switch self {
        case .primary: [.escape, .control, .option, .tab]
        case .arrows: [.left, .up, .down, .right]
        case .groups: [.characters, .controlKeys, .functionKeys]
        case .navigation: [.home, .end, .pageUp, .pageDown]
        case .editing: [.paste, .backspace, .delete, .enter]
        }
    }
}

/// One thing on the bar, in order: a key, or a character of the expanded characters group.
nonisolated enum KeyBarItem: Hashable, Sendable {
    case key(KeyBarKey)
    case character(String)
}

/// Which keys the bar shows and in what order. Stored as JSON; a stored layout missing a section
/// (one added later) gets it at the end, so an update never hides a new key.
nonisolated struct KeyBarLayout: Codable, Equatable, Sendable {
    /// Every character the characters group offers.
    static let allCharacters = ["~", "|", "/", "\\", "-", "_", "$", "*", "`", "'", "\"", ":", ";", "<", ">", "{", "}", "[", "]", "(", ")", "&", "!", "#", "@", "%", "^", "=", "+", "?"]

    var order: [KeyBarSection]
    var hidden: Set<KeyBarKey>
    var expandsCharacters: Bool
    /// The characters shown when expanded, in the order of `allCharacters`.
    var characters: [String]

    static let standard = KeyBarLayout(
        order: [.primary, .groups, .editing, .arrows, .navigation],
        hidden: [.left, .up, .down, .right, .home, .end, .pageUp, .pageDown, .backspace, .delete, .enter],
        expandsCharacters: true,
        characters: ["~", "|", "/", "-"])

    var items: [KeyBarItem] {
        order.flatMap(\.keys).filter { !hidden.contains($0) }.flatMap { key -> [KeyBarItem] in
            key == .characters && expandsCharacters ? characters.map(KeyBarItem.character) : [.key(key)]
        }
    }

    func shows(_ key: KeyBarKey) -> Bool { !hidden.contains(key) }

    mutating func set(_ key: KeyBarKey, shown: Bool) {
        if shown { hidden.remove(key) } else { hidden.insert(key) }
    }

    mutating func set(character: String, shown: Bool) {
        let kept = Set(characters).union(shown ? [character] : []).subtracting(shown ? [] : [character])
        characters = Self.allCharacters.filter(kept.contains)
    }

    static func decode(_ stored: String) -> KeyBarLayout {
        guard let data = stored.data(using: .utf8), var layout = try? JSONDecoder().decode(KeyBarLayout.self, from: data) else {
            return .standard
        }
        layout.order = layout.order.reduce(into: []) { if !$0.contains($1) { $0.append($1) } }
        layout.order += KeyBarSection.allCases.filter { !layout.order.contains($0) }
        layout.characters = allCharacters.filter(layout.characters.contains)
        return layout
    }

    var encoded: String {
        (try? JSONEncoder().encode(self)).flatMap { String(data: $0, encoding: .utf8) } ?? ""
    }
}
