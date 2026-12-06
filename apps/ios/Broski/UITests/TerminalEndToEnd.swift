import XCTest

private let terminalTimeout: TimeInterval = 30

/// What the terminal tests share: the Mac's terminals are the machine's for every test, so each
/// test that opens one leaves the hub as it found it.
extension XCTestCase {
    @MainActor
    func terminalRows(in app: XCUIApplication) -> XCUIElementQuery {
        app.descendants(matching: .any).matching(identifier: "terminal.row")
    }

    /// Swipe, Close, then the confirm: closing a Broski terminal ends its program for good.
    @MainActor
    func closeTerminal(_ row: XCUIElement, in app: XCUIApplication) {
        XCTAssertTrue(row.waitForExistence(timeout: terminalTimeout))
        row.swipeLeft()
        app.buttons["Close"].firstMatch.tap()
        let confirm = app.buttons["Close Terminal"].firstMatch
        XCTAssertTrue(confirm.waitForExistence(timeout: terminalTimeout))
        confirm.tap()
    }

    /// Once the test ends, passed or not: from a fresh launch's Terminals tab, closes each terminal
    /// the Mac lists and waits for the Mac to drop it, until none is left. A close tapped as a test
    /// ends can be lost with the app or the link it went out on.
    @MainActor
    func closeEveryTerminalAtTearDown() {
        addTeardownBlock { @MainActor in self.closeEveryTerminal() }
    }

    @MainActor
    private func closeEveryTerminal() {
        let app = XCUIApplication()
        app.launch()
        tab("Terminals", in: app)
        let rows = terminalRows(in: app)
        let empty = app.staticTexts["No terminals open"]
        while waitUntil({ empty.exists || rows.count > 0 }), !empty.exists {
            let count = rows.count
            closeTerminal(rows.firstMatch, in: app)
            guard waitUntil({ rows.count < count }) else { return XCTFail("the Mac kept a terminal it was told to close") }
        }
        XCTAssertTrue(empty.exists, "the Mac lists no terminal")
    }

    @MainActor
    private func waitUntil(_ done: () -> Bool) -> Bool {
        for _ in 0..<Int(terminalTimeout) {
            if done() { return true }
            sleep(1)
        }
        return done()
    }
}
