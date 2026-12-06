import BroskiCore
import Foundation
import Testing
import UIKit

@testable import Broski

/// The two planes meeting on the phone: where a terminal's push leads, what the chat does with a
/// message for the terminal running its conversation, the words of a refused handoff, files and
/// clipboard text from the phone, and a copy made on the Mac.
@Suite
struct TerminalFusionTests {
    private static let machine = "m1"

    @Test func aTerminalPushWithNoConversationOpensTheTerminalAndALinkedOneItsChat() {
        let unlinked = PushTarget([
            "machine": Self.machine, "kind": "attention", "backend": "terminal", "session": "herdr-core:default/t1",
            "terminal": "herdr-core:default/t1", "request": "t-0123",
        ])
        #expect(unlinked.route == .terminal(TerminalTarget(machineId: Self.machine, terminal: "herdr-core:default/t1")))

        let linked = PushTarget([
            "machine": Self.machine, "kind": "done", "backend": "claude-code", "session": "s-9", "terminal": "tmux/%3",
        ])
        #expect(linked.route == .session(SessionTarget(machineId: Self.machine, session: SessionRef(backend: "claude-code", sessionId: "s-9"))))
        #expect(linked.terminal == TerminalTarget(machineId: Self.machine, terminal: "tmux/%3"), "the terminal on screen hides it too")

        let session = PushTarget(["machine": Self.machine, "backend": "pi", "session": "s-1"])
        #expect(session.route == .session(machineId: Self.machine, session: SessionRef(backend: "pi", sessionId: "s-1")))
        #expect(session.terminal == nil)
        #expect(PushTarget(["machine": Self.machine, "kind": "mac_dialog"]).route == .screen(machineId: Self.machine))
        #expect(PushTarget(["backend": "terminal", "terminal": "t"]).route == nil, "no machine, nowhere to go")
    }

    private func refused(_ kind: MuxErrorKind) -> WorkspaceProblem {
        WorkspaceProblem(ClientError.Mux(kind: kind, detail: "from the hub"))
    }

    @Test func aRefusedHandoffSaysWhatToDoWithTheHubsWordsBeneath() {
        #expect(WorkspaceProblem.handoff(refused(.agentBusy)).message == "It's working. Wait until it's idle.")
        #expect(WorkspaceProblem.handoff(refused(.agentBusy)).detail == "from the hub")
        #expect(WorkspaceProblem.handoff(refused(.unsupported)).message == "This agent can't continue in a terminal.")
        #expect(WorkspaceProblem.handoff(refused(.notFound)).message == "This conversation isn't on your Mac anymore.")
        #expect(WorkspaceProblem.handoff(refused(.providerOffline)).message.hasPrefix("Your Mac didn't let go"))
        #expect(WorkspaceProblem.handoff(refused(.capacity)) == refused(.capacity), "the create's own refusal keeps its words")
        let lost = WorkspaceProblem(ClientError.Timeout)
        #expect(WorkspaceProblem.handoff(lost) == lost)
    }

    private func chat(_ drafts: DraftStore = DraftStore()) -> ChatModel {
        let session = SessionRef(backend: "claude-code", sessionId: "s-9")
        return ChatModel(
            target: SessionTarget(machineId: Self.machine, session: session), requests: ScriptedChat().requests, drafts: drafts
        ) { _ in ScriptedSessionView() }
    }

    private func terminal(failing failure: WorkspaceProblem? = nil, sent: Sent) -> LiveTerminal {
        LiveTerminal(target: TerminalTarget(machineId: Self.machine, terminal: "tmux/%3")) { text throws(WorkspaceProblem) in
            sent.texts.append(text)
            if let failure { throw failure }
        }
    }

