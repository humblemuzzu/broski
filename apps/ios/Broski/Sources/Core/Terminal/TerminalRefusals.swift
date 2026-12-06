import BroskiCore

/// What the Mac's terminal hub refused, worded for the request that was refused. The hub's own words
/// stay beneath as the detail; a failure that is not the hub's keeps `WorkspaceProblem`'s words.
extension WorkspaceProblem {
    /// Continue in a Terminal: the bridge let the conversation go only when nothing was in flight.
    static func handoff(_ problem: WorkspaceProblem) -> WorkspaceProblem {
        switch problem.muxKind {
        case .agentBusy: problem.worded("It's working. Wait until it's idle.")
        case .notFound: problem.worded("This conversation isn't on your Mac anymore.")
        case .unsupported: problem.worded("This agent can't continue in a terminal.")
        case .providerOffline: problem.worded("Your Mac didn't let go of this conversation. Try again in a moment.")
        default: problem
        }
    }

    /// A message from the chat the terminal running its conversation would not take now; it waits in
    /// the terminal's prompt bar. `nil` for a failure the terminal screen could not help with, which
    /// the chat keeps.
    static func idleSend(_ problem: WorkspaceProblem) -> WorkspaceProblem? {
        switch problem.muxKind {
        case .agentBusy: problem.worded("The agent is working. Your message is here to send once it's idle.")
        case .agentBlocked: problem.worded("The agent is waiting for an answer here. Your message is here to send after.")
        case .humanTyping: problem.worded("Someone is typing in this terminal. Your message is here to send when they stop.")
        case .unsupported: problem.worded("This terminal can't say whether its agent is idle. Your message is here to send when it is.")
        default: nil
        }
    }

    /// A file the terminal did not take. One the core refused before sending is past its bounds: the
    /// size (checked here first, so rarely) or the name, its words beneath saying which.
    static func upload(_ problem: WorkspaceProblem) -> WorkspaceProblem {
        if problem.refusedOnPhone { return problem.worded("That file is too big for a terminal, or its name too long.") }
        switch problem.muxKind {
        case .unsupported: return problem.worded("This terminal can't take files.")
        case .invalid: return problem.worded("Your Mac didn't take the file. It may be too big for this terminal.")
        default: return problem
        }
    }

    /// Text the Mac's pasteboard did not take. Empty text never gets this far, so text the core
    /// refused before sending is past its size.
    static func clipboard(_ problem: WorkspaceProblem) -> WorkspaceProblem {
        if problem.refusedOnPhone { return problem.worded("That's too long for your Mac's clipboard.") }
        return problem.muxKind == .unsupported ? problem.worded("Your Mac can't take a clipboard from here.") : problem
    }

    static let fileTooBig = WorkspaceProblem(message: "That file is over 25 MB, more than a terminal takes.", detail: nil)
    static let fileUnreadable = WorkspaceProblem(message: "That file couldn't be read on this iPhone.", detail: nil)
    static let clipboardEmpty = WorkspaceProblem(message: "There's no text on this iPhone's clipboard. Copy some, then send it.", detail: nil)
    static let clipboardRefused = WorkspaceProblem(message: "Broski wasn't allowed to read this iPhone's clipboard.", detail: nil)

    private func worded(_ message: String) -> WorkspaceProblem {
        var worded = WorkspaceProblem(message: message, detail: detail, code: code)
        worded.muxKind = muxKind
        worded.refusedOnPhone = refusedOnPhone
        return worded
    }
}
