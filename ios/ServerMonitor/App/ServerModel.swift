import Foundation
import Observation
import UIKit

/// The saved login for one server, which the connection reads whenever it has to sign in again.
final class CredentialBox: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: Credentials?

    init(_ credentials: Credentials?) { stored = credentials }

    var credentials: Credentials? {
        get { lock.withLock { stored } }
        set { lock.withLock { stored = newValue } }
    }
}

enum DashboardTab: String, CaseIterable, Identifiable {
    case dashboard, services, processes, disks
    var id: String { rawValue }
    var title: String { rawValue.capitalized }
}

enum ProcessSort: String, CaseIterable, Identifiable {
    case cpu, memory, name, pid
    var id: String { rawValue }
    var title: String { rawValue == "pid" ? "PID" : rawValue.capitalized }
}

/// Everything the app knows about one server, and the things it can ask that server to do. The screens read this and
/// call it; none of them talk to the network themselves.
@MainActor @Observable
final class ServerModel {
    enum Connection: Equatable {
        case idle
        case connecting
        case online
        /// The server wants a password: there is none saved, or it was refused.
        case signInRequired(String?)
        /// The server's certificate needs the person's say-so.
        case certificate(CertificateIssue)
        case unreachable(String)
    }

    private(set) var profile: ServerProfile
    private(set) var connection: Connection = .idle
    private(set) var features: Features = .readOnly

    private(set) var dashboard: Dashboard?
    private(set) var history = DashboardHistory()
    /// The server is older than the Dashboard tab: it answered 404.
    private(set) var dashboardUnavailable = false
    private(set) var apps: [AppStatus] = []
    private(set) var storedApps: [String: StoredApp] = [:]
    private(set) var processes: [ProcessRow] = []
    private(set) var disks: [DiskDriveStatus] = []
    private(set) var disksRefresh: DisksRefresh?   // when the server last read every drive, and how often it does
    private(set) var polling: Polling = .standard
    private(set) var pollSeconds = Polling.standard.servicesInAppSeconds
    private(set) var lastUpdated: Date?
    /// Where the server stands on new versions of itself; nil from a server that doesn't look for them.
    private(set) var update: UpdateStatus?
    /// The version being installed on the server, from the moment the person asks until it is running (or the install fails).
    private(set) var installingVersion: String?
    /// How the last install ended, for the Updates screen to say; cleared when the person starts another or looks again.
    private(set) var installOutcome: InstallProgress?
    /// What went wrong asking about updates (as opposed to the server saying a check or install failed: that is in `update`).
    var updateProblem: String?
    private(set) var hasLoadedDashboard = false
    private(set) var hasLoadedServices = false
    private(set) var hasLoadedDisks = false
    private(set) var hasLoadedProcesses = false

    /// What went wrong with the last thing the person asked for, shown at the top of the screen until they dismiss it
    /// or the next request works.
    var banner: String?
    /// Services and drives with a request under way, so their buttons can wait.
    private(set) var busy: Set<String> = []

    var showAllProcesses = false

    @ObservationIgnored private let box: CredentialBox
    @ObservationIgnored let client: ServerClient
    /// Told how each look at the server went, so it can notify of anything that got worse.
    @ObservationIgnored weak var alerts: AlertCenter?
    /// The icons of the Mac apps the services are, as they have been fetched; a service without one has no entry.
    private(set) var appIcons: [String: UIImage] = [:]
    @ObservationIgnored private var iconsAsked: Set<String> = []
    @ObservationIgnored private var lastDiskRead = Date.distantPast
    @ObservationIgnored private var installTask: Task<Void, Never>?

    var id: UUID { profile.id }

    init(profile: ServerProfile, passwordLookup: (UUID) -> String? = Keychain.password(for:)) {
        self.profile = profile
        let box = CredentialBox(passwordLookup(profile.id).map { Credentials(username: profile.username, password: $0) })
        self.box = box
        client = ServerClient(baseURL: profile.url, pinnedFingerprint: profile.pinnedFingerprint, credentials: { box.credentials })
    }

    func close() {
        installTask?.cancel()
        Task { await client.close() }
    }

    func apply(_ profile: ServerProfile) {
        let credentialsChanged = profile.username != self.profile.username
        self.profile = profile
        client.trust(fingerprint: profile.pinnedFingerprint)
        if credentialsChanged { self.credentialsChanged() }
    }

    /// The saved password or username changed: use the new ones from the next request on.
    func credentialsChanged() {
        if let password = Keychain.password(for: profile.id) {
            box.credentials = Credentials(username: profile.username, password: password)
        }
        if case .signInRequired = connection { connection = .idle }
        Task { await client.forgetSession() }
    }