    @Test func aMessageForTheTerminalGoesThereOnlyWhileItsAgentIsIdleElseWaitsInItsPromptBar() async {
        let sent = Sent()
        let chat = chat()
        chat.draft.text = "  run the tests "
        #expect(await chat.send(to: terminal(sent: sent)) == nil)
        #expect(sent.texts == ["run the tests"])
        #expect(chat.draft == ComposerDraft())

        chat.draft.text = "now fix them"
        let arrival = await chat.send(to: terminal(failing: refused(.agentBusy), sent: sent))
        #expect(arrival?.draft == "now fix them")
        #expect(arrival?.reason.message == "The agent is working. Your message is here to send once it's idle.")
        #expect(arrival?.session == chat.target)
        #expect(chat.draft.text == "now fix them", "it stays the chat's draft until the terminal sends it")
        for kind in [MuxErrorKind.agentBlocked, .humanTyping, .unsupported] {
            chat.draft.text = "again"
            #expect(await chat.send(to: terminal(failing: refused(kind), sent: sent)) != nil, "\(kind) waits in the terminal")
        }
    }

    @Test func aMessageWaitingInTheTerminalLeavesTheChatOnlyOnceTheTerminalSendsIt() async throws {
        let drafts = DraftStore()
        let chat = chat(drafts)
        chat.draft.text = "now fix them"
        let arrival = try #require(await chat.send(to: terminal(failing: refused(.agentBusy), sent: Sent())))
        chat.draftMayHaveLeft()
        #expect(chat.draft.text == "now fix them", "left unsent in the terminal, it is still the chat's")
        drafts.delivered("something else", for: arrival.session)
        chat.draftMayHaveLeft()
        #expect(chat.draft.text == "now fix them", "another message sent there leaves this one")
        drafts.delivered(arrival.draft, for: arrival.session)
        chat.draftMayHaveLeft()
        #expect(chat.draft == ComposerDraft(), "sent from the terminal, it leaves the chat too")
        #expect(self.chat(drafts).draft == ComposerDraft(), "nor does the chat opened again find it")
    }

    @Test func aMessageThatNeverReachedTheTerminalStaysInTheChatWithWhy() async {
        let chat = chat()
        chat.draft.text = "run the tests"
        let arrival = await chat.send(to: terminal(failing: WorkspaceProblem(ClientError.Timeout), sent: Sent()))
        #expect(arrival == nil)
        #expect(chat.draft.text == "run the tests")
        #expect(chat.notices.map(\.message) == ["Your Mac didn't answer in time. Try again."])
    }

    @Test func anUploadedPathGoesIntoTheDraftAsOneShellWordUnlessTheTerminalTypedIt() {
        let plain = MuxUploaded(path: "/Users/me/.broski/uploads/9f-shot.png", pasted: false)
        #expect(TerminalTransfers.inserting(plain, into: "") == "/Users/me/.broski/uploads/9f-shot.png ")
        #expect(TerminalTransfers.inserting(plain, into: "cat") == "cat /Users/me/.broski/uploads/9f-shot.png ")
        #expect(TerminalTransfers.inserting(plain, into: "cat ") == "cat /Users/me/.broski/uploads/9f-shot.png ")
        let spaced = MuxUploaded(path: "/tmp/it's here.png", pasted: false)
        #expect(TerminalTransfers.inserting(spaced, into: "open") == #"open '/tmp/it'\''s here.png' "#)
        #expect(TerminalTransfers.inserting(MuxUploaded(path: "shot.png", pasted: true), into: "look at ") == "look at ")
    }

    @Test func filesGoInOrderShowingHowMuchWentAndARefusalStopsTheRest() async {
        let transfers = TerminalTransfers()
        let sent = Sent()
        var inserted: [String] = []
        transfers.upload(Self.files("a.txt", "b.txt", "c.txt"), with: { name, _ throws(WorkspaceProblem) in
            sent.texts.append(name)
            if name == "b.txt" { throw WorkspaceProblem(ClientError.Mux(kind: .unsupported, detail: "")) }
            return ScriptedUpload(landing: MuxUploaded(path: "/u/\(name)", pasted: false))
        }, insert: { inserted.append($0.path) })
        await until { transfers.problem != nil }
        #expect(sent.texts == ["a.txt", "b.txt"], "c.txt never went")
        #expect(inserted == ["/u/a.txt"])
        #expect(transfers.problem?.message == "This terminal can't take files.")
        #expect(transfers.sending == nil)
    }

