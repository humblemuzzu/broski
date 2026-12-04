import BroskiCore
import SwiftUI

/// X11 keysyms for the keys the Mac's screen gets from the control bar (RFB sends keysyms).
enum ScreenKeysym {
    static let backspace: UInt32 = 0xff08
    static let tab: UInt32 = 0xff09
    static let `return`: UInt32 = 0xff0d
    static let escape: UInt32 = 0xff1b
    static let home: UInt32 = 0xff50
    static let left: UInt32 = 0xff51
    static let up: UInt32 = 0xff52
    static let right: UInt32 = 0xff53
    static let down: UInt32 = 0xff54
    static let pageUp: UInt32 = 0xff55
    static let pageDown: UInt32 = 0xff56
    static let end: UInt32 = 0xff57
    static let delete: UInt32 = 0xffff
}

/// A key of the screen's bar: its name for VoiceOver, its symbol, its keysym and whether it repeats.
struct ScreenKey: Identifiable {
    let title: String
    let symbol: String
    let keysym: UInt32
    var repeats = false

    var id: UInt32 { keysym }

    static let editing = [
        ScreenKey(title: "Escape", symbol: "escape", keysym: ScreenKeysym.escape),
        ScreenKey(title: "Tab", symbol: "arrow.right.to.line", keysym: ScreenKeysym.tab),
        ScreenKey(title: "Delete", symbol: "delete.left", keysym: ScreenKeysym.backspace, repeats: true),
        ScreenKey(title: "Return", symbol: "return", keysym: ScreenKeysym.return),
    ]

    static let arrows = [
        ScreenKey(title: "Left Arrow", symbol: "arrow.left", keysym: ScreenKeysym.left, repeats: true),
        ScreenKey(title: "Up Arrow", symbol: "arrow.up", keysym: ScreenKeysym.up, repeats: true),
        ScreenKey(title: "Down Arrow", symbol: "arrow.down", keysym: ScreenKeysym.down, repeats: true),
        ScreenKey(title: "Right Arrow", symbol: "arrow.right", keysym: ScreenKeysym.right, repeats: true),
    ]
}

extension ModifierKeys {
    static let ordered: [(ModifierKeys, title: String, symbol: String)] = [
        (.command, "Command", "command"),
        (.option, "Option", "option"),
        (.control, "Control", "control"),
        (.shift, "Shift", "shift"),
    ]
}

/// The Mac's own commands, behind the bar's first key: its shortcuts, sending a password, and the
/// screen itself.
struct ScreenCommandsMenu: View {
    let model: ScreenModel
    let typePassword: () -> Void

    var body: some View {
        Menu {
            Section {
                Button("Spotlight", systemImage: "magnifyingglass") { model.sendShortcut(.spotlight) }
                Button("Mission Control", systemImage: "rectangle.3.group") { model.sendShortcut(.missionControl) }
                ControlGroup {
                    Button("Previous Space", systemImage: "chevron.left.2") { model.sendShortcut(.spaceLeft) }
                    Button("Next Space", systemImage: "chevron.right.2") { model.sendShortcut(.spaceRight) }
                }
            }
            Section {
                Button("Copy to iPhone", systemImage: "doc.on.doc") { model.sendShortcut(.copy) }
                Button("Select All", systemImage: "selection.pin.in.out") { model.sendShortcut(.selectAll) }
                Button("Undo", systemImage: "arrow.uturn.backward") { model.sendShortcut(.undo) }
            }
            Section {
                Button("Type Password", systemImage: "key", action: typePassword)
                Button("Refresh Screen", systemImage: "arrow.clockwise") { model.refresh() }
                if model.hasSavedCredentials {
                    Button("Forget Saved Login", systemImage: "key.slash", role: .destructive) { model.forgetSavedCredentials() }
                }
            }
            Section {
                Button("Force Quit…", systemImage: "xmark.app") { model.sendShortcut(.forceQuit) }
            }
        } label: {
            Image(systemName: "macwindow")
                .font(.system(size: 17))
                .modifier(KeyCap())
        }
        .menuOrder(.fixed)
        .accessibilityLabel("Mac Commands")
    }
}
