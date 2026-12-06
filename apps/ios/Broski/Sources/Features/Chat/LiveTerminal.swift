import BroskiCore
import Foundation

/// The Mac terminal whose program runs a chat's conversation (`Machine.liveTerminal`), and the one
/// way the chat writes to it: a message typed there only while its agent is idle.
struct LiveTerminal {
    let target: TerminalTarget
    let send: (String) async throws(WorkspaceProblem) -> Void

    static func on(_ terminals: MachineTerminals, _ target: TerminalTarget) -> LiveTerminal {
        LiveTerminal(target: target) { text throws(WorkspaceProblem) in
            try await terminals.send(text, to: target.terminal, gate: .requireIdle)
        }
    }
}

extension ChatModel {
    /// The draft as a message to the terminal running this conversation, so the terminal's program
    /// stays the conversation's only writer. A terminal that will not take it now (its agent busy or
    /// waiting, someone typing there, no way to tell it is idle) gets it in its prompt bar too, with
    /// why: the returned arrival, for the screen to open; the draft stays here until the terminal
    /// sends it (`DraftStore.delivered`). Any other failure leaves the draft here with why.
    func send(to terminal: LiveTerminal) async -> TerminalArrival? {
        let sent = draft
        let text = sent.terminalText
        guard !text.isEmpty else { return nil }
        draft = ComposerDraft()
        play(.sent)
        do throws(WorkspaceProblem) {
            try await terminal.send(text)
            return nil
        } catch {
            draft = sent.merged(before: draft)
            if let reason = WorkspaceProblem.idleSend(error) { return TerminalArrival(draft: text, reason: reason, session: target) }
            report(ChatProblem(message: error.message, detail: error.detail))
            return nil
        }
    }
}
