import BroskiCore
import SwiftUI
import UIKit

/// Settings › About: the version, where the source lives, its licence, protocol versions, how the
/// link is kept private, and the version and debug details to paste into a report.
struct AboutScreen: View {
    private static let source = URL(string: "https://github.com/humblemuzzu/broski")!
    @Environment(AppModel.self) private var model
    @State private var copied = 0

    var body: some View {
        Form {
            Section {
                VStack(spacing: Spacing.m) {
                    BroskiMark(side: 72)
                    VStack(spacing: Spacing.xxs) {
                        Text("Broski").font(.title2.weight(.semibold))
                        Text("Version \(Bundle.main.appVersion) (\(Bundle.main.buildNumber))")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, Spacing.m)
                .listRowBackground(Color.clear)
            }
            Section {
                Link(destination: Self.source) {
                    LabeledContent("Source Code") {
                        Image(systemName: "arrow.up.right").foregroundStyle(.secondary)
                    }
                }
                .foregroundStyle(.primary)
                LabeledContent("License", value: "MIT")
            } footer: {
                Label(
                    "Everything between this phone and your Mac is end-to-end encrypted. The relay can't read it.",
                    systemImage: "lock.fill"
                )
                .padding(.top, Spacing.xs)
            }
            Section("Versions") {
                LabeledContent("Core", value: coreDescription)
                ForEach(model.machines) { machine in
                    LabeledContent(machine.name, value: machine.bridgeVersion.map { "Bridge \($0)" } ?? machine.summary.line)
                }
            }
            Section {
                Button("Copy Version Info", systemImage: "info.circle") { copy(versionInfo) }
                Button("Copy Debug Info", systemImage: "doc.on.clipboard") { copy(debugInfo) }
            } header: {
                Text("Report a Problem")
            } footer: {
                Text("Paste version info into a report. Debug info adds each Mac's bridge and how this phone reaches it; it stays on your clipboard until you paste it.")
            }
        }
        .headerProminence(.increased)
        .haptic(.confirmed, trigger: copied)
        .navigationTitle("About")
        .navigationBarTitleDisplayMode(.inline)
    }

    private var coreDescription: String {
        let core = coreVersion()
        return "\(core.library) · protocol \(core.protocol.major).\(core.protocol.minor)"
    }

    /// The app, its core, and the phone it runs on.
    private var versionInfo: String {
        let device = UIDevice.current
        return "Broski \(Bundle.main.appVersion) (\(Bundle.main.buildNumber)) · \(coreDescription) · \(device.systemName) \(device.systemVersion) · \(Self.hardware)"
    }

    /// Version info and, for each paired Mac, its bridge, its state and its route.
    private var debugInfo: String {
        let macs = model.machines.map { machine in
            let link = machine.status.link
            let route = link.route == .lan ? "LAN" : "relay"
            let bridge = machine.bridgeVersion.map { "bridge \($0)" } ?? "no bridge"
            return "- \(machine.name): \(bridge) · \(machine.summary.line) · \(route)"
        }
        return ([versionInfo, "Macs:"] + (macs.isEmpty ? ["- none paired"] : macs)).joined(separator: "\n")
    }

    /// The model identifier (`iPhone18,2`), not the marketing name.
    private static var hardware: String {
        var info = utsname()
        uname(&info)
        return withUnsafeBytes(of: &info.machine) { bytes in
            String(decoding: bytes.prefix { $0 != 0 }, as: UTF8.self)
        }
    }

    private func copy(_ text: String) {
        UIPasteboard.general.string = text
        copied += 1
    }
}
