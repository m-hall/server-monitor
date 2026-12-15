import Foundation

// Checking GitHub Releases for a newer version. This file is Foundation only, so the unit tests can compile it.
// What the app does with the answer (the menu item, the alerts) is in AppDelegate.

/// A version like 1.2.3 (a leading "v" is fine), comparable numerically so 1.10.0 is newer than 1.9.0. A suffix after a
/// hyphen, as in 1.2.0-pre-release, makes it a pre-release, which sorts before the same version without one.
struct AppVersion: Comparable, Equatable, CustomStringConvertible {
    let parts: [Int]
    /// What follows the hyphen ("pre-release", "pre-release.2"), nil for a normal release.
    let preRelease: String?

    init?(_ text: String) {
        var text = text.trimmingCharacters(in: .whitespaces)
        if text.hasPrefix("v") || text.hasPrefix("V") { text.removeFirst() }
        var suffix: String?
        if let hyphen = text.firstIndex(of: "-") {
            let tail = String(text[text.index(after: hyphen)...])
            guard !tail.isEmpty, tail.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "." || $0 == "-") }) else { return nil }
            suffix = tail
            text = String(text[..<hyphen])
        }
        let pieces = text.split(separator: ".", omittingEmptySubsequences: false)
        let numbers = pieces.compactMap { piece in piece.allSatisfy(\.isASCII) && piece.allSatisfy(\.isNumber) ? Int(piece) : nil }
        guard !pieces.isEmpty, numbers.count == pieces.count else { return nil }
        parts = numbers
        preRelease = suffix
    }

    var isPreRelease: Bool { preRelease != nil }

    var description: String { parts.map(String.init).joined(separator: ".") + (preRelease.map { "-" + $0 } ?? "") }

    static func < (a: AppVersion, b: AppVersion) -> Bool {
        let n = max(a.parts.count, b.parts.count)
        for i in 0..<n {
            let (x, y) = (i < a.parts.count ? a.parts[i] : 0, i < b.parts.count ? b.parts[i] : 0)
            if x != y { return x < y }
        }
        switch (a.preRelease, b.preRelease) {
        case (nil, _): return false                                          // a release is never older than the same number's pre-release
        case (_?, nil): return true
        case (let x?, let y?): return x.compare(y, options: .numeric) == .orderedAscending // pre-release.2 is newer than pre-release
        }
    }

    static func == (a: AppVersion, b: AppVersion) -> Bool { !(a < b) && !(b < a) } // 1.2 == 1.2.0
}

/// The parts of GitHub's "latest release" response that we use.
struct Release: Decodable, Equatable {
    struct Asset: Decodable, Equatable {
        let name: String
        let browserDownloadURL: String
        enum CodingKeys: String, CodingKey { case name; case browserDownloadURL = "browser_download_url" }
    }
    let tagName: String
    let htmlURL: String
    let assets: [Asset]
    let draft: Bool?
    let prerelease: Bool?
    enum CodingKeys: String, CodingKey { case tagName = "tag_name"; case htmlURL = "html_url"; case assets, draft, prerelease }
}

/// A newer release, with where to send the user.
struct Update: Equatable {
    let version: AppVersion
    let releaseNotesURL: URL
    /// The release's disk image, if it has one.
    let diskImageURL: URL?
    /// The SHA-256 published beside the disk image, which is what makes installing it automatically safe.
    let checksumURL: URL?

    /// The disk image if the release has one, otherwise the release page.
    var downloadURL: URL { diskImageURL ?? releaseNotesURL }
    /// Whether the app can fetch and install this itself (it needs the image and its checksum).
    var canInstallAutomatically: Bool { diskImageURL != nil && checksumURL != nil }
}

enum UpdateCheck: Equatable {
    case upToDate
    case available(Update)
    case noReleases   // nothing published yet (GitHub answers 404 until the first non-draft release)
}

extension UpdateCheck {
    /// The newer release, if that's what the check found.
    var update: Update? {
        if case .available(let update) = self { return update }
        return nil
    }
}

struct UpdateError: Error, Equatable, LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

enum Updates {
    /// "owner/name" of the repository whose releases to read, from Info.plist; nil hides the update feature.
    static var repository: String? {
        guard let value = Bundle.main.object(forInfoDictionaryKey: "ServerMonitorReleaseRepository") as? String,
              value.range(of: "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", options: .regularExpression) != nil else { return nil }
        return value
    }

    /// How often the app quietly looks again while it stays open.
    static let automaticCheckInterval: TimeInterval = 24 * 60 * 60

