import BroskiCore
import Foundation
import Observation

/// A file the person picked for a terminal, read only when its turn comes: its name and bytes.
struct PickedFile {
    struct Contents {
        let name: String
        let data: Data
    }

    let read: () async throws(WorkspaceProblem) -> Contents
}

/// What a terminal screen sends to the Mac besides keystrokes: files, one after another, each one's
/// path put into the prompt for a terminal that does not type it itself; and this phone's clipboard
/// text, onto the Mac's pasteboard. Only the person's pick or tap starts either; Cancel, or the screen
/// going away (`end`), gives the file on its way up on the Mac and drops those behind it.
@Observable
final class TerminalTransfers {
    /// The file on its way: its name and size once read here, the share of it sent once it goes, how
    /// many wait behind it, and whether the person cancelled it.
    struct Sending: Equatable {
        var name: String?
        var bytes = 0
        var sent: Double?
        let waiting: Int
        var cancelled = false
    }

    typealias Upload = (_ name: String, _ bytes: Data) async throws(WorkspaceProblem) -> any MuxUploadProtocol

    private(set) var sending: Sending?
    /// A quiet word on what was done, gone after a moment.
    private(set) var note: String?
    private(set) var problem: WorkspaceProblem?

    @ObservationIgnored private var run = 0
    @ObservationIgnored private var noteRun = 0
    @ObservationIgnored private var going: (any MuxUploadProtocol)?
    /// The files' run, which holds this object only between its steps.
    @ObservationIgnored private var uploading: Task<Void, Never>?

    static let noteSeconds = 4
    /// How long a cancelled file's card says so before it goes.
    static let cancelledSeconds = 1.5

    isolated deinit {
        stop()
    }

    /// Sends `files` in order, each landed file to `insert`; a refusal stops the rest.
    func upload(_ files: [PickedFile], with upload: @escaping Upload, insert: @escaping (MuxUploaded) -> Void) {
        guard !files.isEmpty else { return }
        problem = nil
        run += 1
        let current = run
        uploading = Task { [weak self] in
            for (index, file) in files.enumerated() {
                guard self?.run == current else { return }
                self?.sending = Sending(waiting: files.count - index - 1)
                do throws(WorkspaceProblem) {
                    let contents = try await file.read()
                    guard self?.run == current else { return }
                    self?.reading(contents)
                    let handle = try await upload(contents.name, contents.data)
                    guard self?.follow(handle, run: current) == true else {
                        handle.cancel()
                        return
                    }
                    defer { self?.landed(handle) }
                    guard let uploaded = try await Self.landing(handle), self?.run == current else { return }
                    if uploaded.pasted { self?.say("Sent \(contents.name). The terminal typed its name.") }
                    insert(uploaded)
                } catch {
                    guard self?.run == current else { return }
                    self?.problem = .upload(error)
                    break
                }
            }
            if self?.run == current { self?.sending = nil }
        }
    }

    private func reading(_ contents: PickedFile.Contents) {
        sending?.name = contents.name
        sending?.bytes = contents.data.count
        sending?.sent = 0
    }

    /// Shows `handle`'s progress until it ends; false when the run it belongs to was given up meanwhile.
    private func follow(_ handle: any MuxUploadProtocol, run current: Int) -> Bool {
        guard current == run else { return false }
        going = handle
        Task { [weak self] in
            while let progress = await handle.nextProgress(), self?.run == current {
                self?.sending?.sent = progress.total == 0 ? 1 : Double(progress.sent) / Double(progress.total)
            }
        }
        return true
    }

    private func landed(_ handle: any MuxUploadProtocol) {
        if going === handle { going = nil }
    }

    /// Where `handle`'s file landed; `nil` once cancelled.
    private static func landing(_ handle: any MuxUploadProtocol) async throws(WorkspaceProblem) -> MuxUploaded? {
        do { return try await handle.finish() } catch { throw WorkspaceProblem(error) }
    }

    /// Gives up the file on its way, which the Mac then keeps nothing of, and drops those behind it;
    /// the card says so a moment.
    func cancel() {
        stop()
        guard sending != nil else { return }
        sending?.cancelled = true
        let current = run
        Task {
            try? await Task.sleep(for: .seconds(Self.cancelledSeconds))
            if current == run { sending = nil }
        }
    }

    /// The screen went away: as `cancel`, with no card left to say so. Called as it disappears, not
    /// left to `deinit`, which waits on whatever still holds this object.
    func end() {
        stop()
        sending = nil
    }

    private func stop() {
        run += 1
        uploading?.cancel()
        going?.cancel()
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
