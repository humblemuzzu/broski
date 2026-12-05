import BroskiCore
import SwiftUI

/// The folder whose names dictation gives the model: its entries and git's changed files.
struct PromptFolder {
    let machine: Machine
    let machineId: String
    let cwd: String
}

/// The chat's composer where what is written goes to a program rather than an agent: the terminal
/// and the Mac's screen. Send hands the text over and empties the field; the mic dictates into it,
/// with the folder's names when there is one. No model, images or slash commands: the program on
/// the other end has none of those.
struct PromptBar: View {
    let id: String
    let isEnabled: Bool
    @Binding var draft: ComposerDraft
    @Binding var focus: Bool
    var folder: PromptFolder? = nil
    let send: (String) -> Void
    @Environment(AppModel.self) private var app
    @State private var catalog = ComposerCatalog()

    var body: some View {
        ComposerView(
            draft: $draft, backend: nil, action: .send, modes: [.start], acceptsImages: false,
            isEnabled: isEnabled, catalog: catalog, choices: ComposerChoices(), choose: { _ in },
            perform: { _ in submit() }, refuse: { _ in }, focus: $focus, dictation: dictation)
            .padding(.horizontal, Spacing.m)
            .padding(.bottom, Spacing.xs)
    }

    private var dictation: DictationTarget {
        let glance = app.dictation.glance
        let folder = folder
        return DictationTarget(
            id: id,
            sources: {
                guard let folder else { return .empty }
                let (listing, git) = await glance.look(folder.machine, machineId: folder.machineId, cwd: folder.cwd)
                return DictationSources(items: [], folder: listing, git: git, cwd: folder.cwd, dictionary: [])
            },
            insert: { draft.text = Dictation.joined(draft.text, $0) },
            send: submit)
    }

    private func submit() {
        let text = draft.text
        guard isEnabled, !text.trimmed.isEmpty else { return }
        draft = ComposerDraft()
        focus = false
        send(text)
    }
}
