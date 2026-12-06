import BroskiCore
import Foundation
import UIKit
import UserNotifications
import os

/// The app's side of push: the categories (Allow and Deny on an approval), the APNs token every
/// machine registers, a tap that opens what the push is about, a lock-screen decision sealed by the
/// core and posted to the relay, and which pushes show while the app is in front.
final class PushNotifications: NSObject, UNUserNotificationCenterDelegate {
    enum Action {
        static let allow = "allow"
        static let deny = "deny"
    }

    /// The APNs device token, hex, once iOS hands it over.
    private(set) var token: String?
    /// Every token iOS hands over, the first and each change; every machine registers it.
    var tokenChanged: (String) -> Void = { _ in }
    /// Where a tapped push leads.
    var opened: (Route) -> Void = { _ in }
    /// The session and the Mac terminal on screen, whose pushes do not banner.
    var visible: () -> (session: SessionTarget?, terminal: TerminalTarget?) = { (nil, nil) }

    private let records: MachineRecordStore
    private let letters: LetterPost

    init(records: MachineRecordStore, letters: LetterPost = LetterPost()) {
        self.records = records
        self.letters = letters
    }

    /// Takes the notification center's delegate and sets the categories; called at launch, before
    /// the app finishes launching, so a tap that launched it still arrives.
    func start() {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        let allow = UNNotificationAction(identifier: Action.allow, title: "Allow", options: [.authenticationRequired])
        let deny = UNNotificationAction(identifier: Action.deny, title: "Deny", options: [.destructive])
        center.setNotificationCategories([
            UNNotificationCategory(identifier: PushContent.Category.approval, actions: [allow, deny], intentIdentifiers: []),
            UNNotificationCategory(identifier: PushContent.Category.attention, actions: [], intentIdentifiers: []),
            UNNotificationCategory(identifier: PushContent.Category.done, actions: [], intentIdentifiers: []),
            UNNotificationCategory(identifier: PushContent.Category.failed, actions: [], intentIdentifiers: []),
            UNNotificationCategory(identifier: PushContent.Category.offline, actions: [], intentIdentifiers: []),
        ])
    }

    func received(deviceToken: Data) {
        let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
        guard hex != token else { return }
        token = hex
        tokenChanged(hex)
    }

    /// Takes the notifications of `session` off the lock screen and out of Notification Center: the
    /// person is looking at it, so they have been told.
    func clearDelivered(for session: SessionTarget) async {
        await removeDelivered { push, _ in push.session == session }
    }

    /// The same for a Mac terminal on screen: the alerts its agent raised, linked to a conversation or not.
    func clearDelivered(for terminal: TerminalTarget) async {
        await removeDelivered { push, _ in push.terminal == terminal }
    }

    /// Takes down the approvals and questions of sessions that no longer wait on the person (answered
    /// in the app or on the Mac), so Allow and Deny are never left on the lock screen for a request
    /// that is gone. `waiting` are the sessions that still do, `known` every session whose state this
    /// phone has just read; a notification for any other is left alone.
    func clearAnswered(waiting: Set<SessionTarget>, known: Set<SessionTarget>) async {
        await removeDelivered { push, category in
            guard category == PushContent.Category.approval || category == PushContent.Category.attention,
                let session = push.session
            else { return false }
            return known.contains(session) && !waiting.contains(session)
        }
    }

    private func removeDelivered(where matches: (PushTarget, String) -> Bool) async {
        let center = UNUserNotificationCenter.current()
        let ids = await center.deliveredNotifications().filter {
            let content = $0.request.content
            return matches(PushTarget(content.userInfo), content.categoryIdentifier)
        }.map(\.request.identifier)
        if !ids.isEmpty { center.removeDeliveredNotifications(withIdentifiers: ids) }
    }

