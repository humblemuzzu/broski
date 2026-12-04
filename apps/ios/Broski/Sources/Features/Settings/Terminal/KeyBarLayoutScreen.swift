import SwiftUI

/// Settings › Terminal › Key Bar › Layout: each key, ticked to show on the bar, grouped by its
/// section; the sections' order left to right; and the characters the characters group offers.
struct KeyBarLayoutScreen: View {
    @AppStorage(TerminalPreference.keyBar) private var stored = ""
    @State private var confirmingReset = false

    private var layout: KeyBarLayout { KeyBarLayout.decode(stored) }

    private func update(_ change: (inout KeyBarLayout) -> Void) {
        var layout = layout
        change(&layout)
        stored = layout.encoded
    }

    var body: some View {
        List {
            ForEach(layout.order) { section in
                Section(section.title) {
                    ForEach(section.keys) { key in
                        if key == .characters {
                            charactersRow
                        } else {
                            keyRow(key)
                        }
                    }
                }
            }

            Section {
                ForEach(layout.order) { section in
                    Label(section.title, systemImage: section.keys[0].symbol)
                }
                .onMove { from, to in update { $0.order.move(fromOffsets: from, toOffset: to) } }
            } header: {
                Text("Order")
            } footer: {
                Text("Tap Edit, then drag to change the order of the bar's sections, left to right.")
            }

            Section {
                Button("Reset Layout", role: .destructive) { confirmingReset = true }
            }
        }
        .headerProminence(.increased)
        .haptic(.pickerStep, trigger: stored)
        .navigationTitle("Layout")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { EditButton() }
        .confirmationDialog("Reset the key bar?", isPresented: $confirmingReset, titleVisibility: .visible) {
            Button("Reset Layout", role: .destructive) { stored = KeyBarLayout.standard.encoded }
        } message: {
            Text("Its keys, their order and its characters go back to how they came.")
        }
    }

    private func keyRow(_ key: KeyBarKey) -> some View {
        Button {
            update { $0.set(key, shown: !$0.shows(key)) }
        } label: {
            HStack {
                Label(key.title, systemImage: key.symbol)
                    .foregroundStyle(.primary)
                Spacer()
                Image(systemName: "checkmark")
                    .font(.body.weight(.semibold))
                    .opacity(layout.shows(key) ? 1 : 0)
            }
            .contentShape(.rect)
        }
        .accessibilityAddTraits(layout.shows(key) ? .isSelected : [])
    }

    private var charactersRow: some View {
        NavigationLink {
            KeyBarCharactersScreen()
        } label: {
            Label {
                Text(KeyBarKey.characters.title)
                Text(charactersSummary)
            } icon: {
                Image(systemName: KeyBarKey.characters.symbol)
            }
        }
    }

    private var charactersSummary: String {
        guard layout.shows(.characters) else { return "Hidden" }
        let count = "\(layout.characters.count) of \(KeyBarLayout.allCharacters.count)"
        return layout.expandsCharacters ? "\(count) · each its own key" : "\(count) · in one menu"
    }
}

/// The characters group: shown or not, as its own keys or one menu, and which characters it has.
struct KeyBarCharactersScreen: View {
    @AppStorage(TerminalPreference.keyBar) private var stored = ""

    private var layout: KeyBarLayout { KeyBarLayout.decode(stored) }

    private func update(_ change: (inout KeyBarLayout) -> Void) {
        var layout = layout
        change(&layout)
        stored = layout.encoded
    }

    var body: some View {
        List {
            Section {
                Toggle("Show in Key Bar", isOn: Binding(get: { layout.shows(.characters) }, set: { shown in update { $0.set(.characters, shown: shown) } }))
                Toggle(isOn: Binding(get: { layout.expandsCharacters }, set: { expands in update { $0.expandsCharacters = expands } })) {
                    Text("Expand Group")
                    Text("Each character is its own key, instead of one key that opens them all.")
                }
            }
            Section("Characters") {
                ForEach(KeyBarLayout.allCharacters, id: \.self) { character in
                    let shown = layout.characters.contains(character)
                    Button {
                        update { $0.set(character: character, shown: !shown) }
                    } label: {
                        HStack {
                            Text(character)
                                .font(.system(.body, design: .monospaced))
                                .foregroundStyle(.primary)
                            Spacer()
                            Image(systemName: "checkmark")
                                .font(.body.weight(.semibold))
                                .opacity(shown ? 1 : 0)
                        }
                        .contentShape(.rect)
                    }
                    .accessibilityLabel(character)
                    .accessibilityAddTraits(shown ? .isSelected : [])
                }
            }
        }
        .headerProminence(.increased)
        .haptic(.pickerStep, trigger: stored)
        .navigationTitle("Characters")
        .navigationBarTitleDisplayMode(.inline)
    }
}
