import SwiftUI

/// A long command written in peace, with the system's editing, dictation and paste, then sent to
/// the terminal as a paste and, when wanted, Return. The last ones sent wait below to go again.
struct TerminalComposeSheet: View {
    let send: (_ text: String, _ pressReturn: Bool) -> Void
    @Environment(\.dismiss) private var dismiss
    @AppStorage(TerminalPreference.recentCommands) private var storedRecents = ""
    @AppStorage(TerminalPreference.composeReturns) private var pressReturn = true
    @State private var text = ""
    @FocusState private var editing: Bool

    private static let kept = 8
    private var recents: [String] { RecentCommands.decode(storedRecents) }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Command", text: $text, prompt: Text("git log --oneline -20"), axis: .vertical)
                        .font(.system(.body, design: .monospaced))
                        .lineLimit(3...12)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .focused($editing)
                    Toggle("Press Return", isOn: $pressReturn)
                } footer: {
                    Text("Sent as a paste, so a script of several lines arrives whole. Without Return it waits at the prompt for you to check it.")
                }
                if !recents.isEmpty {
                    Section("Recent") {
                        ForEach(recents, id: \.self) { recent in
                            Button {
                                text = recent
                                editing = true
                            } label: {
                                Text(recent)
                                    .font(.system(.callout, design: .monospaced))
                                    .foregroundStyle(.primary)
                                    .lineLimit(2)
                                    .truncationMode(.middle)
                            }
                        }
                        .onDelete { offsets in
                            var kept = recents
                            kept.remove(atOffsets: offsets)
                            storedRecents = RecentCommands.encode(kept)
                        }
                    }
                }
            }
            .navigationTitle("Compose")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", systemImage: "xmark") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Send", systemImage: "arrow.up", action: submit)
                        .prominentStyle()
                        .disabled(text.isEmpty)
                }
            }
            .onAppear { editing = true }
        }
        .tint(Palette.ink)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private func submit() {
        let sent = text
        storedRecents = RecentCommands.encode(([sent] + recents.filter { $0 != sent }).prefix(Self.kept).map(\.self))
        dismiss()
        send(sent, pressReturn)
    }
}

/// The compose sheet's last commands, newest first, as JSON so a command may hold newlines.
nonisolated enum RecentCommands {
    static func decode(_ stored: String) -> [String] {
        guard let data = stored.data(using: .utf8) else { return [] }
        return (try? JSONDecoder().decode([String].self, from: data)) ?? []
    }

    static func encode(_ commands: [String]) -> String {
        (try? JSONEncoder().encode(commands)).flatMap { String(data: $0, encoding: .utf8) } ?? ""
    }
}
