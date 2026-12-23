import AppKit

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let menu = NSMenu()
    private let server = ServerProcess()
    private var latest: StatusResponse?      // nil whenever the server can't be reached
    private var polling = false
    private var pollTimer: Timer?
    private var pollInterval = Summary.defaultPollSeconds
    private var sigtermSource: DispatchSourceSignal?
    private var openedSetupThisRun = false
    private var wasInSetup = false
    private var certificateTrusted: Bool?   // nil until checked
    private var checkingForUpdates = false
    private var availableUpdate: Update?    // set by the background check (and by manual ones); shown in the menu
    private var announceUpdateResult = false // the user asked while a check was already running
    private var updateTimer: Timer?
    private var installer: Process?          // the update script, while it's downloading and getting ready to replace us
    private var installingVersion: AppVersion?
    private var checkedPreviousVersion = false

    // MARK: launch / quit

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory) // menu bar only, no Dock icon

        if !Paths.isDevOverride, quitIfAlreadyRunning() { return }

        try? FileManager.default.createDirectory(at: Paths.appSupport, withIntermediateDirectories: true,
                                                 attributes: [.posixPermissions: 0o700])

        menu.delegate = self
        statusItem.menu = menu
        server.onChange = { [weak self] in self?.refreshIcon() }
        refreshIcon()

        // Quit cleanly on SIGTERM (e.g. `kill`, or a logout) so the server is stopped and its port freed.
        signal(SIGTERM, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
        source.setEventHandler { NSApp.terminate(nil) }
        source.resume()
        sigtermSource = source

        NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in self?.poll() }

        schedulePolling(every: pollInterval)

        // With no login yet the server starts in setup mode (see Paths.nodeEnvironment), and the first status
        // report tells us to open the create-login page in the browser (see handleStatus).
        server.start()
        poll()
        scheduleUpdateChecks()
    }

    func applicationWillTerminate(_ notification: Notification) {
        server.stopAndWait()
    }

    private func quitIfAlreadyRunning() -> Bool {
        guard let id = Bundle.main.bundleIdentifier else { return false }
        let others = NSRunningApplication.runningApplications(withBundleIdentifier: id)
            .filter { $0 != NSRunningApplication.current }
        guard !others.isEmpty else { return false }
        NSApp.terminate(nil) // the menu bar item of the running copy is the one to use
        return true
    }

    private func offerLoginItemOnce() {
        let key = "askedAboutLoginItem"
        guard !Paths.isDevOverride, !UserDefaults.standard.bool(forKey: key), !LoginItem.isEnabled else { return }
        UserDefaults.standard.set(true, forKey: key)
        let alert = NSAlert()
        alert.messageText = "Open Server Monitor at login?"
        alert.informativeText = "Recommended for a server: the dashboard comes back by itself after a restart. "
            + "You can change this any time from the menu bar icon."
        alert.addButton(withTitle: "Open at Login")
        alert.addButton(withTitle: "Not Now")
        NSApp.activate(ignoringOtherApps: true)
        if alert.runModal() == .alertFirstButtonReturn { setLoginItem(true) }
    }

    // MARK: status polling

    private func schedulePolling(every seconds: TimeInterval) {
        pollInterval = seconds
        pollTimer?.invalidate()
        pollTimer = Timer.scheduledTimer(withTimeInterval: seconds, repeats: true) { [weak self] _ in self?.poll() }
    }

    private func poll() {
        guard !polling else { return }
        polling = true
        let socket = Paths.socket.path
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let result = Result { try ControlClient.status(socketPath: socket) }
            DispatchQueue.main.async {
                guard let self else { return }
                self.polling = false
                self.latest = try? result.get()
                self.handleStatus()
                self.refreshIcon()
            }
        }
    }

    /// Runs on every status report. The first time we learn a brand-new install is waiting for its login, open the
    /// create-login page in the browser; when it's been created, offer the login item.
    private func handleStatus() {
        guard let status = latest else { return }
        // the rate is set from the dashboard's Settings, so follow whatever the server last said
        if let seconds = Summary.pollInterval(reported: status.pollSeconds), seconds != pollInterval { schedulePolling(every: seconds) }
        let needsSetup = status.needsSetup == true
        if needsSetup && !openedSetupThisRun {
            openedSetupThisRun = true
            beginSetup()
        }
        if wasInSetup && !needsSetup { offerLoginItemOnce() }
        wasInSetup = needsSetup
        if certificateTrusted == nil { refreshCertificateTrust() }
        trashPreviousVersionOnce()
    }

    /// Before sending you to a page with a password form, offer to make the browser trust it: browsers won't
    /// offer to save a password on a page whose certificate they don't trust.
    private func beginSetup() {
        // development copies (SERVER_MONITOR_HOME) never touch the real browser, keychain or trust settings
        if Paths.isDevOverride { openSetupPage(); return }
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let trusted = CertificateTrust.isTrusted()
            DispatchQueue.main.async {
                guard let self else { return }
                self.certificateTrusted = trusted
                if self.latest?.selfSigned == true, !trusted, !UserDefaults.standard.bool(forKey: "askedToTrustCertificate") {
                    UserDefaults.standard.set(true, forKey: "askedToTrustCertificate")
                    self.offerCertificateTrust(thenOpenSetup: true)
                } else {
                    self.openSetupPage()
                }
            }
        }
    }

    private func offerCertificateTrust(thenOpenSetup: Bool) {
        let alert = NSAlert()
        alert.messageText = "Let your browser trust Server Monitor?"
        alert.informativeText = "Server Monitor makes its own security certificate. Until your Mac trusts it, browsers show a warning "
            + "and won't offer to save your password to your password manager.\n\n"
            + "macOS will ask for your password or Touch ID to confirm. This only trusts that one certificate, for web "
            + "connections, for your account."
        alert.addButton(withTitle: "Trust Certificate")
        alert.addButton(withTitle: "Not Now")
        NSApp.activate(ignoringOtherApps: true)
        if alert.runModal() == .alertFirstButtonReturn { trustCertificate(thenOpenSetup: thenOpenSetup) }
        else if thenOpenSetup { openSetupPage() }
    }

    private func trustCertificate(thenOpenSetup: Bool) {
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let failure = CertificateTrust.trust()
            let trusted = CertificateTrust.isTrusted()
            DispatchQueue.main.async {
                guard let self else { return }
                self.certificateTrusted = trusted
                if let failure, !trusted { self.alert("Could not trust the certificate", failure) }
                if thenOpenSetup { self.openSetupPage() }
            }
        }
    }

    private func refreshCertificateTrust() {
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let trusted = CertificateTrust.isTrusted()
            DispatchQueue.main.async { self?.certificateTrusted = trusted }
        }
    }

    private func openSetupPage() {
        let url = Summary.setupURL(port: latest?.port ?? Paths.configuredPort, token: Paths.setupToken, username: NSUserName())
        if Paths.isDevOverride { print("setup-url: \(url.absoluteString)"); fflush(stdout); return }
        NSWorkspace.shared.open(url)
    }

    private var health: Health {
        switch server.state {
        case .crashed: return .problem
        case .stopped: return .unknown
        case .running:
            if latest?.needsSetup == true { return .warning }
            return latest.map { Summary.health(of: $0.apps, disks: $0.disks ?? []) } ?? .unknown
        }
    }

    private var statusLine: String {
        switch server.state {
        case .stopped: return "Server is stopped"
        case .crashed(let reason): return "Server problem: \(reason)"
        case .running:
            if latest?.needsSetup == true { return "Setup needed: create your login" }
            return latest.map { Summary.headline(of: $0.apps, disks: $0.disks ?? []) } ?? "Starting server…"
        }
    }

    private func color(for health: Health) -> NSColor? {
        switch health {
        case .none: return nil
        case .ok: return .systemGreen
        case .warning: return .systemOrange
        case .problem: return .systemRed
        case .unknown: return .systemGray
        }
    }

    private func refreshIcon() {
        statusItem.button?.image = Icons.statusIcon(dot: color(for: health))
        statusItem.button?.toolTip = "Server Monitor: \(statusLine)"
    }

    // MARK: menu

    func menuWillOpen(_ menu: NSMenu) {
        poll()
        refreshCertificateTrust()
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()

        menu.addItem(item("About Server Monitor", #selector(showAbout)))
        if Updates.repository != nil {
            let updates = item(checkingForUpdates ? "Checking for Updates…" : "Check for Updates…", #selector(checkForUpdates))
            updates.isEnabled = !checkingForUpdates && installingVersion == nil
            menu.addItem(updates)
        }
        menu.addItem(.separator())

        let header = NSMenuItem(title: statusLine, action: nil, keyEquivalent: "")
        header.isEnabled = false
        menu.addItem(header)

        if let installing = installingVersion {
            let row = NSMenuItem(title: "Installing Server Monitor \(installing)…", action: nil, keyEquivalent: "")
            row.isEnabled = false
            row.image = Icons.dotImage(.systemBlue)
            menu.addItem(row)
        } else if let update = availableUpdate {
            let available = item("Update Available: Server Monitor \(update.version)…", #selector(showAvailableUpdate))
            available.image = Icons.dotImage(.systemBlue)
            menu.addItem(available)
        }

        let services = latest?.apps ?? []
        let disks = latest?.disks ?? []
        if server.state == .running, !services.isEmpty || !disks.isEmpty {
            menu.addItem(.separator())
            for service in services { menu.addItem(serviceItem(service)) }
            if !services.isEmpty && !disks.isEmpty { menu.addItem(.separator()) }
            for disk in disks { menu.addItem(diskItem(disk)) }
        }
        menu.addItem(.separator())

        if latest?.needsSetup == true {
            menu.addItem(item("Create Login in Browser…", #selector(createLogin)))
        } else {
            menu.addItem(item("Open Dashboard", #selector(openDashboard), key: "d"))
            menu.addItem(item("Change Login in Browser…", #selector(changeLogin)))
        }
        if latest?.selfSigned == true, certificateTrusted == false {
            menu.addItem(item("Trust Dashboard Certificate…", #selector(trustCertificateFromMenu)))
        }
        if latest?.selfSigned == true {
            menu.addItem(item("Certificate for Your Domain…", #selector(changeCertificateNames)))
        }
        menu.addItem(.separator())

        let loginItem = item("Open at Login", #selector(toggleLoginItem))
        if LoginItem.isEnabled { loginItem.state = .on }
        if LoginItem.needsApproval {
            loginItem.title = "Open at Login (approve in System Settings…)"
            loginItem.state = .mixed
        }
        menu.addItem(loginItem)
        menu.addItem(item("Restart Server", #selector(restartServer)))
        menu.addItem(.separator())
        menu.addItem(item("Show Settings Folder", #selector(showSettingsFolder)))
        menu.addItem(item("Show Server Log", #selector(showLog)))
        menu.addItem(.separator())
        menu.addItem(item("Quit Server Monitor", #selector(quit), key: "q"))
    }

    private func item(_ title: String, _ action: Selector, key: String = "") -> NSMenuItem {
        let menuItem = NSMenuItem(title: title, action: action, keyEquivalent: key)
        menuItem.target = self
        return menuItem
    }

    private func serviceItem(_ service: Service) -> NSMenuItem {
        let menuItem = NSMenuItem(title: "\(service.name) — \(service.status)", action: nil, keyEquivalent: "")
        let tint: NSColor
        switch service.status {
        case "online": tint = .systemGreen
        case "starting", "offline": tint = .systemOrange
        case "unresponsive": tint = .systemRed
        default: tint = .systemGray
        }
        menuItem.image = Icons.dotImage(tint)

        let submenu = NSMenu()
        let detail = NSMenuItem(title: service.detail, action: nil, keyEquivalent: "")
        detail.isEnabled = false
        submenu.addItem(detail)
        if service.status == "offline" && service.canStart {
            submenu.addItem(.separator())
            let start = item("Start", #selector(startService(_:)))
            start.representedObject = service.id
            submenu.addItem(start)
        }
        if service.status == "unresponsive" {
            submenu.addItem(.separator())
            submenu.addItem(item("Open Dashboard to quit it…", #selector(openDashboard)))
        }
        menuItem.submenu = submenu
        return menuItem
    }

    /// A tracked drive: coloured by its zone, with how full it is one level down.
    private func diskItem(_ disk: Disk) -> NSMenuItem {
        let zone = disk.zone ?? "unknown"
        let menuItem = NSMenuItem(title: disk.isDisconnected ? "\(disk.name) — disconnected" : "\(disk.name) — \(zone)", action: nil, keyEquivalent: "")
        let tint: NSColor
        switch zone {
        case "sunny": tint = .systemGreen
        case "cloudy": tint = .systemOrange
        case "stormy": tint = .systemRed
        default: tint = .systemGray
        }
        menuItem.image = Icons.dotImage(tint)

        let submenu = NSMenu()
        let detail = NSMenuItem(title: Summary.diskDetail(disk), action: nil, keyEquivalent: "")
        detail.isEnabled = false
        submenu.addItem(detail)
        submenu.addItem(.separator())
        submenu.addItem(item("Open Dashboard to see the disks…", #selector(openDashboard)))
        menuItem.submenu = submenu
        return menuItem
    }

    // MARK: actions

    @objc private func openDashboard() {
        NSWorkspace.shared.open(Summary.dashboardURL(port: latest?.port))
    }

    @objc private func startService(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String else { return }
        let socket = Paths.socket.path
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let failure = ControlClient.start(serviceID: id, socketPath: socket)
            DispatchQueue.main.async {
                if let failure { self?.alert("Could not start the service", failure) }
                self?.poll()
            }
        }
    }

    @objc private func createLogin() { openSetupPage() }

    @objc private func changeLogin() { NSWorkspace.shared.open(Summary.accountURL(port: latest?.port ?? Paths.configuredPort)) }

    @objc private func trustCertificateFromMenu() { offerCertificateTrust(thenOpenSetup: false) }

    /// Asks which domain names (or addresses) the dashboard is reached by, and has the server make its certificate
    /// for them: the setting is saved now, and the server makes the new certificate when it restarts.
    @objc private func changeCertificateNames() {
        let current = latest?.certificateNames ?? []
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
        field.stringValue = current.joined(separator: ", ")
        field.placeholderString = "your.domain.com"
        let alert = NSAlert()
        alert.messageText = "Make a certificate for your domain?"
        alert.informativeText = "Server Monitor makes its own security certificate, which is valid for this Mac's name and addresses. "
            + "To reach it by a domain name of your own, such as one that points at this Mac, enter the name here "
            + "(several are fine, separated by commas). A new certificate that includes it is made when the server restarts.\n\n"
            + "Browsers and the iPhone app ask you to trust the new certificate again."
        alert.accessoryView = field
        alert.addButton(withTitle: "Create Certificate")
        alert.addButton(withTitle: "Cancel")
        alert.window.initialFirstResponder = field
        NSApp.activate(ignoringOtherApps: true)
        guard alert.runModal() == .alertFirstButtonReturn else { return }

        let names = CertificateNames.parse(field.stringValue)
        if names == current { return }
        let socket = Paths.socket.path
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let failure = ControlClient.setCertificateNames(names, socketPath: socket)
            DispatchQueue.main.async {
                guard let self else { return }
                if let failure { self.alert("Could not set the certificate's names", failure); return }
                self.restartServer()
            }
        }
    }

    @objc private func restartServer() {
        latest = nil
        server.restart()
        refreshIcon()
    }

    @objc private func toggleLoginItem() { setLoginItem(!(LoginItem.isEnabled || LoginItem.needsApproval)) }

    private func setLoginItem(_ on: Bool) {
        do {
            try LoginItem.setEnabled(on)
            if on && LoginItem.needsApproval { LoginItem.openSettings() }
        } catch {
            alert("Could not change the login item", error.localizedDescription)
        }
    }

    // MARK: updates

    /// Looks once when the app starts, then again every 24 hours for as long as it stays open. These checks are
    /// silent: a newer release only adds an item to the menu, and failures (no network, rate limits) are ignored.
    /// Development copies (SERVER_MONITOR_HOME) don't check on their own.
    private func scheduleUpdateChecks() {
        guard !Paths.isDevOverride, Updates.repository != nil else { return }
        runUpdateCheck(userInitiated: false)
        let timer = Timer.scheduledTimer(withTimeInterval: Updates.automaticCheckInterval, repeats: true) { [weak self] _ in
            self?.runUpdateCheck(userInitiated: false)
        }
        timer.tolerance = 15 * 60
        updateTimer = timer
    }

    /// "Check for Updates…": always answers, because the user asked.
    @objc private func checkForUpdates() { runUpdateCheck(userInitiated: true) }

    private func runUpdateCheck(userInitiated: Bool) {
        guard let repository = Updates.repository else { return }
        if checkingForUpdates { // one already running (say, the background one): let it answer if the user is waiting
            if userInitiated { announceUpdateResult = true }
            return
        }
        checkingForUpdates = true
        Updates.check(repository: repository, current: Updates.currentVersion) { [weak self] result in
            DispatchQueue.main.async {
                guard let self else { return }
                self.checkingForUpdates = false
                if case .success(let found) = result { self.availableUpdate = found.update } // a failure keeps what we knew
                let announce = userInitiated || self.announceUpdateResult
                self.announceUpdateResult = false
                if announce { self.showUpdateResult(result) }
            }
        }
    }

    @objc private func showAvailableUpdate() {
        if let update = availableUpdate { offer(update) }
    }

    private func showUpdateResult(_ result: Result<UpdateCheck, UpdateError>) {
        switch result {
        case .failure(let error):
            alert("Couldn't check for updates", error.message)
        case .success(.upToDate):
            alert("Server Monitor is up to date", "You have the newest version, \(Updates.currentVersion).", offerReleases: true)
        case .success(.noReleases):
            alert("No releases yet", "Nothing has been published to download yet.", offerReleases: true)
        case .success(.available(let update)):
            offer(update)
        }
    }

    private func offer(_ update: Update) {
        guard installingVersion == nil else { return }
        let canInstall = update.canInstallAutomatically && !Paths.isDevOverride && Updates.canReplaceItself(at: Bundle.main.bundleURL)
        let alert = NSAlert()
        alert.messageText = "Server Monitor \(update.version) is available"
        alert.informativeText = canInstall
            ? "You have \(Updates.currentVersion). Server Monitor can download the new version, quit, replace itself and start again; "
                + "the dashboard is unavailable for a few moments. Your settings and logins are kept, and the old version is moved to the Trash once the new one is running."
            : "You have \(Updates.currentVersion). Download the new version, then open it and drag it onto Applications to replace this one. "
                + "Your settings and logins are kept."
        var choices: [(title: String, action: () -> Void)] = []
        if canInstall { choices.append(("Install and Restart", { [weak self] in self?.install(update) })) }
        choices.append((canInstall ? "Download Manually" : "Download", { NSWorkspace.shared.open(update.downloadURL) }))
        if update.diskImageURL != nil { choices.append(("Release Notes", { NSWorkspace.shared.open(update.releaseNotesURL) })) }
        choices.append(("Not Now", {}))
        for choice in choices { alert.addButton(withTitle: choice.title) }
        NSApp.activate(ignoringOtherApps: true)
        let index = alert.runModal().rawValue - NSApplication.ModalResponse.alertFirstButtonReturn.rawValue
        if choices.indices.contains(index) { choices[index].action() }
    }

    /// Starts bin/update-app.ts, which downloads and checks the new version while this app keeps running, then quits
    /// this app, swaps the new one in and starts it. If it fails before it quits us, we're still here to say so.
    private func install(_ update: Update) {
        let script = Paths.serverDir.appendingPathComponent("bin/update-app.ts")
        guard installer == nil, FileManager.default.fileExists(atPath: script.path),
              let arguments = Updates.installerArguments(
                script: script, app: Bundle.main.bundleURL.resolvingSymlinksInPath(),
                pid: ProcessInfo.processInfo.processIdentifier, update: update, backupDirectory: Paths.previousVersionDir)
        else {
            alert("Couldn't start the update", "The updater isn't part of this copy of Server Monitor. Use Download Manually instead.")
            return
        }
        try? FileManager.default.createDirectory(at: Paths.logDir, withIntermediateDirectories: true)
        FileManager.default.createFile(atPath: Paths.updateLog.path, contents: nil) // a fresh log for each update
        let process = Process()
        process.executableURL = Paths.node
        process.arguments = arguments
        process.currentDirectoryURL = URL(fileURLWithPath: NSTemporaryDirectory()) // not inside the folder that's about to be replaced
        process.standardInput = FileHandle.nullDevice
        if let log = try? FileHandle(forWritingTo: Paths.updateLog) {
            process.standardOutput = log
            process.standardError = log
        }
        process.terminationHandler = { [weak self] finished in
            DispatchQueue.main.async { self?.installerExited(finished, update: update) }
        }
        do { try process.run() } catch {
            alert("Couldn't start the update", error.localizedDescription)
            return
        }
        installer = process
        installingVersion = update.version
    }

    /// The script only ends while we're still running if it gave up before replacing us.
    private func installerExited(_ finished: Process, update: Update) {
        installer = nil
        installingVersion = nil
        guard finished.terminationStatus != 0 else { return }
        let log = (try? String(contentsOf: Paths.updateLog, encoding: .utf8)) ?? ""
        let reason = Updates.installerFailure(inLog: log) ?? "The updater stopped unexpectedly. Its log is at \(Paths.updateLog.path)."
        let alert = NSAlert()
        alert.messageText = "Couldn't install the update"
        alert.informativeText = reason + "\n\nServer Monitor \(Updates.currentVersion) is still running, unchanged."
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Download Manually")
        NSApp.activate(ignoringOtherApps: true)
        if alert.runModal() == .alertSecondButtonReturn { NSWorkspace.shared.open(update.downloadURL) }
    }

    /// An update leaves the app it replaced in the "Previous Version" folder, in case the new one didn't work. Once
    /// this copy is up and has answered a status check, the old one has done its job: move it to the Trash (not
    /// delete it, so it can still be recovered from there).
    private func trashPreviousVersionOnce() {
        guard !checkedPreviousVersion, server.state == .running else { return }
        checkedPreviousVersion = true
        let folder = Paths.previousVersionDir
        guard !Bundle.main.bundleURL.path.hasPrefix(folder.path + "/") else { return } // this IS the old one, started by hand
        DispatchQueue.global(qos: .utility).async {
            let fm = FileManager.default
            guard let backups = try? fm.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil), !backups.isEmpty else { return }
            for backup in backups { try? fm.trashItem(at: backup, resultingItemURL: nil) }
            // tidy up the folder, but never delete a backup that couldn't be trashed
            if (try? fm.contentsOfDirectory(atPath: folder.path))?.isEmpty == true { try? fm.removeItem(at: folder) }
        }
    }

    /// The version, and a way to run the update check.
    @objc private func showAbout() {
        let alert = NSAlert()
        alert.messageText = "Server Monitor"
        alert.informativeText = "Version \(Updates.currentVersion)"
            + (availableUpdate.map { "\n\nVersion \($0.version) is available." } ?? "")
        alert.icon = NSApp.applicationIconImage
        alert.addButton(withTitle: "OK")
        if Updates.repository != nil { alert.addButton(withTitle: "Check for Updates…") }
        NSApp.activate(ignoringOtherApps: true)
        if alert.runModal() == .alertSecondButtonReturn { runUpdateCheck(userInitiated: true) }
    }

    @objc private func showSettingsFolder() { NSWorkspace.shared.open(Paths.appSupport) }

    @objc private func showLog() {
        let log = Paths.serverLog
        NSWorkspace.shared.open(FileManager.default.fileExists(atPath: log.path) ? log : Paths.logDir)
    }

    @objc private func quit() { NSApp.terminate(nil) }

    /// With `offerReleases`, a "View Releases" button opens the repository's list of releases.
    private func alert(_ title: String, _ text: String, offerReleases: Bool = false) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = text
        let releases = offerReleases ? Updates.repository.map(Updates.releasesURL(repository:)) : nil
        if releases != nil {
            alert.addButton(withTitle: "OK")
            alert.addButton(withTitle: "View Releases")
        }
        NSApp.activate(ignoringOtherApps: true)
        if alert.runModal() == .alertSecondButtonReturn, let releases { NSWorkspace.shared.open(releases) }
    }
}