    @Test func cancelGivesTheFileOnItsWayUpOnTheMacAndTheCardSaysSo() async {
        let transfers = TerminalTransfers()
        let held = ScriptedUpload(landing: MuxUploaded(path: "/u/a.txt", pasted: false), held: true)
        var inserted: [String] = []
        transfers.upload(Self.files("a.txt", "b.txt"), with: { _, _ throws(WorkspaceProblem) in held }, insert: { inserted.append($0.path) })
        await until { transfers.sending?.sent == 0.5 }
        #expect(transfers.sending?.name == "a.txt" && transfers.sending?.waiting == 1)
        transfers.cancel()
        #expect(held.cancelled, "Cancel reaches the core's upload, which gives it up on the Mac")
        #expect(transfers.sending?.cancelled == true, "the card says Cancelled")
        await until { transfers.sending == nil }
        #expect(inserted.isEmpty, "a cancelled file is never put into the prompt, nor does b.txt go")
    }

    @Test func aScreenThatGoesAwayGivesTheFileOnItsWayUp() async {
        let held = ScriptedUpload(landing: MuxUploaded(path: "/u/a.txt", pasted: false), held: true)
        var inserted: [String] = []
        var transfers: TerminalTransfers? = TerminalTransfers()
        weak let gone = transfers
        transfers?.upload(Self.files("a.txt"), with: { _, _ throws(WorkspaceProblem) in held }, insert: { inserted.append($0.path) })
        await until { transfers?.sending?.sent == 0.5 }
        transfers = nil
        #expect(gone == nil, "the run holds the screen's transfers only between its steps")
        #expect(held.cancelled, "the core's upload is given up on the Mac")
        await Task.yield()
        #expect(inserted.isEmpty)
    }

    @Test func aScreenThatGoesAwayGivesUpItsUploadThoughTheRunHoldsTheScreen() async {
        let held = ScriptedUpload(landing: MuxUploaded(path: "/u/a.txt", pasted: false), held: true)
        let sent = Sent()
        var screen: Screen? = Screen()
        weak let gone = screen
        screen?.pick(Self.files("a.txt", "b.txt")) { name, _ throws(WorkspaceProblem) in
            sent.texts.append(name)
            return held
        }
        await until { screen?.transfers.sending?.sent == 0.5 }
        screen?.disappear()
        #expect(held.cancelled, "the core's upload is given up on the Mac")
        #expect(screen?.transfers.sending == nil, "no Cancelled card on a screen that is gone")
        screen = nil
        await until { gone == nil }
        #expect(sent.texts == ["a.txt"], "b.txt never goes")
    }

    @Test func aRefusalBeforeSendingIsWordedForWhatWasSent() {
        let past = WorkspaceProblem(ClientError.InvalidRequest(detail: "a file is at most 25 MiB"))
        #expect(past.message == "Your Mac's bridge turned this request away.", "past a bound, worded only where the bound is known")
        #expect(WorkspaceProblem.upload(past).message == "That file is too big for a terminal, or its name too long.")
        #expect(WorkspaceProblem.upload(past).detail == "a file is at most 25 MiB")
        #expect(WorkspaceProblem.clipboard(past).message == "That's too long for your Mac's clipboard.")
        #expect(WorkspaceProblem.upload(WorkspaceProblem(ClientError.Timeout)).message == "Your Mac didn't answer in time. Try again.")
    }

