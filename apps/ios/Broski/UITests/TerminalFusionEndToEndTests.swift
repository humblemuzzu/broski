import XCTest

/// A conversation and a terminal joined on the real machine, after the pairing tests: the chat
/// session refuses to move to a terminal (the test bridge's agent has no handoff); the session
/// `BROSKI_E2E_FUSION_SESSION` names ("Run it in the terminal", made by another client, so watched
/// only) says so in its chat until a terminal the Terminals tab opens is made to run it
/// (`{"locate":<the shell's process group>}`, which the daemon's link task asks the bridge about);
/// that terminal takes a photo from the library and a copy its shell makes, and the watching chat's
/// message, refused by a terminal that cannot tell whether its agent is idle, waits in its prompt bar.
/// A terminal left while a large photo is on its way up, over a slowed link, leaves none of it on the
/// Mac.
final class TerminalFusionEndToEndTests: XCTestCase {
    private let timeout: TimeInterval = 30
    private let title = "Run it in the terminal"

    @MainActor
    override func setUp() async throws {
        continueAfterFailure = false
        closeEveryTerminalAtTearDown()
    }

    private var root: URL {
        get throws { URL(fileURLWithPath: try XCTUnwrap(environment["BROSKI_E2E_ROOT"], "run through scripts/e2e-ios-app.sh")) }
    }

