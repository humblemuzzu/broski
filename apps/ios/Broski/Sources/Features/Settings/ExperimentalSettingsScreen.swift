import SwiftUI

/// Settings › Remote Screen: the opt-in that stays off on both phone and Mac until turned on, how
/// the pointer moves, which way two fingers scroll, and the gestures the screen answers.
struct ExperimentalSettingsScreen: View {
    @Environment(AppModel.self) private var model
    @AppStorage(Preference.screenPointer) private var pointer: PointerMode = .trackpad
    @AppStorage(Preference.screenNaturalScrolling) private var naturalScrolling = true

    private var remoteScreen: Binding<Bool> {
        Binding(
            get: { model.remoteScreenEnabled },
            set: { model.setRemoteScreenEnabled($0) }
        )
    }

    var body: some View {
        Form {
            Section {
                Toggle("Remote Mac Screen", isOn: remoteScreen)
            } footer: {
                Text("See and control your Mac's screen, and answer its password and permission prompts, over your encrypted link. Off on both your phone and Mac until you turn it on here. Needs Screen Sharing on in your Mac's System Settings › General › Sharing, and your Mac login.")
            }

            Section {
                Picker("Pointer", selection: $pointer) {
                    Text("Trackpad").tag(PointerMode.trackpad)
                    Text("Touch").tag(PointerMode.directTouch)
                }
                Toggle(isOn: $naturalScrolling) {
                    Text("Natural Scrolling")
                    Text("Content follows your fingers, as on a Mac's trackpad.")
                }
            } header: {
                Text("Pointer")
            } footer: {
                Text("Trackpad moves the pointer as you drag and clicks where it is. Touch clicks where you tap. The bar's hand key switches between them; the screen opens the way you left it.")
            }

            Section {
                GestureNote(symbol: "hand.draw", text: "Drag one finger to move the pointer; tap to click, tap twice to double-click.")
                GestureNote(symbol: "hand.point.up.left.and.text", text: "Drag two fingers to scroll; tap with two to right-click.")
                GestureNote(symbol: "arrow.up.left.and.arrow.down.right", text: "Pinch to zoom in; the zoom's chip fits the whole screen again.")
                GestureNote(symbol: "keyboard", text: "The keyboard key types straight into the Mac, key by key, under any modifier you hold.")
            } header: {
                Text("Gestures")
            }
        }
        .headerProminence(.increased)
        .navigationTitle("Remote Screen")
        .navigationBarTitleDisplayMode(.inline)
    }
}

private struct GestureNote: View {
    let symbol: String
    let text: String

    var body: some View {
        Label {
            Text(text).font(.subheadline).foregroundStyle(.secondary)
        } icon: {
            Image(systemName: symbol).foregroundStyle(.secondary)
        }
    }
}
