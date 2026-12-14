import Foundation

// Checking GitHub Releases for a newer version. This file is Foundation only, so the unit tests can compile it.
// What the app does with the answer (the menu item, the alerts) is in AppDelegate.

/// A version like 1.2.3 (a leading "v" is fine), comparable numerically so 1.10.0 is newer than 1.9.0.
struct AppVersion: Comparable, Equatable, CustomStringConvertible {
    let parts: [Int]

    init?(_ text: String) {
        var text = text.trimmingCharacters(in: .whitespaces)
        if text.hasPrefix("v") || text.hasPrefix("V") { text.removeFirst() }
        let pieces = text.split(separator: ".", omittingEmptySubsequences: false)
        let numbers = pieces.compactMap { piece in piece.allSatisfy(\.isASCII) && piece.allSatisfy(\.isNumber) ? Int(piece) : nil }
        guard !pieces.isEmpty, numbers.count == pieces.count else { return nil } // "1.2.3-beta" and the like aren't versions we compare
        parts = numbers
    }

    var description: String { parts.map(String.init).joined(separator: ".") }

    static func < (a: AppVersion, b: AppVersion) -> Bool {
        let n = max(a.parts.count, b.parts.count)
        for i in 0..<n {
            let (x, y) = (i < a.parts.count ? a.parts[i] : 0, i < b.parts.count ? b.parts[i] : 0)
            if x != y { return x < y }
        }
        return false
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
    enum CodingKeys: String, CodingKey { case tagName = "tag_name"; case htmlURL = "html_url"; case assets }
}

/// A newer release, with where to send the user.
struct Update: Equatable {
    let version: AppVersion
    let releaseNotesURL: URL
    /// The disk image if the release has one, otherwise the release page.
    let downloadURL: URL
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
        guard let latest = AppVersion(release.tagName) else {
            return .failure(UpdateError(message: "The newest release is tagged “\(release.tagName)”, which isn't a version number."))
        }
        guard let installed = AppVersion(current) else {
            return .failure(UpdateError(message: "This copy of Server Monitor has an unrecognised version (“\(current)”)."))
        }
        guard installed < latest else { return .success(.upToDate) }
        guard let notes = trustedURL(release.htmlURL) else {
            return .failure(UpdateError(message: "The release didn't have a usable link."))
        }
        let disk = release.assets.first { $0.name.hasSuffix(".dmg") }.flatMap { trustedURL($0.browserDownloadURL) }
        return .success(.available(Update(version: latest, releaseNotesURL: notes, downloadURL: disk ?? notes)))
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
