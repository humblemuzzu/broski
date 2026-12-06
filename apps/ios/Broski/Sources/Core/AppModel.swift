import BroskiCore
import Foundation
import Observation
import SwiftUI
import os

/// The app's one `Phone`, every paired machine, the inbox, and the platform services the core
/// needs: the scene's foreground, network path changes and LAN discovery.
@Observable
final class AppModel {
    enum Launch: Equatable {
        case starting
        case ready
        case unavailable(IdentityProblem)
    }

    private(set) var launch: Launch = .starting
    /// Paired machines, oldest pairing first.
    private(set) var machines: [MachineModel] = []
    /// Stored pairings whose record no longer reads; the Machines screen offers to forget them.
    private(set) var unreadablePairings: [String] = []
    let inbox = InboxModel()
    let sessionPreferences = SessionPreferences()
    let modelPreferences = ModelPreferences()
    let notifications = NotificationAccess()
    @ObservationIgnored let notificationPreferences = NotificationPreferences()
    let push: PushNotifications
    let discovery = LanDiscovery()
    /// Set to show a screen from outside the app's tabs (a tapped push, the Live Activity's link): a
    /// session, a Mac terminal or a machine's Remote Screen. The Inbox tab opens it and sets this back
    /// to `nil`.
    var routeToOpen: Route?
    /// Set by the tab bar's New Session button; the Inbox tab opens New Session and clears it.
    var startsNewSession = false
    /// Experimental Remote Mac Screen opt-in; off by default on both phone and Mac.
    private(set) var remoteScreenEnabled: Bool = UserDefaults.standard.bool(forKey: Preference.remoteScreen)
    /// Set by the usage widgets' link; the tab shell shows Usage and clears it.
    var opensUsage = false
    /// The session on screen, set by the chat while it shows one and cleared when it leaves: its
    /// pushes do not banner while the app is in front.
    var visibleSession: SessionTarget? {
        didSet {
            guard let visibleSession, visibleSession != oldValue else { return }
            Task { await push.clearDelivered(for: visibleSession) }
        }
    }
    /// The Mac terminal on screen, set by its screen while it shows: its pushes do not banner while
    /// the app is in front either.
    var visibleTerminal: TerminalTarget? {
        didSet {
            guard let visibleTerminal, visibleTerminal != oldValue else { return }
            Task { await push.clearDelivered(for: visibleTerminal) }
        }
    }
    /// The inbox shows its list rather than a screen pushed over it (a chat, New Session, a session's
    /// files): the tab bar, and the "n agents working" accessory with it, belong to the list alone.
    var inboxAtRoot = true
    /// What the person was writing in each chat, kept when they leave it.
    let drafts = DraftStore()
    let dictation = Dictation()
    let usage = UsageModel()
    let stats = StatsModel()
    let terminals = TerminalsModel()
    var isActive = false
    var keepScreenAwake: KeepScreenAwake = KeepScreenAwake.current() {
        didSet {
            UserDefaults.standard.set(keepScreenAwake.rawValue, forKey: Preference.keepScreenAwake)
        }
    }

    @ObservationIgnored private let storage: PhoneStorage
    @ObservationIgnored var phone: Phone?
    @ObservationIgnored private var pathWatcher: PathWatcher?
    @ObservationIgnored var liveRuns: LiveRuns?
    @ObservationIgnored var delivery = UIBackgroundTaskIdentifier.invalid

    init(storage: PhoneStorage = PhoneStorage()) {
        self.storage = storage
        push = PushNotifications(records: storage.records)
        discovery.found = { [weak self] machineId, route in
            self?.machine(id: machineId)?.machine.lanDiscovered(routes: [route])
        }
        push.tokenChanged = { [weak self] _ in
            self?.machines.forEach { $0.registerPush(self?.push.token) }
        }
        push.opened = { [weak self] in self?.routeToOpen = $0 }
        push.visible = { [weak self] in (self?.visibleSession, self?.visibleTerminal) }
    }

    var isPaired: Bool { !machines.isEmpty || !unreadablePairings.isEmpty }

    func machine(id: String) -> MachineModel? {
        machines.first { $0.id == id }
    }

    /// The session's agent as its machine's bridge describes it, or as the phone knows it while
    /// the machine has not.
    func brand(of session: SessionRef, on machineId: String) -> AgentBrand {
        machine(id: machineId)?.brand(for: session.backend) ?? AgentBrand(backend: session.backend)
    }

