import BroskiCore
import Foundation
import Observation

/// A file the person picked for a terminal: its name, and its bytes read only when its turn comes.
struct PickedFile {
    let name: String
    let read: () async throws(WorkspaceProblem) -> Data
}

/// What a terminal screen sends to the Mac besides keystrokes: files, one after another, each one's
/// path put into the prompt for a terminal that does not type it itself; and this phone's clipboard
/// text, onto the Mac's pasteboard. Only the person's pick or tap starts either.
@Observable
final class TerminalTransfers {
    /// The file on its way, and how many wait behind it.
    struct Sending: Equatable {
        let name: String
        let bytes: Int
        let waiting: Int
    }

    typealias Upload = (_ name: String, _ bytes: Data) async throws(WorkspaceProblem) -> MuxUploaded

    private(set) var sending: Sending?
    /// A quiet word on what was done, gone after a moment.
    private(set) var note: String?
    private(set) var problem: WorkspaceProblem?

    @ObservationIgnored private var run = 0
    @ObservationIgnored private var noteRun = 0

    static let noteSeconds = 4

    /// Sends `files` in order, each landed file to `insert`; a refusal stops the rest.
    func upload(_ files: [PickedFile], with upload: @escaping Upload, insert: @escaping (MuxUploaded) -> Void) {
        guard !files.isEmpty else { return }
        problem = nil
        run += 1
        let current = run
        Task {
            for (index, file) in files.enumerated() {
                guard current == run else { return }
                do throws(WorkspaceProblem) {
                    sending = Sending(name: file.name, bytes: 0, waiting: files.count - index - 1)
                    let bytes = try await file.read()
                    guard current == run else { return }
                    sending = Sending(name: file.name, bytes: bytes.count, waiting: files.count - index - 1)
                    let uploaded = try await upload(file.name, bytes)
                    guard current == run else { return }
                    if uploaded.pasted { say("Sent \(file.name). The terminal typed its name.") }
                    insert(uploaded)
                } catch {
                    guard current == run else { return }
                    problem = .upload(error)
                    break
                }
            }
            if current == run { sending = nil }
        }
    }

    /// Stops waiting for the file on its way and drops those behind it. The core's upload cannot be
    /// stopped from Swift (an awaited UniFFI call runs to its end), so a file already going lands on
    /// the Mac unused; its path is never put into the prompt.
    func cancel() {
        run += 1
        sending = nil
    }

    /// This phone's clipboard text onto the Mac's pasteboard, read on the person's tap.
    func sendClipboard(_ clipboard: Clipboard, with send: (String) async throws(WorkspaceProblem) -> Void) async {
        problem = nil
        switch clipboard {
        case .empty:
            problem = .clipboardEmpty
        case .refused:
            problem = .clipboardRefused
        case .text(let text):
            do throws(WorkspaceProblem) {
                try await send(text)
                say("Sent to your Mac's clipboard.")
            } catch {
                problem = .clipboard(error)
            }
        }
    }

    func dismissProblem() {
        problem = nil
    }

    private func say(_ words: String) {
        note = words
        noteRun += 1
        let current = noteRun
        Task {
            try? await Task.sleep(for: .seconds(Self.noteSeconds))
            if current == noteRun { note = nil }
        }
    }

    /// The prompt's draft with the uploaded file's path put at its end as one shell word, apart from
    /// what was typed and followed by a space so typing goes on. A terminal that typed the path
    /// itself (Rex) leaves the draft as it was.
    static func inserting(_ uploaded: MuxUploaded, into draft: String) -> String {
        guard !uploaded.pasted else { return draft }
        let gap = draft.isEmpty || draft.last?.isWhitespace == true ? "" : " "
        return draft + gap + muxQuotedPath(path: uploaded.path) + " "
    }
}
