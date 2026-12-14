import Foundation

/// Runs the bundled Node server as a child process, restarts it if it crashes, and makes sure it never
/// outlives the app: it holds our end of a pipe on stdin, and the server exits when that pipe closes.
final class ServerProcess {
    enum State: Equatable {
        case stopped            // deliberately not running (e.g. no login yet)
        case running
        case crashed(String)    // exited unexpectedly; a restart is scheduled
    }

    private(set) var state: State = .stopped { didSet { if oldValue != state { onChange?() } } }
    var onChange: (() -> Void)?

    private var process: Process?
    private var stdinPipe: Pipe?
    private var intentionalStop = false
    private var startAfterExit = false
    private var restartDelay: TimeInterval = 2
    private var launchedAt = Date()
    private var pendingRestart: DispatchWorkItem?

    var isRunning: Bool { process?.isRunning ?? false }

    func start() {
        pendingRestart?.cancel()
        guard process == nil else { return }
        intentionalStop = false

        let p = Process()
        p.executableURL = Paths.node
        p.arguments = [Paths.serverDir.appendingPathComponent("src/main.ts").path]
        p.currentDirectoryURL = Paths.serverDir
        p.environment = Paths.nodeEnvironment()
        let stdin = Pipe()
        p.standardInput = stdin
        if let log = Self.openLog() {
            p.standardOutput = log
            p.standardError = log
        }
        p.terminationHandler = { [weak self] finished in
            DispatchQueue.main.async { self?.exited(finished) }
        }
        do {
            try p.run()
        } catch {
            state = .crashed("Could not launch the server: \(error.localizedDescription)")
            scheduleRestart()
            return
        }
        process = p
        stdinPipe = stdin
        launchedAt = Date()
        state = .running
    }

    func stop() {
        intentionalStop = true
        startAfterExit = false
        pendingRestart?.cancel()
        signalExit()
    }

    func restart() {
        guard process != nil else { start(); return }
        intentionalStop = true
        startAfterExit = true
        signalExit()
    }

    /// For app quit: stop and wait (briefly) so the port is free and no orphan is left behind.
    func stopAndWait(timeout: TimeInterval = 3) {
        stop()
        guard let p = process else { return }
        let deadline = Date().addingTimeInterval(timeout)
        while p.isRunning && Date() < deadline { Thread.sleep(forTimeInterval: 0.05) }
        if p.isRunning { kill(p.processIdentifier, SIGKILL) }
    }

    private func signalExit() {
        try? stdinPipe?.fileHandleForWriting.close() // the server shuts down when stdin closes
        process?.terminate()                          // belt and braces: SIGTERM
    }

    private func exited(_ finished: Process) {
        guard finished === process else { return }
        process = nil
        stdinPipe = nil
        if intentionalStop {
            state = .stopped
            if startAfterExit { startAfterExit = false; start() }
            return
        }
        let reason: String
        switch finished.terminationStatus {
        case 3: reason = "port is already in use"
        case 1: reason = "it could not start (see the log)"
        default: reason = "exited with code \(finished.terminationStatus)"
        }
        // a server that ran for a while before dying gets a quick retry; a crash loop backs off
        if Date().timeIntervalSince(launchedAt) > 60 { restartDelay = 2 }
        state = .crashed(reason)
        scheduleRestart()
    }

    private func scheduleRestart() {
        let work = DispatchWorkItem { [weak self] in self?.start() }
        pendingRestart = work
        DispatchQueue.main.asyncAfter(deadline: .now() + restartDelay, execute: work)
        restartDelay = min(restartDelay * 2, 30)
    }

    private static func openLog() -> FileHandle? {
        let fm = FileManager.default
        try? fm.createDirectory(at: Paths.logDir, withIntermediateDirectories: true)
        let path = Paths.serverLog.path
        // keep one previous log so the file can't grow forever
        if let size = (try? fm.attributesOfItem(atPath: path))?[.size] as? Int, size > 5_000_000 {
            try? fm.removeItem(atPath: path + ".1")
            try? fm.moveItem(atPath: path, toPath: path + ".1")
        }
        if !fm.fileExists(atPath: path) { fm.createFile(atPath: path, contents: nil, attributes: [.posixPermissions: 0o600]) }
        guard let handle = FileHandle(forWritingAtPath: path) else { return nil }
        handle.seekToEndOfFile()
        handle.write(Data("\n--- \(ISO8601DateFormatter().string(from: Date())) launching server\n".utf8))
        return handle
    }
}