    /// Every machine's agents by machine id, then backend id.
    var brands: [String: [String: AgentBrand]] {
        Dictionary(machines.map { ($0.id, $0.brands) }) { first, _ in first }
    }

    /// Opens the phone from the stored identity and starts every stored machine. Safe to call
    /// again after a failure; a running phone is left alone.
    func start() {
        guard phone == nil else { return }
        push.start()
        RunStopper.stop = { [weak self] machineId, backend, sessionId in
            guard let target = SessionTarget(machineId: machineId, backend: backend, sessionId: sessionId) else { return }
            await self?.stopRun(machineId: machineId, session: target.session)
        }
        launch = .starting
        do throws(IdentityProblem) {
            let phone = try Self.makePhone(secret: try identitySecret())
            self.phone = phone
            restore(into: phone)
            launch = .ready
        } catch {
            Logger.core.error("the phone did not open: \(String(describing: error), privacy: .public)")
            launch = .unavailable(error)
        }
    }

    /// Forgets this phone's identity and every pairing, then starts over with a new identity.
    /// Offered only when the stored identity cannot be used, and only on the person's word.
    func startOver() {
        do throws(Keychain.Failure) {
            try storage.removeEverything()
        } catch {
            launch = .unavailable(.keychain(error.status))
            return
        }
        sessionPreferences.forgetAll()
        unreadablePairings = []
        start()
    }

    func pair(offer: String) async throws -> MachineModel {
        guard let phone else { throw ClientError.Closed }
        return adopt(try await phone.pair(offer: offer))
    }

    func setRemoteScreenEnabled(_ enabled: Bool) {
        guard remoteScreenEnabled != enabled else { return }
        remoteScreenEnabled = enabled
        UserDefaults.standard.set(enabled, forKey: Preference.remoteScreen)
        notificationPreferences.setRemoteScreen(enabled)
        for machine in machines {
            machine.syncRemoteScreen(enabled)
        }
    }

    func forget(_ model: MachineModel) {
        model.retire()
        terminals.forget(machineId: model.id)
        phone?.forget(id: model.id)
        removeRecord(id: model.id)
        ScreenCredentialStore().remove(for: model.id)
        sessionPreferences.forgetMachine(model.id)
        machines.removeAll { $0.id == model.id }
        updateDiscovery()
    }

    func forgetUnreadablePairing(id: String) {
        removeRecord(id: id)
        ScreenCredentialStore().remove(for: id)
        sessionPreferences.forgetMachine(id)
        unreadablePairings.removeAll { $0 == id }
    }

    func markSeen(machineId: String, session: SessionRef) {
        inbox.markSeen(machineId: machineId, session: session)
    }

    func markUnread(machineId: String, session: SessionRef) {
        inbox.markUnread(machineId: machineId, session: session)
    }

    /// The session was deleted on its Mac: nothing kept for it outlives it.
    func sessionDeleted(_ target: SessionTarget) {
        sessionPreferences.removeSession(target)
    }

    var reachableMachineIds: Set<String> {
        Set(machines.filter { $0.summary.isReady }.map(\.id))
    }

    var settlingMachineIds: Set<String> {
        Set(machines.filter { $0.summary.health == .settling }.map(\.id))
    }

    private var hasLiveWork: Bool {
        let reachable = reachableMachineIds
        return inbox.rows.contains {
            !$0.cached && reachable.contains($0.machineId) && ($0.state == .working || $0.state == .needsYou)
        }
    }

    private var shouldKeepScreenAwake: Bool {
        guard isActive else { return false }
        if dictation.isKeepingScreenAwake { return true }
        switch keepScreenAwake {
        case .dictationOnly: return false
        case .whileWorking: return hasLiveWork
        case .always: return true
        }
    }

    private func identitySecret() throws(IdentityProblem) -> Data {
        let stored: Data?
        do throws(Keychain.Failure) { stored = try storage.identitySecret() } catch { throw .keychain(error.status) }
        if let stored { return stored }
        let pairings: Int
        do throws(Keychain.Failure) { pairings = try storage.records.all().count } catch { throw .keychain(error.status) }
        guard pairings == 0 else { throw .missing }
        let fresh: Data
        do { fresh = try newIdentitySecret() } catch { throw .core(String(describing: error)) }
        do throws(Keychain.Failure) { try storage.saveIdentitySecret(fresh) } catch { throw .keychain(error.status) }
        return fresh
    }

