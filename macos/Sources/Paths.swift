import Foundation
import Security

enum Paths {
    /// Set SERVER_MONITOR_HOME to keep a development copy's data apart from the real one.
    static let isDevOverride = ProcessInfo.processInfo.environment["SERVER_MONITOR_HOME"] != nil

    static let appSupport: URL = {
        if let override = ProcessInfo.processInfo.environment["SERVER_MONITOR_HOME"] {
            return URL(fileURLWithPath: override, isDirectory: true)
        }
        return FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Server Monitor", isDirectory: true)
    }()

    static var configFile: URL { appSupport.appendingPathComponent("config.json") }
    static var usersFile: URL { appSupport.appendingPathComponent("data/users.json") }
    /// Unix socket paths are limited to 104 bytes. The normal location is well under that; if a long home
    /// directory pushes it over, use the (private, per-user) temporary directory instead.
    static var socket: URL {
        let preferred = appSupport.appendingPathComponent("control.sock")
        if preferred.path.utf8.count < 100 { return preferred }
        return URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("server-monitor.sock")
    }

    static var logDir: URL {
        if isDevOverride { return appSupport.appendingPathComponent("logs", isDirectory: true) }
        return FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Logs/Server Monitor", isDirectory: true)
    }
    static var serverLog: URL { logDir.appendingPathComponent("server.log") }
    /// What the installer script said while it updated the app.
    static var updateLog: URL { logDir.appendingPathComponent("update.log") }
    /// Where an update leaves the app it replaced, until the new one has started properly and moves it to the Trash.
    static var previousVersionDir: URL { appSupport.appendingPathComponent("Previous Version", isDirectory: true) }

    /// The Node binary and server code are bundled inside the app.
    static var node: URL {
        Bundle.main.executableURL!.deletingLastPathComponent().appendingPathComponent("node")
    }
    static var serverDir: URL {
        Bundle.main.resourceURL!.appendingPathComponent("server", isDirectory: true)
    }

    /// The dashboard port from config.json (8443 if unset); used for URLs before the server has reported its own.
    static var configuredPort: Int {
        guard let data = try? Data(contentsOf: configFile),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let port = (json["server"] as? [String: Any])?["port"] as? Int else { return 8443 }
        return port
    }

    static var hasLogin: Bool { FileManager.default.fileExists(atPath: usersFile.path) }

    /// One-time secret for creating the first login. Generated per app run and handed to the server, which
    /// only accepts it from this Mac; the app puts it in the setup URL it opens.
    static let setupToken: String = {
        var bytes = [UInt8](repeating: 0, count: 32)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        return Data(bytes).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }()

    /// Environment for the Node server and its helper scripts. Login items start with a bare PATH, but start
    /// commands like `brew services start ...` or `npm start` need the usual tool locations.
    static func nodeEnvironment() -> [String: String] {
        var env = ProcessInfo.processInfo.environment
        let home = NSHomeDirectory()
        let extra = [
            "/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin",
            "\(home)/.local/share/mise/shims", "\(home)/.local/bin",
        ]
        let base = (env["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin").split(separator: ":").map(String.init)
        env["PATH"] = (extra + base).reduce(into: [String]()) { if !$0.contains($1) { $0.append($1) } }.joined(separator: ":")
        env["MONITOR_CONFIG"] = configFile.path
        env["MONITOR_CONTROL_SOCKET"] = socket.path
        env["MONITOR_EXIT_ON_STDIN_CLOSE"] = "1"
        // Lets the dashboard and the iOS app check for updates and install them, as the menu does. A development copy
        // (SERVER_MONITOR_HOME) never updates itself, so it says nothing and the server doesn't offer.
        if !isDevOverride, let repository = Updates.repository {
            env.merge(Updates.serverEnvironment(repository: repository, app: Bundle.main.bundleURL, pid: ProcessInfo.processInfo.processIdentifier,
                                                backupDirectory: previousVersionDir, log: updateLog)) { _, new in new }
        }
        if !hasLogin { env["MONITOR_SETUP_TOKEN"] = setupToken } // lets a brand-new install create its login in the browser
        return env
    }
}