    @Test func aHeicPhotoGoesAsTheJpegItsNameSays() throws {
        let heic = try Data(contentsOf: try #require(Bundle(for: Sent.self).url(forResource: "photo", withExtension: "heic")))
        let converted = try PickedFile.photo(heic, named: "photo-1")
        #expect(converted.name == "photo-1.jpg")
        #expect(converted.data.prefix(3) == Data([0xFF, 0xD8, 0xFF]), "JPEG bytes under a .jpg name")
        let png = try #require(UIImage(data: converted.data)?.pngData())
        let kept = try PickedFile.photo(png, named: "photo-2")
        #expect(kept.name == "photo-2.png" && kept.data == png, "a PNG goes as it is")
        let jpeg = try PickedFile.photo(converted.data, named: "photo-3")
        #expect(jpeg.name == "photo-3.jpg" && jpeg.data == converted.data, "a JPEG goes as it is, named as a camera's shot")
    }

    private static func files(_ names: String...) -> [PickedFile] {
        names.map { name in PickedFile { () throws(WorkspaceProblem) in PickedFile.Contents(name: name, data: Data(name.utf8)) } }
    }

    @Test func clipboardTextGoesToTheMacOnlyWhenThereIsSomeToSend() async {
        let transfers = TerminalTransfers()
        let sent = Sent()
        let send: (String) async throws(WorkspaceProblem) -> Void = { sent.texts.append($0) }
        await transfers.sendClipboard(.empty, with: send)
        #expect(transfers.problem == .clipboardEmpty)
        await transfers.sendClipboard(.refused, with: send)
        #expect(transfers.problem == .clipboardRefused)
        await transfers.sendClipboard(.text("npm test"), with: send)
        #expect(sent.texts == ["npm test"])
        #expect(transfers.problem == nil && transfers.note == "Sent to your Mac's clipboard.")
        await transfers.sendClipboard(.text("x")) { _ throws(WorkspaceProblem) in throw WorkspaceProblem(ClientError.Mux(kind: .unsupported, detail: "")) }
        #expect(transfers.problem?.message == "Your Mac can't take a clipboard from here.")
    }

    @Test func aCopyOnTheMacIsOfferedUntilTakenDismissedOrReplacedAndNeverTakenByItself() async {
        let view = ScriptedMuxView(updates: [.sizeControl(cols: 80, rows: 24, leads: false)])
        let model = await TerminalModel.live(view, caps: .broski)
        #expect(model.copied == nil)

        view.push(.clipboard(text: "first"))
        await until { model.copied == "first" }
        view.push(.clipboard(text: "second"))
        await until { model.copied == "second" }
        #expect(model.takeCopy() == "second")
        #expect(model.copied == nil && model.takeCopy() == nil, "taken once")

        view.push(.clipboard(text: "third"))
        await until { model.copied == "third" }
        model.dismissCopy()
        #expect(model.copied == nil)
    }
}

/// What a scripted terminal or upload was handed.
private final class Sent {
    var texts: [String] = []
}

/// A terminal screen's part in an upload: it owns the transfers and its prompt, which each landed
/// file's `insert` writes, so the run holds the screen until it ends.
private final class Screen {
    let transfers = TerminalTransfers()
    var prompt = ""

    func pick(_ files: [PickedFile], with upload: @escaping TerminalTransfers.Upload) {
        transfers.upload(files, with: upload) { uploaded in
            self.prompt = TerminalTransfers.inserting(uploaded, into: self.prompt)
        }
    }

    func disappear() {
        transfers.end()
    }
}

/// A stand-in for the core's upload: half its bytes sent, then landing at once, or, `held`, only
/// once cancelled, when it lands nowhere.
private final class ScriptedUpload: MuxUploadProtocol, @unchecked Sendable {
    private let lock = NSLock()
    private let landing: MuxUploaded
    private let held: Bool
    private var counts: [MuxUploadProgress] = [MuxUploadProgress(sent: 5, total: 10)]
    private var stopped: CheckedContinuation<Void, Never>?
    private var isCancelled = false

    var cancelled: Bool { lock.withLock { isCancelled } }

    init(landing: MuxUploaded, held: Bool = false) {
        self.landing = landing
        self.held = held
    }

    func cancel() {
        let waiter = lock.withLock {
            isCancelled = true
            defer { stopped = nil }
            return stopped
        }
        waiter?.resume()
    }

    func nextProgress() async -> MuxUploadProgress? {
        lock.withLock { counts.isEmpty ? nil : counts.removeFirst() }
    }

    func finish() async throws -> MuxUploaded? {
        guard held else { return landing }
        await withCheckedContinuation { waiting in
            let now = lock.withLock {
                if !isCancelled { stopped = waiting }
                return isCancelled
            }
            if now { waiting.resume() }
        }
        return nil
    }
}
