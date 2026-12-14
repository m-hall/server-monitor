import AppKit

/// The "create your login" dialog, and running the bundled set-password script with what's entered.
enum LoginSetup {
    /// Shows the dialog and saves the login. Returns true if a login was saved.
    static func promptAndSave(changing: Bool) -> Bool {
        let alert = NSAlert()
        alert.messageText = changing ? "Change login" : "Create your login"
        alert.informativeText = "This is the username and password you'll use to sign in to the dashboard from a browser. "
            + "Anyone with it can start and quit programs on this Mac, so use a long one (12+ characters)."
        alert.addButton(withTitle: "Save")
        alert.addButton(withTitle: "Cancel")

        let username = NSTextField(string: Paths.currentUsername ?? NSUserName())
        username.placeholderString = "Username"
        let password = NSSecureTextField()
        password.placeholderString = "Password (12+ characters)"
        let confirmation = NSSecureTextField()
        confirmation.placeholderString = "Repeat password"
        let stack = NSStackView(views: [username, password, confirmation])
        stack.orientation = .vertical
        stack.spacing = 8
        stack.frame = NSRect(x: 0, y: 0, width: 300, height: 82)
        for field in [username, password, confirmation] { field.widthAnchor.constraint(equalToConstant: 300).isActive = true }
        alert.accessoryView = stack
        alert.window.initialFirstResponder = password

        let original = alert.informativeText
        while true {
            NSApp.activate(ignoringOtherApps: true)
            guard alert.runModal() == .alertFirstButtonReturn else { return false }
            if let problem = Summary.validateLogin(username: username.stringValue, password: password.stringValue, confirmation: confirmation.stringValue) {
                alert.informativeText = "\(problem)\n\n\(original)"
                continue
            }
            if let failure = save(username: username.stringValue.trimmingCharacters(in: .whitespacesAndNewlines), password: password.stringValue) {
                alert.informativeText = "\(failure)\n\n\(original)"
                continue
            }
            return true
        }
    }

    /// Runs the same script as `npm run set-password`, feeding it the answers on stdin. Returns an error message or nil.
    private static func save(username: String, password: String) -> String? {
        try? FileManager.default.createDirectory(at: Paths.appSupport, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let p = Process()
        p.executableURL = Paths.node
        p.arguments = [Paths.serverDir.appendingPathComponent("bin/set-password.js").path]
        p.currentDirectoryURL = Paths.serverDir
        p.environment = Paths.nodeEnvironment()
        let input = Pipe(), errors = Pipe()
        p.standardInput = input
        p.standardError = errors
        p.standardOutput = FileHandle.nullDevice
        do { try p.run() } catch { return "Could not run the setup script: \(error.localizedDescription)" }
        input.fileHandleForWriting.write(Data("\(username)\n\(password)\n".utf8))
        try? input.fileHandleForWriting.close()
        let message = String(decoding: errors.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
        p.waitUntilExit()
        return p.terminationStatus == 0 ? nil : (message.isEmpty ? "The setup script failed." : message.trimmingCharacters(in: .whitespacesAndNewlines))
    }
}
