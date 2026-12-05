import XCTest

private let chatTimeout: TimeInterval = 30

/// What the chat tests share: the session `BROSKI_E2E_CHAT_SESSION` names ("Tidy the release
/// notes", renamed by `SessionEndToEndTests`) opened from its inbox row, its composer, the
/// machine's commands that script its next run, and typing over what a field holds.
extension XCTestCase {
    /// The chat session's chat, any run an earlier test left in it stopped first.
    @MainActor
    func openChat(arguments: [String] = []) throws -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments += arguments
        app.launch()
        XCTAssertTrue(app.buttons["inbox.search"].waitForExistence(timeout: chatTimeout))
        showIdle(in: app)
        let row = app.staticTexts["Tidy the release notes"].firstMatch
        let renamed = app.staticTexts["Release notes, tidied"].firstMatch
        for _ in 0..<12 where !(row.waitForExistence(timeout: 2) || renamed.exists) {
            app.collectionViews.firstMatch.swipeUp()
        }
        (row.exists ? row : renamed).tap()
        XCTAssertTrue(composer(in: app).waitForExistence(timeout: chatTimeout), "the chat opens")
        let stop = app.buttons["Stop"]
        if stop.waitForExistence(timeout: 2) {
            stop.tap()
            XCTAssertTrue(stop.waitForNonExistence(timeout: chatTimeout), "a run an earlier test left is stopped first")
        }
        return app
    }

    @MainActor
    func composer(in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any)["composer"].firstMatch
    }

    @MainActor
    func send(_ text: String, in app: XCUIApplication) {
        let field = composer(in: app)
        field.tap()
        field.typeText(text)
        app.buttons["Send"].tap()
    }

    /// The chat session's next run plays `scenario` (`packages/bridge/scripts/dev-fake-bridge/scenarios.ts`).
    func script(_ scenario: String) throws {
        let session = try XCTUnwrap(environment["BROSKI_E2E_CHAT_SESSION"])
        try command("{\"script\":\(session),\"scenario\":\"\(scenario)\"}")
    }

    /// Ends the hold the chat session's run waits in.
    func release() throws {
        let session = try XCTUnwrap(environment["BROSKI_E2E_CHAT_SESSION"])
        try command("{\"release\":\(session)}")
    }
}

extension XCUIElement {
    /// Replaces whatever the field holds with `text`.
    @MainActor
    func clearAndType(_ text: String) {
        coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.5)).tap()
        if let value = value as? String, !value.isEmpty {
            typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: value.count))
        }
        typeText(text)
    }
}