    private static func makePhone(secret: Data) throws(IdentityProblem) -> Phone {
        let config = PhoneConfig(
            deviceName: UIDevice.current.name, platform: .ios, clientName: "Broski for iOS",
            clientVersion: Bundle.main.appVersion)
        do {
            return try Phone(identitySecret: secret, config: config)
        } catch ClientError.Link(failure: .identity, let detail) {
            throw .rejected(detail)
        } catch {
            throw .core(String(describing: error))
        }
    }

    /// The seen state and the last inbox go back before any machine starts, as the core requires;
    /// the inbox's loop starts once the machines have, so its first rows are the cached ones.
    private func restore(into phone: Phone) {
        let core = phone.inbox()
        restoreInbox(core)
        sessionPreferences.load(from: storage)
        let records: [(id: String, bytes: Data)]
        do throws(Keychain.Failure) {
            records = try storage.records.all()
        } catch {
            Logger.core.error("the machine records were not read: \(error.status)")
            records = []
        }
        for (id, bytes) in records {
            do {
                let machine = try phone.start(record: try MachineRecord.fromBytes(bytes: bytes))
                add(MachineModel(machine: machine, records: storage.records))
            } catch {
                Logger.core.error("the record of \(id, privacy: .public) did not start: \(String(describing: error), privacy: .public)")
                unreadablePairings.append(id)
            }
        }
        inbox.start(core, storage: storage)
        followLiveRuns()
        followNotificationPreferences()
        followAnsweredAlerts()
        followIdleTimer()
        followUsage()
        pathWatcher = PathWatcher { [weak self] in
            self?.phone?.networkChanged()
            self?.discovery.networkChanged()
        }
        updateDiscovery()
    }

    /// Single owner of `UIApplication.shared.isIdleTimerDisabled`: keeps the display awake during
    /// active dictation and per the person's Settings › Keep Screen Awake preference, and resets it
    /// to `false` whenever the scene is not active.
    private func followIdleTimer() {
        Task { [weak self] in
            guard let self else { return }
            var current = false
            for await awake in Observations({ self.shouldKeepScreenAwake }) {
                guard awake != current else { continue }
                current = awake
                UIApplication.shared.isIdleTimerDisabled = awake
            }
        }
    }

    private func restoreInbox(_ core: Inbox) {
        do throws(Keychain.Failure) {
            if let seen = try storage.seenState() { core.restoreSeen(state: seen) }
            if let cache = try storage.inboxCache() { restoreCache(cache, into: core) }
        } catch {
            Logger.core.error("the inbox's stored state was not read: \(error.status)")
        }
    }

    /// A cache the core refuses (another version's) is left for the core's next one to replace.
    private func restoreCache(_ cache: Data, into core: Inbox) {
        do {
            try core.restoreCache(cache: cache)
        } catch {
            Logger.core.error("the inbox cache was refused: \(String(describing: error), privacy: .public)")
        }
    }

    private func adopt(_ machine: Machine) -> MachineModel {
        let model = MachineModel(machine: machine, records: storage.records)
        self.machine(id: model.id)?.retire()
        model.persistRecord()
        machines.removeAll { $0.id == model.id }
        unreadablePairings.removeAll { $0 == model.id }
        add(model)
        model.registerPush(push.token)
        model.registerLiveActivity(liveRuns?.currentPushToken)
        updateDiscovery()
        return model
    }

    private func add(_ model: MachineModel) {
        machines.append(model)
        machines.sort { $0.pairedAt < $1.pairedAt }
        model.start()
        model.syncNotifications(notificationPreferences)
        model.syncRemoteScreen(remoteScreenEnabled)
    }

    private func removeRecord(id: String) {
        do throws(Keychain.Failure) {
            try storage.records.remove(id: id)
        } catch {
            Logger.core.error("the record of \(id, privacy: .public) was not removed: \(error.status)")
        }
    }

    func updateDiscovery() {
        if isActive && !machines.isEmpty {
            discovery.start()
        } else {
            discovery.stop()
        }
    }
}

/// Why the phone could not open. None of these makes a new identity by itself: pairings are tied
/// to the identity, so a new one would orphan every Mac this phone controls.
enum IdentityProblem: Error, Equatable {
    /// The keychain refused to read or write the identity (an `OSStatus`).
    case keychain(OSStatus)
    /// No identity is stored, yet pairings are.
    case missing
    /// The core refused the stored identity.
    case rejected(String)
    case core(String)
}

extension Bundle {
    var appVersion: String {
        object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
    }

    var buildNumber: String {
        object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "0"
    }
}
