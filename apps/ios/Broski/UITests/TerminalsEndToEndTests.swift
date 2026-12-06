import XCTest

/// The Terminals tab against the real machine, after the pairing tests: the test machine's daemon
/// serves Broski's own terminals (`/bin/sh` in a home of its own), opened in the folder the bridge
/// names home, the served root (`BROSKI_E2E_ROOT`).
final class TerminalsEndToEndTests: XCTestCase {
    private let timeout: TimeInterval = 30

    override func setUp() {
        continueAfterFailure = false
    }

    private var root: String {
        get throws { try XCTUnwrap(environment["BROSKI_E2E_ROOT"], "run through scripts/e2e-ios-app.sh") }
    }

    @MainActor
    func test1OpensATerminalTypesIntoItWatchesItAndClosesIt() throws {
        let output = URL(fileURLWithPath: try root).appending(path: "from-the-tab.txt")
        try? FileManager.default.removeItem(at: output)
        let app = XCUIApplication()
        app.launch()
        tab("Terminals", in: app)
        XCTAssertTrue(app.staticTexts["No terminals open"].waitForExistence(timeout: timeout))
        try screenshot("terminals-empty-light")

        openNewTerminal(in: app)
        let terminal = terminalView(in: app)
        terminal.tap()
        sleep(2)
        app.typeText("echo tab | tee from-the-tab.txt\n")
        XCTAssertTrue(waitForFile(output, containing: "tab\n"), "the shell on the machine ran what was typed")
        XCTAssertEqual(sizeButton(in: app).value as? String, "Sized for this iPhone", "a terminal this phone opened is sized for it")
        sleep(1)
        try screenshot("terminals-typed-light")

        back(in: app)
        let row = terminalRow(in: app)
        XCTAssertTrue(row.waitForExistence(timeout: timeout), "the tab lists the terminal")
        try screenshot("terminals-light")

        row.tap()
        XCTAssertTrue(terminalView(in: app).waitForExistence(timeout: timeout))
        let size = sizeButton(in: app)
        XCTAssertTrue(size.waitForExistence(timeout: timeout))
        XCTAssertEqual(size.value as? String, "Your Mac sets the size", "a terminal opened from the list only watches")
        sleep(1)
        try screenshot("terminals-watching-light")
        terminalView(in: app).tap()
        XCTAssertTrue(waitForValue(size, "Sized for this iPhone"), "reaching for the keyboard takes the size")
        app.typeText("echo again >> from-the-tab.txt\n")
        XCTAssertTrue(waitForFile(output, containing: "tab\nagain\n"), "typing goes on once the phone took the size")

        back(in: app)
        close(terminalRow(in: app), in: app)
        XCTAssertTrue(app.staticTexts["No terminals open"].waitForExistence(timeout: timeout), "the closed terminal leaves the list")
    }

    @MainActor
    func test2LaysOutInDark() throws {
        let app = XCUIApplication()
        app.launch()
        setAppearance("Dark", in: app)
        tab("Terminals", in: app)
        openNewTerminal(in: app)
        terminalView(in: app).tap()
        sleep(2)
        app.typeText("ls -la\n")
        sleep(2)
        try screenshot("terminals-terminal-dark")
        back(in: app)
        XCTAssertTrue(terminalRow(in: app).waitForExistence(timeout: timeout))
        try screenshot("terminals-dark")
        close(terminalRow(in: app), in: app)

        tab("Settings", in: app)
        app.buttons["Machines"].firstMatch.tap()
        let providers = app.buttons["machine.terminals"].firstMatch
        XCTAssertTrue(providers.waitForExistence(timeout: timeout))
        providers.tap()
        XCTAssertTrue(app.switches.firstMatch.waitForExistence(timeout: timeout), "the Mac's terminal providers are listed with their switches")
        try screenshot("terminals-providers-dark")
        app.terminate()
        app.launch()
        setAppearance("System", in: app)
    }

    /// A terminal sized in landscape, then opened in portrait from the list: it is drawn at the
    /// landscape grid, fitted to the width, so the long line stays one line.
    @MainActor
    func test3WatchesAtTheSizeAnotherScreenSet() throws {
        let app = XCUIApplication()
        app.launch()
        tab("Terminals", in: app)
        XCUIDevice.shared.orientation = .landscapeLeft
        openNewTerminal(in: app)
        terminalView(in: app).tap()
        sleep(2)
        app.typeText("clear; printf '%090d|\\n' 0\n")
        sleep(2)
        try screenshot("terminals-landscape")
        back(in: app)
        XCUIDevice.shared.orientation = .portrait
        let row = terminalRow(in: app)
        XCTAssertTrue(row.waitForExistence(timeout: timeout))
        row.tap()
        let size = sizeButton(in: app)
        XCTAssertTrue(size.waitForExistence(timeout: timeout))
        XCTAssertEqual(size.value as? String, "Your Mac sets the size")
        sleep(2)
        try screenshot("terminals-fitted")
        back(in: app)
        close(terminalRow(in: app), in: app)
    }

    @MainActor
    private func openNewTerminal(in app: XCUIApplication) {
        let new = app.buttons["terminals.new"]
        XCTAssertTrue(new.waitForExistence(timeout: timeout))
        XCTAssertTrue(waitForEnabled(new), "the Mac can make a terminal")
        new.tap()
        XCTAssertTrue(terminalView(in: app).waitForExistence(timeout: timeout))
    }

    /// Swipe, Close, then the confirm: closing a Broski terminal ends its program for good.
    @MainActor
    private func close(_ row: XCUIElement, in app: XCUIApplication) {
        XCTAssertTrue(row.waitForExistence(timeout: timeout))
        row.swipeLeft()
        app.buttons["Close"].firstMatch.tap()
        let confirm = app.buttons["Close Terminal"].firstMatch
        XCTAssertTrue(confirm.waitForExistence(timeout: timeout))
        confirm.tap()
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
    private func terminalRow(in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: "terminal.row").firstMatch
    }

    @MainActor
    private func sizeButton(in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: "terminal.size").firstMatch
    }

    @MainActor
    private func waitForValue(_ element: XCUIElement, _ value: String) -> Bool {
        for _ in 0..<Int(timeout) {
            if element.value as? String == value { return true }
            sleep(1)
        }
        return false
    }

    @MainActor
    private func waitForEnabled(_ element: XCUIElement) -> Bool {
        for _ in 0..<Int(timeout) {
            if element.isEnabled { return true }
            sleep(1)
        }
        return false
    }

    private func waitForFile(_ url: URL, containing text: String) -> Bool {
        for _ in 0..<Int(timeout) {
            if let data = try? Data(contentsOf: url), String(decoding: data, as: UTF8.self) == text { return true }
            sleep(1)
        }
        return false
    }
}
