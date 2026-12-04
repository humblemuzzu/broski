import BroskiCore
import SwiftUI

/// Settings: the paired Macs on top, then what the phone does (notifications, appearance, voice),
/// then the Mac's terminal and screen, then about, with the version beneath.
struct SettingsScreen: View {
    @Environment(AppModel.self) private var model
    @Environment(\.startPairing) private var startPairing
    @AppStorage(Preference.appearance) private var appearance: Appearance = .system
    @AppStorage(TerminalPreference.theme) private var terminalTheme: TerminalThemeChoice = .broski
    @State private var hasVoiceKey = false
    @State private var path: [Route] = []

    var body: some View {
        NavigationStack(path: $path) {
            List {
                machines
                Section {
                    NavigationLink {
                        NotificationSettingsScreen()
                    } label: {
                        SettingsRow(title: "Notifications", symbol: "bell.badge.fill", value: notificationsValue)
                    }
                    NavigationLink {
                        AppearanceSettingsScreen()
                    } label: {
                        SettingsRow(title: "Appearance", symbol: "circle.lefthalf.filled", value: appearance.label)
                    }
                    NavigationLink {
                        VoiceSettingsScreen()
                    } label: {
                        SettingsRow(title: "Voice", symbol: "waveform", value: hasVoiceKey ? "Grok" : "On Device")
                    }
                }
                Section {
                    NavigationLink {
                        TerminalSettingsScreen()
                    } label: {
                        SettingsRow(title: "Terminal", symbol: "apple.terminal.fill", value: terminalTheme.title)
                    }
                    NavigationLink {
                        ExperimentalSettingsScreen()
                    } label: {
                        SettingsRow(title: "Remote Screen", symbol: "display", value: model.remoteScreenEnabled ? "On" : "Off")
                    }
                }
                Section {
                    NavigationLink {
                        AboutScreen()
                    } label: {
                        SettingsRow(title: "About", symbol: "info", value: Bundle.main.appVersion)
                    }
                }
            }
            .listStyle(.insetGrouped)
            .toolbar(tabBar, for: .tabBar)
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar(removing: .title)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Text("Settings")
                        .font(.title3.weight(.bold))
                        .fixedSize()
                        .accessibilityAddTraits(.isHeader)
                }
                .sharedBackgroundVisibility(.hidden)
            }
            .onAppear { hasVoiceKey = VoiceKeyStore().key() != nil }
            .backSwipeHaptic()
            .navigationDestination(for: Route.self) { route in
                RouteDestination(route: route).toolbar(tabBar, for: .tabBar)
            }
            .inkTint()
        }
    }

    /// Hidden on every screen of the stack while the top one hides it. A screen under the top one
    /// re-renders on its own (each Mac's link beats every second, Machines follows each status), and
    /// whichever re-rendered last decides the tab bar; so they all decide the same.
    private var tabBar: Visibility {
        path.last?.hidesTabBar == true ? .hidden : .automatic
    }

    /// Each Mac as its live link, opening Machines; then pairing another.
    private var machines: some View {
        Section {
            ForEach(model.machines) { machine in
                NavigationLink(value: Route.machines) {
                    LinkCard(machine: machine)
                }
                .navigationLinkIndicatorVisibility(.hidden)
                .accessibilityIdentifier("Machines")
            }
            Menu {
                Button("Scan Pairing Code", systemImage: "qrcode.viewfinder") { startPairing(.scan) }
                Button("Paste Pairing Link", systemImage: "doc.on.clipboard") { startPairing(.pasteFromClipboard()) }
            } label: {
                Label(model.machines.isEmpty ? "Pair a Mac" : "Pair Another Mac", systemImage: "plus")
            }
        }
    }

    private var notificationsValue: String {
        switch model.notifications.status {
        case .denied, .notDetermined: "Off"
        default: "On"
        }
    }
}

extension MachineSummary.Health {
    var dot: Color {
        switch self {
        case .ready: Palette.done
        case .settling: .secondary
        case .attention: Palette.caution
        case .revoked: Palette.failed
        }
    }
}

extension Appearance {
    var label: String {
        switch self {
        case .system: "System"
        case .light: "Light"
        case .dark: "Dark"
        }
    }
}
