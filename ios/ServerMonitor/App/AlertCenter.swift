import BackgroundTasks
import Observation
import UIKit
import UserNotifications

/// Shows a notification as a banner even while the app is open: the person may be looking at a different server.
final class BannerPresenter: NSObject, UNUserNotificationCenterDelegate {
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .list, .sound]
    }
}

/// Watches what each server reports and tells the person when something gets worse, with a local notification: no push
/// service is involved, so the app has to do the looking itself. It looks while it is open, and when iOS wakes it in the
/// background (`BGAppRefreshTask`), which iOS does when it likes, usually every 15 minutes to a few hours.
@MainActor @Observable
final class AlertCenter {
    /// Must match `BGTaskSchedulerPermittedIdentifiers` in Info.plist.
    nonisolated static let refreshTask = "local.ServerMonitor.ios.refresh"
    private static let settingsKey = "alertSettings"

    var settings: AlertSettings { didSet { if settings != oldValue { settingsChanged() } } }
    private(set) var permission: UNAuthorizationStatus = .notDetermined
    private(set) var backgroundRefresh: UIBackgroundRefreshStatus = .available

    @ObservationIgnored private var memory: [String: AlertMemory] = [:]
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let file: URL
    @ObservationIgnored private let presenter = BannerPresenter()
    /// True while iOS has woken the app to look: one failed look is then enough to say a server can't be reached.
    @ObservationIgnored private var lookingInBackground = false

    init(defaults: UserDefaults = .standard, file: URL = AlertCenter.defaultFile) {
        self.defaults = defaults
        self.file = file
        settings = defaults.data(forKey: Self.settingsKey).flatMap { try? JSONDecoder().decode(AlertSettings.self, from: $0) } ?? AlertSettings()
        if let data = try? Data(contentsOf: file), let saved = try? JSONDecoder().decode([String: AlertMemory].self, from: data) {
            memory = saved
        }
        UNUserNotificationCenter.current().delegate = presenter
        backgroundRefresh = UIApplication.shared.backgroundRefreshStatus
    }

    nonisolated static var defaultFile: URL {
        let folder = URL.applicationSupportDirectory
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        return folder.appendingPathComponent("alert-memory.json")
    }

    // MARK: Permission

    func refreshPermission() async {
        permission = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
        backgroundRefresh = UIApplication.shared.backgroundRefreshStatus
    }

    /// Shows iOS's one-time question. After an answer, iOS won't ask again: the person has to use Settings.
    func requestPermission() async {
        _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
        await refreshPermission()
    }

    /// Asks the first time there is something to be told about, rather than when the app is first opened.
    func prepare(hasServers: Bool) async {
        await refreshPermission()
        if hasServers && settings.anyOn && permission == .notDetermined { await requestPermission() }
        scheduleRefresh()
    }

    var canNotify: Bool { permission == .authorized || permission == .provisional || permission == .ephemeral }

    private func settingsChanged() {
        if let data = try? JSONEncoder().encode(settings) { defaults.set(data, forKey: Self.settingsKey) }
        scheduleRefresh()
        if settings.anyOn && permission == .notDetermined { Task { await requestPermission() } }
    }

    // MARK: Looking in the background

    /// Asks iOS to wake the app in 15 minutes or more (it decides when), or cancels that when every alert is off.
    func scheduleRefresh() {
        let scheduler = BGTaskScheduler.shared
        scheduler.cancel(taskRequestWithIdentifier: Self.refreshTask)
        guard settings.anyOn else { return }
        let request = BGAppRefreshTaskRequest(identifier: Self.refreshTask)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        try? scheduler.submit(request) // fails in the simulator, and when the person has turned Background App Refresh off
    }

    /// What iOS runs when it wakes the app: ask again for the next wake-up, then look at every server. The task is cancelled
    /// when iOS runs out of patience, which stops the requests (and a cancelled look says nothing).
    func lookInBackground(at store: ServerStore) async {
        scheduleRefresh()
        guard settings.anyOn else { return }
        lookingInBackground = true
        defer { lookingInBackground = false }
        await store.refreshAll()
    }

    // MARK: Comparing, and telling

    /// A server has just been looked at: compare with the last time, remember this time, and notify of what got worse.
    func observe(_ server: ServerProfile, _ snapshot: AlertSnapshot) {
        let key = server.id.uuidString
        let result = AlertEvaluator.evaluate(snapshot, memory: memory[key], settings: settings, failuresNeeded: lookingInBackground ? 1 : 3)
        if memory[key] != result.memory {
            memory[key] = result.memory
            saveMemory()
        }
        for event in result.events { post(event, from: server) }
    }

    /// A server that is gone (or is now a different one) has no history.
    func forget(_ id: UUID) {
        guard memory.removeValue(forKey: id.uuidString) != nil else { return }
        saveMemory()
    }

    private func post(_ event: AlertEvent, from server: ServerProfile) {
        // iOS drops it if the person hasn't allowed notifications, so there is no need to check (the answer here may be stale
        // when the app was woken in the background).
        let content = UNMutableNotificationContent()
        content.title = server.displayName
        content.body = event.message
        content.sound = .default
        content.threadIdentifier = server.id.uuidString // one stack per server
        let request = UNNotificationRequest(identifier: "\(server.id.uuidString)/\(event.key)", content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request)
    }

    private func saveMemory() {
        // Readable once the phone has been unlocked since it started, because the background looks happen with it locked.
        if let data = try? JSONEncoder().encode(memory) { try? data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]) }
    }
}