    static var currentVersion: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.0.0"
    }

    static func latestReleaseURL(repository: String) -> URL {
        URL(string: "https://api.github.com/repos/\(repository)/releases/latest")!
    }

    /// The page listing every release, for "View Releases".
    static func releasesURL(repository: String) -> URL {
        URL(string: "https://github.com/\(repository)/releases")!
    }

    /// Whether this copy of the app can replace itself where it is: a real .app (not one running from a disk image or
    /// from macOS's quarantine copy) in a folder this user can write to.
    static func canReplaceItself(at bundleURL: URL, fileManager: FileManager = .default) -> Bool {
        let path = bundleURL.resolvingSymlinksInPath().path
        guard bundleURL.pathExtension == "app", !path.contains("/AppTranslocation/") else { return false }
        return fileManager.isWritableFile(atPath: bundleURL.deletingLastPathComponent().path)
    }

    /// The arguments for bin/update-app.ts, which does the download and the swap once this app is out of the way.
    static func installerArguments(script: URL, app: URL, pid: Int32, update: Update, backupDirectory: URL) -> [String]? {
        guard let image = update.diskImageURL, let checksum = update.checksumURL else { return nil }
        return [script.path, "--app", app.path, "--pid", String(pid), "--version", update.version.description,
                "--dmg-url", image.absoluteString, "--sha256-url", checksum.absoluteString, "--backup-dir", backupDirectory.path]
    }

    /// The reason the installer gave for failing: the last "error: ..." line of its log.
    static func installerFailure(inLog log: String) -> String? {
        log.split(whereSeparator: \.isNewline).last { $0.hasPrefix("error: ") }.map { String($0.dropFirst("error: ".count)) }
    }

    /// What the server is told, in its environment, so the dashboard and the iOS app can look for updates and install them
    /// (src/updates.ts): where releases are, and which app to replace (this one) and where to keep the old one.
    static func serverEnvironment(repository: String, app: URL, pid: Int32, backupDirectory: URL, log: URL) -> [String: String] {
        [
            "MONITOR_UPDATE_REPOSITORY": repository,
            "MONITOR_APP_BUNDLE": app.path,
            "MONITOR_APP_PID": String(pid),
            "MONITOR_UPDATE_BACKUP_DIR": backupDirectory.path,
            "MONITOR_UPDATE_LOG": log.path,
        ]
    }

    /// Only ever open links that point at GitHub over https, whatever the response says.
    static func trustedURL(_ text: String) -> URL? {
        guard let url = URL(string: text), url.scheme == "https", let host = url.host?.lowercased(),
              host == "github.com" || host.hasSuffix(".github.com") else { return nil }
        return url
    }

    /// Turns an HTTP answer from GitHub into a result. Pure, so it can be tested without a network.
    static func interpret(status: Int, data: Data, current: String) -> Result<UpdateCheck, UpdateError> {
        switch status {
        case 200:
            guard let release = try? JSONDecoder().decode(Release.self, from: data) else {
                return .failure(UpdateError(message: "GitHub's answer wasn't what was expected."))
            }
            return evaluate(current: current, release: release)
        case 404:
            return .success(.noReleases)
        case 403, 429:
            return .failure(UpdateError(message: "GitHub is limiting requests from this network right now. Try again later."))
        default:
            return .failure(UpdateError(message: "GitHub answered with an error (HTTP \(status))."))
        }
    }

    static func evaluate(current: String, release: Release) -> Result<UpdateCheck, UpdateError> {
        // GitHub's "latest" endpoint already leaves these out; this is for if one ever comes back anyway.
        if release.draft == true || release.prerelease == true { return .success(.upToDate) }
        guard let latest = AppVersion(release.tagName) else {
            return .failure(UpdateError(message: "The newest release is tagged “\(release.tagName)”, which isn't a version number."))
        }
        guard let installed = AppVersion(current) else {
            return .failure(UpdateError(message: "This copy of Server Monitor has an unrecognised version (“\(current)”)."))
        }
        if latest.isPreRelease { return .success(.upToDate) } // a pre-release is never offered as an update
        guard installed < latest else { return .success(.upToDate) }
        guard let notes = trustedURL(release.htmlURL) else {
            return .failure(UpdateError(message: "The release didn't have a usable link."))
        }
        let image = release.assets.first { $0.name.hasSuffix(".dmg") }
        let imageURL = image.flatMap { trustedURL($0.browserDownloadURL) }
        // the release workflow attaches "<image name>.sha256" next to the image
        let checksumURL = image.flatMap { image in release.assets.first { $0.name == image.name + ".sha256" } }
            .flatMap { trustedURL($0.browserDownloadURL) }
        return .success(.available(Update(version: latest, releaseNotesURL: notes, diskImageURL: imageURL, checksumURL: checksumURL)))
    }

    /// Asks GitHub for the latest published release (drafts and pre-releases aren't included). Calls back on a background queue.
    static func check(repository: String, current: String, completion: @escaping (Result<UpdateCheck, UpdateError>) -> Void) {
        var request = URLRequest(url: latestReleaseURL(repository: repository), timeoutInterval: 15)
        request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        request.setValue("ServerMonitor/\(current)", forHTTPHeaderField: "User-Agent") // GitHub rejects requests without one
        URLSession.shared.dataTask(with: request) { data, response, error in
            if let error {
                completion(.failure(UpdateError(message: "Couldn't reach GitHub: \(error.localizedDescription)")))
            } else if let http = response as? HTTPURLResponse {
                completion(interpret(status: http.statusCode, data: data ?? Data(), current: current))
            } else {
                completion(.failure(UpdateError(message: "Couldn't reach GitHub.")))
            }
        }.resume()
    }
}