    // On the main actor, so the completion handler UIKit wraps around these runs on the main
    // thread: a nonisolated one finished on a background thread, which UIKit aborts on.
    func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        let push = PushTarget(notification.request.content.userInfo)
        return presentation(push, passive: notification.request.content.interruptionLevel == .passive)
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        await respond(response.actionIdentifier, to: PushTarget(response.notification.request.content.userInfo))
    }

    private func presentation(_ push: PushTarget, passive: Bool) -> UNNotificationPresentationOptions {
        let visible = visible()
        if let session = push.session, session == visible.session { return [] }
        if let terminal = push.terminal, terminal == visible.terminal { return [] }
        return passive ? [.list] : [.banner, .list, .sound]
    }

    private func respond(_ action: String, to push: PushTarget) async {
        switch action {
        case Action.allow: await decide(.allow, on: push)
        case Action.deny: await decide(.deny, on: push)
        case UNNotificationDefaultActionIdentifier:
            push.route.map(opened)
        default: break
        }
    }

    /// Seals the decision for the push's machine and posts it as the core says, under a background
    /// task so a decision from the lock screen finishes after the app is suspended again.
    private func decide(_ decision: PushDecision, on push: PushTarget) async {
        let application = UIApplication.shared
        let task = application.beginBackgroundTask(withName: "Broski decision")
        defer { application.endBackgroundTask(task) }
        guard let machineId = push.machineId, let backend = push.backend, let session = push.sessionId,
            let bytes = try? records.record(id: machineId), let record = try? MachineRecord.fromBytes(bytes: bytes)
        else {
            Logger.core.error("a decision named no machine this phone keeps")
            return
        }
        do {
            let letter = try decisionLetter(
                record: record, decision: decision, backend: backend, session: session, request: push.request)
            try await letters.send(letter)
            Logger.core.info("a decision reached the relay")
        } catch {
            Logger.core.error("a decision was not sent: \(String(describing: error), privacy: .public)")
            await DecisionFailure.post(machineName: MachineName.display(record.name()), push: push)
        }
    }
}

/// What a tap or a decision needs from a push, as the notification service extension left it in
/// `userInfo` (the relay's `m` names the machine when nothing opened).
nonisolated struct PushTarget: Sendable {
    let machineId: String?
    let kind: String?
    let backend: String?
    let sessionId: String?
    let request: String?
    /// The Mac terminal a terminal's alert is about; a session's alert names none.
    let terminalId: String?

    /// The `backend` of a terminal's alert when no conversation is linked to it; its `session` is
    /// then the terminal's id.
    static let terminalBackend = "terminal"

    init(_ userInfo: [AnyHashable: Any]) {
        machineId = userInfo["machine"] as? String ?? userInfo["m"] as? String
        kind = userInfo["kind"] as? String
        backend = userInfo["backend"] as? String
        sessionId = userInfo["session"] as? String
        request = userInfo["request"] as? String
        terminalId = userInfo["terminal"] as? String
    }

    var userInfo: [String: String] {
        ["machine": machineId, "backend": backend, "session": sessionId, "request": request, "terminal": terminalId]
            .compactMapValues(\.self)
    }

    @MainActor var session: SessionTarget? {
        guard let machineId, let backend, let sessionId else { return nil }
        return SessionTarget(machineId: machineId, backend: backend, sessionId: sessionId)
    }

    @MainActor var terminal: TerminalTarget? {
        guard let machineId, let terminalId else { return nil }
        return TerminalTarget(machineId: machineId, terminal: terminalId)
    }

    /// Where a tap leads: a macOS dialog to its Mac's screen, a terminal with no conversation to the
    /// terminal, anything else to the session it names, a linked terminal's alert to its conversation.
    @MainActor var route: Route? {
        if kind == "mac_dialog" { return machineId.map { .screen(machineId: $0) } }
        if backend == Self.terminalBackend {
            guard let machineId, let id = terminalId ?? sessionId else { return nil }
            return .terminal(TerminalTarget(machineId: machineId, terminal: id))
        }
        return session.map(Route.session)
    }
}

/// A decision that did not reach the relay is said at once, so the person answers in the app.
private enum DecisionFailure {
    static func post(machineName: String, push: PushTarget) async {
        let content = UNMutableNotificationContent()
        content.title = "Your answer didn't reach \(machineName)"
        content.body = "Open Broski to answer there."
        content.userInfo = push.userInfo
        content.threadIdentifier = [push.machineId, push.sessionId].compactMap(\.self).joined(separator: "/")
        let request = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
        try? await UNUserNotificationCenter.current().add(request)
    }
}

/// The relay's letter endpoint, reached exactly as `decisionLetter` says: its URL, its headers,
/// its body, untouched.
struct LetterPost {
    struct Refused: Error {
        let status: Int
    }

    var session = URLSession.shared

    func send(_ letter: LetterRequest) async throws {
        guard let url = URL(string: letter.url) else { throw URLError(.badURL) }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 20
        for header in letter.headers {
            request.setValue(header.value, forHTTPHeaderField: header.name)
        }
        let (_, response) = try await session.upload(for: request, from: letter.body)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else { throw Refused(status: status) }
    }
}