    @MainActor
    func test1WatchesTheTerminalsSessionAndRefusesAHandoffInPlainWords() throws {
        let watching = launch()
        openRow(in: watching).tap()
        XCTAssertTrue(
            watching.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "Running in your Mac's terminal")).firstMatch
                .waitForExistence(timeout: timeout),
            "a session another client runs is watched until a terminal of the Mac is known to run it")
        XCTAssertFalse(composer(in: watching).exists)
        try screenshot("fusion-watching")

        let app = try openChat()
        app.buttons["More"].tap()
        let handoff = app.buttons["Continue in a Terminal"]
        XCTAssertTrue(handoff.waitForExistence(timeout: timeout), "a conversation Broski hosts can move to a terminal")
        handoff.tap()
        XCTAssertTrue(
            app.staticTexts["This agent can't continue in a terminal."].waitForExistence(timeout: timeout),
            "the bridge's refusal in words")
        try screenshot("fusion-handoff-refused")
    }

    @MainActor
    func test2LinksATerminalThatTakesAPhotoAndAMacCopy() throws {
        let root = try root
        let app = launch()
        try openLinkedTerminal(in: app)

        app.typeText("printf '\\033]52;c;%s\\a' \"$(printf 'echo copied > copied.txt' | base64)\"\n")
        let copy = app.buttons["Copy Here"]
        XCTAssertTrue(copy.waitForExistence(timeout: timeout), "the shell's copy is offered")
        try screenshot("fusion-copy-offered")
        copy.tap()
        XCTAssertTrue(copy.waitForNonExistence(timeout: timeout))
        app.buttons["Hide Keyboard"].tap()
        app.buttons["terminal.compose"].tap()
        let field = composer(in: app)
        XCTAssertTrue(field.waitForExistence(timeout: timeout))
        field.press(forDuration: 1.2)
        let paste = app.descendants(matching: .any).matching(NSPredicate(
            format: "label == 'Paste' AND (elementType == %d OR elementType == %d)",
            XCUIElement.ElementType.menuItem.rawValue, XCUIElement.ElementType.button.rawValue)).firstMatch
        XCTAssertTrue(paste.waitForExistence(timeout: timeout), "the field's edit menu")
        paste.tap()
        app.buttons["Send"].tap()
        XCTAssertEqual(waitForText(root.appending(path: "copied.txt")), "copied\n", "the copy reached this phone's pasteboard")

        field.tap()
        field.typeText("cp ")
        app.buttons["terminal.send"].tap()
        app.buttons["Photo Library"].tap()
        let photo = app.images.matching(identifier: "PXGGridLayout-Info").firstMatch
        XCTAssertTrue(photo.waitForExistence(timeout: timeout), "the library shows the photo the script added, newest first")
        tapInPicker(photo, in: app)
        tapInPicker(app.buttons["Done"].firstMatch, in: app)
        XCTAssertTrue(waitForValue(field, containing: "/uploads/"), "the uploaded file's path is in the prompt")
        XCTAssertTrue(waitForValue(field, containing: ".jpg"), "the library's HEIC goes as a JPEG, named so")
        try screenshot("fusion-uploaded")
        field.typeText("fusion-photo.jpg")
        app.buttons["Send"].tap()
        let sent = try XCTUnwrap(waitForData(root.appending(path: "fusion-photo.jpg")), "the photo landed on the Mac")
        XCTAssertEqual(sent.prefix(3), Data([0xFF, 0xD8, 0xFF]), "as the JPEG its name says")
    }

    @MainActor
    func test3OpensTheLiveTerminalAndSendsTheChatsMessageThroughIt() throws {
        let root = try root
        let app = launch()
        try openLinkedTerminal(in: app)
        back(in: app)
        tab("Inbox", in: app)
        let row = openRow(in: app)
        let open = app.buttons["Open Live Terminal"]
        for _ in 0..<15 where !open.exists {
            row.swipeLeft()
            if open.waitForExistence(timeout: 2) { break }
            row.swipeRight()
            sleep(1)
        }
        try screenshot("fusion-inbox-live-terminal")
        open.tap()
        XCTAssertTrue(terminalView(in: app).waitForExistence(timeout: timeout), "the row opens the terminal")
        back(in: app)

        openRow(in: app).tap()
        let field = composer(in: app)
        XCTAssertTrue(field.waitForExistence(timeout: timeout), "a terminal runs the watched session, so its chat writes to it")
        XCTAssertTrue(app.buttons["chat.liveTerminal"].exists)
        try screenshot("fusion-chat-linked")
        field.tap()
        field.typeText("echo from-chat > from-chat.txt")
        app.buttons["Send"].tap()
        XCTAssertTrue(
            app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "This terminal can't say whether")).firstMatch
                .waitForExistence(timeout: timeout),
            "a terminal that cannot tell its agent is idle takes nothing from the chat")
        XCTAssertTrue(waitForValue(composer(in: app), containing: "echo from-chat"), "the message waits in its prompt bar")
        back(in: app)
        XCTAssertTrue(app.buttons["chat.liveTerminal"].waitForExistence(timeout: timeout))
        XCTAssertTrue(waitForValue(composer(in: app), containing: "echo from-chat"), "left unsent, it is still the chat's draft")
        try screenshot("fusion-chat-keeps-message")
        app.buttons["Send"].tap()
        XCTAssertTrue(waitForValue(composer(in: app), containing: "echo from-chat") && app.buttons["terminal.reader"].waitForExistence(timeout: timeout))
        try screenshot("fusion-chat-arrival")
        app.buttons["Send"].tap()
        XCTAssertEqual(waitForText(root.appending(path: "from-chat.txt")), "from-chat\n", "sent from the terminal, by the person")

        app.buttons["terminal.reader"].tap()
        XCTAssertTrue(app.buttons["More"].waitForExistence(timeout: timeout), "Reader opens the conversation's chat")
        XCTAssertFalse(waitForValue(composer(in: app), containing: "echo from-chat", for: 2), "sent from the terminal, the message left the chat")
        try screenshot("fusion-reader")
        back(in: app)
        back(in: app)
        XCTAssertFalse(waitForValue(composer(in: app), containing: "echo from-chat", for: 2), "the chat it came from let it go too")
    }

    @MainActor
    func test4LeavingATerminalMidUploadLeavesNothingOfItOnTheMac() throws {
        let uploads = URL(fileURLWithPath: try XCTUnwrap(environment["BROSKI_E2E_UPLOADS"], "run through scripts/e2e-ios-app.sh"))
        let before = names(in: uploads)
        try command("{\"latency\":250}")
        addTeardownBlock { try? self.command("{\"latency\":0}") }
        let app = launch()
        tab("Terminals", in: app)
        let new = app.buttons["terminals.new"]
        XCTAssertTrue(new.waitForExistence(timeout: timeout))
        new.tap()
        XCTAssertTrue(terminalView(in: app).waitForExistence(timeout: timeout))
        app.buttons["terminal.compose"].tap()
        XCTAssertTrue(composer(in: app).waitForExistence(timeout: timeout))

        app.buttons["terminal.send"].tap()
        app.buttons["Photo Library"].tap()
        let large = app.images.matching(identifier: "PXGGridLayout-Info").element(boundBy: 1)
        tapInPicker(large, in: app)
        tapInPicker(app.buttons["Done"].firstMatch, in: app)
        XCTAssertTrue(app.descendants(matching: .any)["terminal.sending"].waitForExistence(timeout: timeout))
        XCTAssertTrue(waitForNames(in: uploads) { $0.contains { $0.hasSuffix(".part") } }, "the photo is on its way up")
        try screenshot("fusion-upload-leaving")

        back(in: app)
        XCTAssertTrue(waitForNames(in: uploads) { $0 == before }, "leaving the terminal gave the photo up on the Mac")
        sleep(5)
        XCTAssertEqual(names(in: uploads), before, "nor did any of it land later")
    }

    @MainActor
    private func launch() -> XCUIApplication {
        let app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.buttons["inbox.search"].waitForExistence(timeout: timeout))
        return app
    }

    /// The fusion session's inbox row, scrolled to under Idle.
    @MainActor
    private func openRow(in app: XCUIApplication) -> XCUIElement {
        showIdle(in: app)
        let row = app.staticTexts[title].firstMatch
        for _ in 0..<12 where !row.waitForExistence(timeout: 2) {
            app.collectionViews.firstMatch.swipeUp()
        }
        return row
    }

    /// A new terminal from the Terminals tab, which the machine is told runs the fusion session:
    /// its shell writes its process group to `fusion.pid` for `{"locate":…}`.
    @MainActor
    private func openLinkedTerminal(in app: XCUIApplication) throws {
        let pidFile = try root.appending(path: "fusion.pid")
        try? FileManager.default.removeItem(at: pidFile)
        tab("Terminals", in: app)
        let new = app.buttons["terminals.new"]
        XCTAssertTrue(new.waitForExistence(timeout: timeout))
        new.tap()
        let terminal = terminalView(in: app)
        XCTAssertTrue(terminal.waitForExistence(timeout: timeout))
        terminal.tap()
        sleep(2)
        app.typeText("echo $$ > fusion.pid\n")
        let pid = try XCTUnwrap(waitForText(pidFile), "the shell said who it is")
        let session = try XCTUnwrap(environment["BROSKI_E2E_FUSION_SESSION"])
        try command("{\"locate\":\(pid.trimmingCharacters(in: .whitespacesAndNewlines)),\"session\":\(session)}")
        XCTAssertTrue(app.buttons["terminal.reader"].waitForExistence(timeout: timeout), "the terminal runs the conversation now")
    }

    /// The photo picker runs in a process of its own, whose elements report no hit point: tapped
    /// where they are drawn.
    @MainActor
    private func tapInPicker(_ element: XCUIElement, in app: XCUIApplication) {
        XCTAssertTrue(element.waitForExistence(timeout: timeout))
        let frame = element.frame
        app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: frame.midX, dy: frame.midY)).tap()
    }

    @MainActor
    private func back(in app: XCUIApplication) {
        app.buttons["BackButton"].firstMatch.tap()
    }

    @MainActor
    private func terminalView(in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: "terminal").firstMatch
    }

    @MainActor
    private func waitForValue(_ element: XCUIElement, containing text: String, for seconds: TimeInterval? = nil) -> Bool {
        for _ in 0..<Int(seconds ?? timeout) {
            if (element.value as? String)?.contains(text) == true { return true }
            sleep(1)
        }
        return false
    }

    private func waitForData(_ url: URL) -> Data? {
        for _ in 0..<Int(timeout) {
            if let data = try? Data(contentsOf: url), !data.isEmpty { return data }
            sleep(1)
        }
        return nil
    }

    private func waitForText(_ url: URL) -> String? {
        waitForData(url).map { String(decoding: $0, as: UTF8.self) }
    }

    private func names(in folder: URL) -> Set<String> {
        Set((try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? [])
    }

    private func waitForNames(in folder: URL, until done: (Set<String>) -> Bool) -> Bool {
        for _ in 0..<Int(timeout * 10) {
            if done(names(in: folder)) { return true }
            usleep(100_000)
        }
        return false
    }
}
