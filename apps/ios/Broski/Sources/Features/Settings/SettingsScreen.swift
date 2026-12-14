import BroskiCore
import SwiftUI

/// Settings: the paired Macs on top, then what the phone does (notifications, appearance, voice),
/// then the Mac's terminal and screen, then about, with the version beneath.
struct SettingsScreen: View {
    @Environment(AppModel.self) private var model
    @Environment(\.startPairing) private var startPairing
    @AppStorage(Preference.appearance) private var appearance: Appearance = .system
    @AppStorage(TerminalPreference.theme) private var terminalTheme: TerminalThemeChoice = .broski
    @AppStorage(VoicePreference.engine) private var voiceEngine = VoiceEngine.gemini.rawValue
    @State private var voiceValue = "On Device"

    var body: some View {
        NavigationStack {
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
                        SettingsRow(title: "Voice", symbol: "waveform", value: voiceValue)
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
            .onAppear {
                let engine = VoiceEngine(rawValue: voiceEngine) ?? .gemini
                voiceValue = VoiceKeyStore().key(for: engine) != nil ? engine.model : "On Device"
            }
            .backSwipeHaptic()
            .routeDestinations()
        }
        .inkTint()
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
