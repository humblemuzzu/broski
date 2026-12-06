import BroskiCore
import Foundation
import Testing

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
        #expect(chat.draft == ComposerDraft(), "the message moved to the terminal, not copied")
        for kind in [MuxErrorKind.agentBlocked, .humanTyping, .unsupported] {
            chat.draft.text = "again"
            #expect(await chat.send(to: terminal(failing: refused(kind), sent: sent)) != nil, "\(kind) waits in the terminal")
        }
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

    @Test func filesGoInOrderARefusalStopsTheRestAndCancelKeepsALateOneOut() async {
        let transfers = TerminalTransfers()
        let sent = Sent()
        var inserted: [String] = []
        let files = ["a.txt", "b.txt", "c.txt"].map { name in PickedFile(name: name) { () throws(WorkspaceProblem) in Data(name.utf8) } }
        transfers.upload(files, with: { name, _ throws(WorkspaceProblem) in
            sent.texts.append(name)
            if name == "b.txt" { throw WorkspaceProblem(ClientError.Mux(kind: .unsupported, detail: "")) }
            return MuxUploaded(path: "/u/\(name)", pasted: false)
        }, insert: { inserted.append($0.path) })
        await until { transfers.problem != nil }
        #expect(sent.texts == ["a.txt", "b.txt"], "c.txt never went")
        #expect(inserted == ["/u/a.txt"])
        #expect(transfers.problem?.message == "This terminal can't take files.")
        #expect(transfers.sending == nil)

        let gate = Gate()
        transfers.upload(Array(files.prefix(1)), with: { name, _ throws(WorkspaceProblem) in
            await gate.wait()
            return MuxUploaded(path: "/u/\(name)", pasted: false)
        }, insert: { inserted.append($0.path) })
        #expect(transfers.problem == nil, "a new pick clears the last refusal")
        await until { transfers.sending?.bytes == 5 }
        transfers.cancel()
        #expect(transfers.sending == nil)
        gate.open()
        try? await Task.sleep(for: .milliseconds(50))
        #expect(inserted == ["/u/a.txt"], "a file cancelled on its way is never put into the prompt")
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

/// Holds an upload until opened.
private final class Gate {
    private var waiting: CheckedContinuation<Void, Never>?
    private var isOpen = false

    func wait() async {
        guard !isOpen else { return }
        await withCheckedContinuation { waiting = $0 }
    }

    func open() {
        isOpen = true
        waiting?.resume()
        waiting = nil
    }
}
