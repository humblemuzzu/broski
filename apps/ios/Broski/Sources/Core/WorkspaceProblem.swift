import BroskiCore

/// What a workspace request could not do: a sentence for the screen, and the Mac's own words
/// (git's, for a refused checkout or commit) as the quieter detail.
struct WorkspaceProblem: Error, Hashable {
    let message: String
    let detail: String?
    /// The bridge's code when it refused the request; `nil` when no answer came.
    let code: RejectionCode?
    /// The terminal hub's reason when it refused the request.
    var muxKind: MuxErrorKind?
    /// The core turned the request down before sending it (`ClientError.InvalidRequest`), as one
    /// past a bound it checks, such as a file's size or a clipboard's.
    var refusedOnPhone = false

    /// The words of contract §20.4, one sentence per rejection code.
    init(_ rejection: Rejection) {
        let detail = rejection.message.isEmpty ? nil : rejection.message
        let message: String
        switch rejection.code {
        case .forbidden:
            message = "That's outside the folders this Mac shares with Broski."
        case .notFound:
            message = "That isn't on your Mac anymore."
        case .closed:
            message = "This terminal has ended."
        case .busy:
            message = "Twenty terminals are running on your Mac. Close one first."
        case .unsupported:
            message = "Your Mac can't do this."
        case .backendError:
            message = "Something went wrong on your Mac."
        case .invalidInput, .stale, .auth, .noModel, .notSteerable:
            message = "Your Mac didn't do that."
        }
        self.init(message: message, detail: detail, code: rejection.code)
    }

    /// A request that never got an answer from the workspace: the link, the bridge or the core.
    init(_ error: any Error) {
        switch error as? ClientError {
        case .Timeout:
            self.init(message: "Your Mac didn't answer in time. Try again.", detail: nil)
        case .LinkReset:
            self.init(message: "The connection to your Mac started over. Try again.", detail: nil)
        case .Overloaded:
            self.init(message: "Too many requests are waiting. Try again in a moment.", detail: nil)
        case .Incompatible(let detail):
            self.init(message: "Broski and this bridge need the same version.", detail: detail)
        case .Refused(_, let detail), .Rejected(_, let detail), .InvalidRequest(let detail):
            self.init(message: "Your Mac's bridge turned this request away.", detail: detail)
            if case .InvalidRequest = error as? ClientError { refusedOnPhone = true }
        case .Mux(let kind, let detail):
            self.init(message: Self.message(kind), detail: detail.isEmpty ? nil : detail)
            muxKind = kind
        case .NotSent, .Revoked, .Closed, .Link, .UnexpectedAnswer, nil:
            self.init(message: "Can't reach your Mac right now.", detail: nil)
        }
    }

    /// Why the terminal hub refused, in the words of what to do next.
    private static func message(_ kind: MuxErrorKind) -> String {
        switch kind {
        case .humanTyping: "Someone is typing in this terminal. Try again once they stop."
        case .agentBusy: "The agent in this terminal is working. Try again when it's done."
        case .agentBlocked: "The agent in this terminal is waiting for an answer."
        case .unsupported: "This terminal can't do that."
        case .notFound: "That terminal isn't on your Mac anymore."
        case .providerOffline: "The app that runs this terminal isn't running on your Mac."
        case .finished: "This terminal has ended."
        case .capacity: "Your Mac is running as many terminals as it can. Close one first."
        case .invalid, .conflict: "Your Mac's terminals turned this request away."
        }
    }

    /// Keystrokes while a terminal attaches again have nowhere to go.
    static let typedWhileReattaching = WorkspaceProblem(
        message: "Reconnecting to this terminal. What you typed wasn't sent.", detail: nil)

    init(message: String, detail: String?, code: RejectionCode? = nil) {
        self.message = message
        self.detail = detail
        self.code = code
    }
}