    // MARK: What the server looks like

    var health: Health {
        guard hasLoadedServices || hasLoadedDisks else { return .unknown }
        return Summary.health(services: apps, disks: disks)
    }

    var headline: String {
        switch connection {
        case .signInRequired: return "Sign in needed"
        case .certificate(let issue): return issue.replaced == nil ? "Certificate needs your approval" : "Certificate changed"
        case .unreachable: return "Can't reach the server"
        case .idle, .connecting, .online:
            return hasLoadedServices ? Summary.headline(services: apps, disks: disks) : "Connecting…"
        }
    }

    var needsAttention: Bool {
        switch connection {
        case .signInRequired, .certificate, .unreachable: return true
        default: return false
        }
    }

    var canEdit: Bool { features.canEdit }
    var canCheckForUpdates: Bool { features.updates }
    /// Something the list and the menu can say about updates: a new version, or an install under way.
    var updateHeadline: String? {
        if let installingVersion { return "Installing \(installingVersion)…" }
        return update?.headline
    }
    var canQuitServices: Bool { features.killScope != .off }
    var canQuitAnyProcess: Bool { features.killScope == .any }

    // MARK: Loading

    /// Runs one request against the server and keeps `connection` honest about how it went.
    @discardableResult
    private func load(_ work: () async throws -> Void) async -> Bool {
        if connection == .idle { connection = .connecting }
        do {
            try await work()
            features = await client.features
            connection = .online
            lastUpdated = Date()
            report(reached: true)
            return true
        } catch is CancellationError {
            return false
        } catch {
            handle(error)
            report(reached: false)
            return false
        }
    }

    private func handle(_ error: Error) {
        guard let error = error as? ServerError else {
            banner = error.localizedDescription
            return
        }
        switch error {
        case .certificate(let issue): connection = .certificate(issue)
        case .signInRequired: connection = .signInRequired(nil)
        case .wrongLogin(let message): connection = .signInRequired(message)
        case .unreachable(let message): connection = .unreachable(message)
        case .locked, .badResponse: connection = .unreachable(error.localizedDescription)
        case .http(_, let message): connection = .unreachable(message)
        }
    }

    /// Hands what the last look showed to the alerts. A look that failed has nothing new to say about the services or
    /// drives, only about the connection.
    private func report(reached: Bool) {
        let reach: Reach
        switch connection {
        case .online: reach = .working
        case .unreachable(let message): reach = .unreachable(message)
        case .signInRequired: reach = .signInRequired
        case .certificate: reach = .certificate
        case .idle, .connecting: return
        }
        // (A failure that isn't the connection's, such as a bad reply, leaves it online: not something to report.)
        if !reached && reach == .working { return }
        alerts?.observe(profile, AlertSnapshot(reach: reach,
                                               services: reached && hasLoadedServices ? apps : nil,
                                               disks: reached && hasLoadedDisks ? disks : nil))
    }

    func refreshDashboard() async {
        await load {
            do {
                let data = try await client.dashboard()
                dashboard = data
                history.add(data.system)
                if let seconds = data.pollSeconds { pollSeconds = min(3600, max(1, seconds)) }
                update = data.update
                hasLoadedDashboard = true
            } catch ServerError.http(let status, _) where status == 404 {
                dashboardUnavailable = true // the server answered, so the connection is fine: it just has no such tab
            }
        }
    }

