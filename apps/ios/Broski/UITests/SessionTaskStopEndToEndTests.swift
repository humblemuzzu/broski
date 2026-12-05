import XCTest

/// One background task stopped on its own, in the chat session after `SessionEndToEndTests`: the
/// fake's `background` run leaves a job and a subagent running and holds. The open card offers a
/// stop on each row; the job stops and leaves while the run and the subagent go on. Stop then ends
/// the run and spares the subagent, which is stopped from its row last.
final class SessionTaskStopEndToEndTests: XCTestCase {
    private let timeout: TimeInterval = 30

    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    func testStopsOneBackgroundTaskThenTheRunSparesTheOther() throws {
        let app = try openChat()
        try script("background")
        send("Tail the daemon log and review the pairing code", in: app)
        let pill = app.buttons["2 tasks in the background"]
        XCTAssertTrue(pill.waitForExistence(timeout: timeout))
        pill.tap()
        let stopJob = app.buttons["Stop tail the daemon log"]
        let stopReview = app.buttons["Stop Review the pairing code"]
        XCTAssertTrue(stopJob.waitForExistence(timeout: timeout), "each task has its own stop: \(app.debugDescription)")
        XCTAssertTrue(stopReview.exists)
        try screenshot("chat-background-stoppable")

        stopJob.tap()
        XCTAssertTrue(stopJob.waitForNonExistence(timeout: timeout), "the stopped task leaves the list")
        XCTAssertFalse(app.staticTexts["tail -F /tmp/broski-daemon.log"].exists)
        XCTAssertTrue(stopReview.exists, "the other task goes on")
        XCTAssertTrue(app.staticTexts["Working"].exists, "and so does the run")
        let ended = app.buttons.containing(NSPredicate(format: "label CONTAINS %@", "tail the daemon log")).firstMatch
        XCTAssertTrue(ended.waitForExistence(timeout: timeout), "its end is a row of the transcript")
        try screenshot("chat-background-task-stopped")

        app.buttons["Stop"].tap()
        XCTAssertTrue(app.staticTexts["Working"].waitForNonExistence(timeout: timeout), "Stop ends the run")
        XCTAssertTrue(stopReview.exists, "and spares the task still running in the background")
        try screenshot("chat-background-run-stopped")

        stopReview.tap()
        XCTAssertTrue(
            app.buttons["Hide what runs in the background"].waitForNonExistence(timeout: timeout), "an empty list leaves")
    }
}
