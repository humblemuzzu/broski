import BroskiCore
import Foundation

/// The Mac terminal whose program runs a chat's conversation (`Machine.liveTerminal`), and the one
/// way the chat writes to it: a message typed there only while its agent is idle.
struct LiveTerminal {
    let target: TerminalTarget
    let send: (String) async throws(WorkspaceProblem) -> Void

    static func on(_ machine: Machine, _ target: TerminalTarget) -> LiveTerminal {
        LiveTerminal(target: target) { text throws(WorkspaceProblem) in
            // `mux.send` names the terminal, not a channel, but the core offers it on a view only: an
            // observing one, which never types or sizes, is opened for it and let go at once.
            let view: MuxTerminalView
            do {
                view = try machine.attachTerminal(terminal: target.terminal, mode: .observe, cols: 80, rows: 24, cellW: 0, cellH: 0)
            } catch {
                throw WorkspaceProblem(error)
            }
            defer { view.detach() }
            do { try await view.send(text: text, submit: true, gate: .requireIdle) } catch { throw WorkspaceProblem(error) }
        }
    }
}

extension ChatModel {
    /// The draft as a message to the terminal running this conversation, so the terminal's program
    /// stays the conversation's only writer. A terminal that will not take it now (its agent busy or
    /// waiting, someone typing there, no way to tell it is idle) gets it in its prompt bar instead,
    /// with why: the returned arrival, for the screen to open. Any other failure leaves the draft here.
    func send(to terminal: LiveTerminal) async -> TerminalArrival? {
        let sent = draft
        let text = [sent.command.map { "/" + $0.name }, sent.text.trimmed.isEmpty ? nil : sent.text.trimmed]
            .compactMap(\.self).joined(separator: " ")
        guard !text.isEmpty else { return nil }
        draft = ComposerDraft()
        play(.sent)
        do throws(WorkspaceProblem) {
            try await terminal.send(text)
            return nil
        } catch {
            if let reason = WorkspaceProblem.idleSend(error) { return TerminalArrival(draft: text, reason: reason) }
            draft = sent.merged(before: draft)
            report(ChatProblem(message: error.message, detail: error.detail))
            return nil
        }
    }
}