    func refreshServices() async {
        await load {
            async let statuses = client.apps()
            async let definitions = client.config()
            let (status, config) = try await (statuses, definitions)
            apps = status.apps
            storedApps = Dictionary(config.apps.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            polling = config.polling
            if let seconds = status.pollSeconds { pollSeconds = min(3600, max(1, seconds)) }
            update = status.update
            hasLoadedServices = true
        }
    }

    func refreshProcesses() async {
        await load {
            processes = try await client.processes(all: showAllProcesses)
            hasLoadedProcesses = true
        }
    }

    func refreshDisks() async {
        await load {
            let list = try await client.diskList()
            disks = list.disks
            disksRefresh = list.refresh
            lastDiskRead = Date()
            hasLoadedDisks = true
        }
    }

    /// What the server list shows: services, and the drives (which the server only re-reads hourly, so a minute is plenty).
    func refreshSummary() async {
        await refreshServices()
        guard connection == .online else { return } // no point asking again of a server that didn't answer
        if Date().timeIntervalSince(lastDiskRead) > 60 { await refreshDisks() }
    }

    func refresh(_ tab: DashboardTab) async {
        switch tab {
        case .dashboard: await refreshDashboard()
        case .services: await refreshServices()
        case .processes: await refreshProcesses()
        case .disks: await refreshDisks()
        }
    }

    /// Asks again every `pollSeconds` until the calling task is cancelled (its screen went away).
    func poll(_ tab: DashboardTab) async {
        while !Task.isCancelled {
            await refresh(tab)
            try? await Task.sleep(for: .seconds(pollSeconds))
        }
    }

    func pollSummary() async {
        while !Task.isCancelled {
            await refreshSummary()
            try? await Task.sleep(for: .seconds(pollSeconds))
        }
    }

    /// Fetches a service's app icon unless that has been done already (or is under way). Whatever the server says now, it
    /// won't be asked again until the next sign-in: an app's icon only changes when the app does.
    func loadAppIcon(_ id: String) async {
        guard appIcons[id] == nil, !iconsAsked.contains(id) else { return }
        iconsAsked.insert(id)
        do {
            if let data = try await client.appIcon(id), let image = UIImage(data: data) { appIcons[id] = image }
        } catch ServerError.http(let status, _) where status == 404 {
        } catch {
            iconsAsked.remove(id) // no answer is not a "no": try again the next time it is shown
        }
    }

    // MARK: Signing in, and the certificate

    /// Signs in with a password typed now, and saves it if the server accepts it.
    func signIn(password: String) async {
        connection = .connecting
        let credentials = Credentials(username: profile.username, password: password)
        do {
            try await client.signIn(credentials)
            Keychain.setPassword(password, for: profile.id)
            box.credentials = credentials
            await refreshServices()
        } catch {
            handle(error)
        }
    }

    func signOut() async {
        await client.signOut()
        Keychain.deletePassword(for: profile.id)
        box.credentials = nil
        connection = .signInRequired(nil)
        dashboard = nil; history = DashboardHistory(); apps = []; processes = []; disks = []; disksRefresh = nil; update = nil
        appIcons = [:]; iconsAsked = []
        installTask?.cancel(); installingVersion = nil; installOutcome = nil; updateProblem = nil
        hasLoadedDashboard = false; hasLoadedServices = false; hasLoadedProcesses = false; hasLoadedDisks = false
        banner = nil
    }

    /// The person has looked at the certificate and says it is the server's: remember it, and try again.
    /// Returns the profile to save, with the certificate pinned.
    func trust(_ issue: CertificateIssue) -> ServerProfile {
        profile.pinnedFingerprint = issue.fingerprint
        client.trust(fingerprint: issue.fingerprint)
        connection = .idle
        return profile
    }

    func retry() async {
        connection = .idle
        await refreshServices()
    }

    // MARK: Actions

    private func act(_ key: String, failure: String, _ work: () async throws -> Void) async {
        busy.insert(key)
        defer { busy.remove(key) }
        do {
            try await work()
            banner = nil
        } catch is CancellationError {
        } catch {
            // Not an answer from the server: the connection itself is the problem, and the screen should say so.
            if let error = error as? ServerError, error.statusCode == nil { handle(error) }
            banner = "\(failure): \(error.localizedDescription)"
        }
    }

    func start(_ app: AppStatus) async {
        await act(app.id, failure: "Could not start \(app.name)") { try await client.start(app.id) }
        await refreshServices()
    }

    func quit(_ app: AppStatus, force: Bool) async {
        await act(app.id, failure: "Could not quit \(app.name)") { try await client.quit(app.id, force: force) }
        await refreshServices()
    }

    func quit(_ process: ProcessRow, force: Bool) async {
        await act("pid-\(process.pid)", failure: "Could not quit \(process.name)") {
            try await client.quitProcess(pid: process.pid, started: process.started, force: force)
        }
        await refreshProcesses()
    }

    /// Saves a service (new or edited). Throws what the server says is wrong, for the editor to show.
    func save(_ app: StoredApp) async throws {
        try await client.save(app)
        await refreshServices()
    }

    func delete(appID: String) async throws {
        try await client.delete(appID: appID)
        await refreshServices()
    }

    func savePolling(_ polling: Polling) async throws {
        self.polling = try await client.set(polling: polling)
        pollSeconds = self.polling.servicesInAppSeconds
    }

    func saveDisk(_ drive: DiskDriveStatus, limits: DiskLimits?, tracked: Bool, stormyIfDisconnected: Bool, nickname: String, symbol: String) async throws {
        try await client.setDisk(key: drive.key, limits: limits, tracked: tracked, stormyIfDisconnected: stormyIfDisconnected, nickname: nickname, symbol: symbol)
        await refreshDisks()
    }

    func refreshDisk(_ drive: DiskDriveStatus) async {
        busy.insert(drive.id)
        defer { busy.remove(drive.id) }
        do {
            let fresh = try await client.refreshDisk(drive.id)
            disks = disks.map { $0.id == drive.id ? fresh : $0 }
            banner = nil
        } catch let error as ServerError where error.statusCode == 404 {
            disks.removeAll { $0.id == drive.id } // unplugged since it was last read
        } catch is CancellationError {
        } catch {
            banner = "Could not refresh \(drive.name): \(error.localizedDescription)"
        }
    }

    func setMounted(_ volume: DiskVolume, of drive: DiskDriveStatus, mount: Bool) async {
        busy.insert(volume.id)
        defer { busy.remove(volume.id) }
        do {
            let fresh = try await client.setMounted(volume.id, mount: mount)
            if let fresh { disks = disks.map { $0.id == drive.id ? fresh : $0 } } else { disks.removeAll { $0.id == drive.id } }
            banner = nil
        } catch is CancellationError {
        } catch {
            banner = "Could not \(mount ? "mount" : "unmount") \(volume.name): \(error.localizedDescription)"
        }
    }

    func refreshAllDisks() async {
        busy.insert("all-disks")
        defer { busy.remove("all-disks") }
        do {
            let list = try await client.refreshDiskList()
            disks = list.disks
            disksRefresh = list.refresh
            hasLoadedDisks = true
            lastDiskRead = Date()
            banner = nil
        } catch is CancellationError {
        } catch {
            banner = "Could not refresh the disks: \(error.localizedDescription)"
        }
    }

    /// Changes the login on the server, and keeps using it here.
    func changeLogin(_ draft: LoginChangeDraft) async throws -> ServerProfile {
        try draft.validate()
        try await client.changeLogin(draft)
        let username = draft.username.trimmingCharacters(in: .whitespaces)
        Keychain.setPassword(draft.password, for: profile.id)
        profile.username = username
        box.credentials = Credentials(username: username, password: draft.password)
        return profile
    }

    func dismissBanner() { banner = nil }

    // MARK: Updates

    /// Asks the server to look for a newer version now. Its answer (and a failure to get one) is shown on the Updates screen.
    func checkForUpdates() async {
        updateProblem = nil
        installOutcome = nil
        busy.insert("update-check")
        defer { busy.remove("update-check") }
        do {
            update = try await client.checkForUpdates()
        } catch is CancellationError {
        } catch {
            updateProblem = error.localizedDescription
        }
    }

    /// Asks the server to install the version it offered, then keeps asking how it is going, because the server goes away
    /// partway (it replaces itself) and comes back as the new version. The usual refresh signs back in on its own.
    func installUpdate() async {
        guard installingVersion == nil, let version = update?.available?.version else { return }
        updateProblem = nil
        installOutcome = nil
        busy.insert("update-install")
        defer { busy.remove("update-install") }
        do {
            update = try await client.installUpdate(version: version)
        } catch is CancellationError {
            return
        } catch {
            updateProblem = error.localizedDescription
            await refreshServices() // the server may have a newer answer (someone checked, or installed, elsewhere)
            return
        }
        installingVersion = version
        installTask?.cancel()
        installTask = Task { [weak self] in await self?.followInstall(of: version) }
    }

    private func followInstall(of version: String) async {
        let giveUp = Date().addingTimeInterval(InstallProgress.timeout)
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(2))
            if Task.isCancelled { return }
            var status: UpdateStatus?
            do {
                let answer = try await client.apps()
                status = answer.update
                update = answer.update ?? update
                if answer.update == nil { break }
            } catch is CancellationError {
                return
            } catch {
                status = nil // restarting, or the network dropped: either way, wait
            }
            switch InstallProgress.evaluate(installing: version, status: status) {
            case .waiting:
                if Date() > giveUp { installOutcome = .failed(InstallProgress.timeoutMessage); installingVersion = nil; return }
                continue
            case let outcome:
                installOutcome = outcome
                installingVersion = nil
                if case .finished = outcome { await refreshServices() }
                return
            }
        }
        installingVersion = nil
    }

    // MARK: Derived lists

    func sortedProcesses(filter: String, sort: ProcessSort) -> [ProcessRow] {
        let q = filter.trimmingCharacters(in: .whitespaces).lowercased()
        let matches = processes.filter { p in
            q.isEmpty || "\(p.name) \(p.pid) \(p.ports.map(String.init).joined(separator: " ")) \(p.command)".lowercased().contains(q)
        }
        switch sort {
        case .cpu: return matches.sorted { $0.cpu > $1.cpu }
        case .memory: return matches.sorted { $0.rssKb > $1.rssKb }
        case .name: return matches.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
        case .pid: return matches.sorted { $0.pid < $1.pid }
        }
    }

    var takenIDs: Set<String> { Set(apps.map(\.id)) }
}
