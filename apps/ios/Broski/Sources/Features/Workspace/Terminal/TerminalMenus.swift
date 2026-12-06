import GhosttyTerminal
import SwiftUI

/// A shortcut group folded into one key: a tap opens its keys as a menu.
struct TerminalGroupMenu: View {
    let group: KeyBarKey
    let characters: [String]
    let symbols: Bool
    let press: (TerminalKeyPress) -> Void

    var body: some View {
        Menu {
            switch group {
            case .characters:
                ForEach(characters.isEmpty ? KeyBarLayout.allCharacters : characters, id: \.self) { character in
                    Button(character) {
                        if let typed = TerminalKeyPress(typing: Character(character)) { press(typed) }
                    }
                }
            case .controlKeys:
                ForEach(ControlChord.allCases) { chord in
                    Button {
                        press(TerminalKeyPress(chord.key, modifiers: .ctrl))
                    } label: {
                        Text("\(chord.title)  ⌃\(chord.letter)")
                    }
                }
            default:
                ForEach(Self.functionKeys.indices, id: \.self) { index in
                    Button("F\(index + 1)") { press(TerminalKeyPress(Self.functionKeys[index])) }
                }
            }
        } label: {
            KeyGlyph(key: group, symbols: symbols)
                .modifier(KeyCap())
        }
        .menuOrder(.fixed)
        .accessibilityLabel(group.title)
    }

    private static let functionKeys: [TerminalKey] = [.f1, .f2, .f3, .f4, .f5, .f6, .f7, .f8, .f9, .f10, .f11, .f12]
}

/// The control chords shells and editors read, by what they do.
enum ControlChord: String, CaseIterable, Identifiable {
    case interrupt
    case endOfInput
    case suspend
    case searchHistory
    case clear
    case lineStart
    case lineEnd
    case deleteWord
    case deleteLine
    case deleteToEnd

    var id: Self { self }

    var title: String {
        switch self {
        case .interrupt: "Interrupt"
        case .endOfInput: "End of Input"
        case .suspend: "Suspend"
        case .searchHistory: "Search History"
        case .clear: "Clear"
        case .lineStart: "Line Start"
        case .lineEnd: "Line End"
        case .deleteWord: "Delete Word"
        case .deleteLine: "Delete Line"
        case .deleteToEnd: "Delete to End"
        }
    }

    var letter: String {
        switch self {
        case .interrupt: "C"
        case .endOfInput: "D"
        case .suspend: "Z"
        case .searchHistory: "R"
        case .clear: "L"
        case .lineStart: "A"
        case .lineEnd: "E"
        case .deleteWord: "W"
        case .deleteLine: "U"
        case .deleteToEnd: "K"
        }
    }

    var key: TerminalKey {
        switch self {
        case .interrupt: .c
        case .endOfInput: .d
        case .suspend: .z
        case .searchHistory: .r
        case .clear: .l
        case .lineStart: .a
        case .lineEnd: .e
        case .deleteWord: .w
        case .deleteLine: .u
        case .deleteToEnd: .k
        }
    }
}

/// The terminal's own commands, behind the bar's first key: stopping its program, what it shows
/// and how big, its settings, and closing it.
struct TerminalCommandsMenu: View {
    let state: TerminalViewState
    let actions: TerminalBarActions

    var body: some View {
        Menu {
            if let interrupt = actions.interrupt {
                Button("Stop Program", systemImage: "stop.circle", action: interrupt)
            }
            Section {
                Button("Clear Screen", systemImage: "eraser") { state.performBindingAction("clear_screen") }
                Button("Scroll to Bottom", systemImage: "arrow.down.to.line") { state.performBindingAction("scroll_to_bottom") }
            }
            Section("Text Size") {
                ControlGroup {
                    Button("Smaller", systemImage: "textformat.size.smaller") { state.performBindingAction("decrease_font_size:1") }
                    Button("Standard", systemImage: "textformat.size") { state.performBindingAction("reset_font_size") }
                    Button("Bigger", systemImage: "textformat.size.larger") { state.performBindingAction("increase_font_size:1") }
                }
            }
            Section {
                Button("Reset Terminal", systemImage: "arrow.counterclockwise") { state.performBindingAction("reset") }
                Button("Terminal Settings", systemImage: "gearshape", action: actions.settings)
            }
            Section {
                Button("Close Terminal", systemImage: "xmark", role: .destructive, action: actions.close)
            }
        } label: {
            Image(systemName: "command")
                .font(.system(size: 17))
                .modifier(KeyCap())
        }
        .menuOrder(.fixed)
        .accessibilityLabel("Terminal Commands")
    }
}
