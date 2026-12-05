import XCTest

/// An agent that cannot start until its user signs in again or accepts new terms: the machine
/// answers the next attach, prompt or new session with that refusal (`{"refuse":…,"refusal":"signin"}`).
/// Wherever it lands, the card leads with the agent's own words and their link, which opens its page
/// in the in-app browser; once the refusal is gone the same session runs.
final class SignInRefusalEndToEndTests: XCTestCase {
    private let timeout: TimeInterval = 30
    private let title = "Sign in again"
    private let words = "Your sign-in has ended."
    private let link = "https://example.com/terms"

    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    func testTheRefusalSaysWhatToDoAndLinksWhereWhereverItLands() throws {
        let app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.buttons["inbox.search"].waitForExistence(timeout: timeout))
        try refuse("open")
        try command(#"{"seed":"\#(title)"}"#)
        let row = app.staticTexts[title].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: timeout))
        row.tap()
        XCTAssertTrue(element("Your Mac couldn't open this session live.", in: app).waitForExistence(timeout: timeout))
        XCTAssertTrue(said(in: app).exists, "the refused chat says the agent's words: \(app.debugDescription)")
        XCTAssertTrue(app.links[link].exists, "its link is a link")
        try screenshot("chat-refused-signin")
        app.buttons["Try Again"].tap()
        XCTAssertTrue(said(in: app).waitForNonExistence(timeout: timeout), "once the refusal is gone the chat opens live")

        try refuse("prompt")
        send("Pick up where we left off", in: app)
        XCTAssertTrue(said(in: app).waitForExistence(timeout: timeout), "a refused prompt is a card in the agent's words")
        XCTAssertTrue(app.links[link].exists, "its link is a link")
        try screenshot("chat-signin-notice")
        app.buttons["Dismiss"].tap()
        XCTAssertTrue(said(in: app).waitForNonExistence(timeout: timeout))
        app.buttons["Send"].tap()
        XCTAssertTrue(app.staticTexts["Done."].waitForExistence(timeout: timeout), "the prompt kept in the composer runs")
        app.buttons["BackButton"].tap()

        try startRefused(in: app, appearance: "light")
        app.terminate()
        app.launch()
        XCTAssertTrue(app.buttons["inbox.search"].waitForExistence(timeout: timeout))
        setAppearance("Dark", in: app)
        tab("Inbox", in: app)
        try startRefused(in: app, appearance: "dark")
        try openLink(in: app)
        app.terminate()
        app.launch()
        setAppearance("System", in: app)
    }

    /// New Session's Send, refused: the banner above the composer says the agent's words.
    @MainActor
    private func startRefused(in app: XCUIApplication, appearance: String) throws {
        app.buttons["New Session"].tap()
        XCTAssertTrue(app.staticTexts["What should we build?"].waitForExistence(timeout: timeout))
        try refuse("open")
        let field = composer(in: app)
        XCTAssertTrue(field.waitForExistence(timeout: timeout))
        field.tap()
        field.typeText("Start the changelog")
        app.buttons["Send"].tap()
        XCTAssertTrue(said(in: app).waitForExistence(timeout: timeout), "a refused start is a banner in the agent's words")
        XCTAssertTrue(app.links[link].exists, "its link is a link")
        try screenshot("new-session-signin-\(appearance)")
    }

    @MainActor
    private func said(in app: XCUIApplication) -> XCUIElement {
        element(words, in: app)
    }

    /// A card that reads as one element still has `text` in its label.
    @MainActor
    private func element(_ text: String, in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
    }

    /// The link in the agent's words opens its page in the in-app browser.
    @MainActor
    private func openLink(in app: XCUIApplication) throws {
        app.links[link].firstMatch.tap()
        let address = app.buttons.matching(NSPredicate(format: "identifier == 'URL' AND value CONTAINS 'example.com'"))
        XCTAssertTrue(address.firstMatch.waitForExistence(timeout: timeout), "the in-app browser opens on the link's page")
        XCTAssertTrue(app.buttons["ReloadButton"].waitForExistence(timeout: timeout), "and loads it")
        try screenshot("signin-link-opened")
    }

    /// The machine's next `method` (`open` or `prompt`) is refused as a sign-in refusal.
    private func refuse(_ method: String) throws {
        try command(#"{"refuse":"\#(method)","refusal":"signin"}"#)
    }
}
