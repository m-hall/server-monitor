import AppKit

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let menu = NSMenu()
    private let server = ServerProcess()
    private var latest: StatusResponse?      // nil whenever the server can't be reached
    private var polling = false
    private var pollTimer: Timer?
    private var sigtermSource: DispatchSourceSignal?

    // MARK: launch / quit

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory) // menu bar only, no Dock icon
        NSApp.mainMenu = MainMenu.make()      // without an Edit menu, Cmd+V/C/X/A do nothing in our dialogs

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

        pollTimer = Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self] _ in self?.poll() }

        // First run: ask for a login, start the server, offer to open at login.
        DispatchQueue.main.async { [self] in
            if !Paths.hasLogin { _ = LoginSetup.promptAndSave(changing: false) }
            if Paths.hasLogin {
                server.start()
                offerLoginItemOnce()
            }
            poll()
        }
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
                self.refreshIcon()
            }
        }
    }

    private var health: Health {
        switch server.state {
        case .crashed: return .problem
        case .stopped: return .unknown
        case .running: return latest.map { Summary.health(of: $0.apps) } ?? .unknown
        }
    }

    private var statusLine: String {
        switch server.state {
        case .stopped: return Paths.hasLogin ? "Server is stopped" : "Setup needed: create your login"
        case .crashed(let reason): return "Server problem: \(reason)"
        case .running: return latest.map { Summary.headline(of: $0.apps) } ?? "Starting server…"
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

    func menuWillOpen(_ menu: NSMenu) { poll() }

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()

        let header = NSMenuItem(title: statusLine, action: nil, keyEquivalent: "")
        header.isEnabled = false
        menu.addItem(header)

        if server.state == .running, let services = latest?.apps, !services.isEmpty {
            menu.addItem(.separator())
            for service in services { menu.addItem(serviceItem(service)) }
        }
        menu.addItem(.separator())

        if !Paths.hasLogin {
            menu.addItem(item("Create Login…", #selector(createLogin)))
        } else {
            menu.addItem(item("Open Dashboard", #selector(openDashboard), key: "d"))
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
        if Paths.hasLogin { menu.addItem(item("Change Login…", #selector(changeLogin))) }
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

    @objc private func createLogin() {
        guard LoginSetup.promptAndSave(changing: false) else { return }
        server.start()
        offerLoginItemOnce()
    }

    @objc private func changeLogin() {
        // the server reads the login at startup, so restart it to apply the new one
        if LoginSetup.promptAndSave(changing: true) { server.restart() }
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

    @objc private func showSettingsFolder() { NSWorkspace.shared.open(Paths.appSupport) }

    @objc private func showLog() {
        let log = Paths.serverLog
        NSWorkspace.shared.open(FileManager.default.fileExists(atPath: log.path) ? log : Paths.logDir)
    }

    @objc private func quit() { NSApp.terminate(nil) }

    private func alert(_ title: String, _ text: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = text
        NSApp.activate(ignoringOtherApps: true)
        alert.runModal()
    }
}
