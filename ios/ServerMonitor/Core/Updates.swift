import Foundation

// What the app does about a server's updates, apart from showing it. Foundation only, so the Mac-side tests can compile it.

/// How an install the person asked for is going.
enum InstallProgress: Equatable, Sendable {
    /// Still downloading, or the server is restarting.
    case waiting
    /// The server came back as the new version.
    case finished(version: String)
    /// The updater gave up (the server is still running, as it was), with the reason.
    case failed(String)

    /// What the server's answer means for an install of `version`. `status` is nil when the server couldn't be reached,
    /// which is what it looks like while it restarts. While the updater downloads and checks the new version the server keeps
    /// answering, saying so; an answer that stops saying so, still on the old version, is the updater failing.
    static func evaluate(installing version: String, status: UpdateStatus?) -> InstallProgress {
        guard let status else { return .waiting }
        if status.currentVersion == version { return .finished(version: version) }
        if status.installing != nil { return .waiting }
        return .failed(status.error ?? "The update didn't finish. The server is still running version \(status.currentVersion).")
    }

    /// The most that is waited for the server to come back: the updater itself gives up on a download after 15 minutes.
    static let timeout: TimeInterval = 20 * 60
    static let timeoutMessage = "The update is taking much longer than expected. Check on the Mac running Server Monitor."
}

extension UpdateStatus {
    /// A short phrase for lists and menus: "Update 1.3.0 available", "Installing 1.3.0…", or nil when there is nothing to say.
    var headline: String? {
        if let installing { return "Installing \(installing.version)…" }
        if let available { return "Update \(available.version) available" }
        return nil
    }

    /// A page the person may be sent to (release notes, the releases list), only if it's https.
    static func link(_ text: String?) -> URL? {
        guard let text, let url = URL(string: text), url.scheme == "https" else { return nil }
        return url
    }
}
