import Foundation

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

    /// The Node binary and server code are bundled inside the app.
    static var node: URL {
        Bundle.main.executableURL!.deletingLastPathComponent().appendingPathComponent("node")
    }
    static var serverDir: URL {
        Bundle.main.resourceURL!.appendingPathComponent("server", isDirectory: true)
    }

    static var hasLogin: Bool { FileManager.default.fileExists(atPath: usersFile.path) }

    static var currentUsername: String? {
        guard let data = try? Data(contentsOf: usersFile),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        return json["username"] as? String
    }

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
        return env
    }
}
