import Foundation

/// One monitored service as reported by the local control socket (`GET /status`).
struct Service: Decodable, Equatable {
    let id: String
    let name: String
    let status: String   // online | starting | offline | unresponsive | unknown
    let detail: String
    let canStart: Bool
}

/// One tracked drive as reported by the local control socket: only the drives marked as tracked in the dashboard.
struct Disk: Decodable, Equatable {
    let id: String
    let name: String
    let zone: String?        // sunny | cloudy | stormy; nil when how much of it is used isn't known
    let usedBytes: Int64?
    let sizeBytes: Int64
    var disconnected: Bool? = nil   // unplugged: the rest is what was read from it when it last was, and the zone is stormy (nil from an older server)

    var isDisconnected: Bool { disconnected ?? false }
}

struct StatusResponse: Decodable, Equatable {
    let version: String
    let port: Int
    let selfSigned: Bool
    let needsSetup: Bool?   // true on a brand-new install, until the first login is created in the browser
    let pollSeconds: Double?   // how often to ask again; set from the dashboard's Settings (nil from an older server)
    let apps: [Service]
    let disks: [Disk]?   // the tracked drives (nil from an older server)
    let certificateNames: [String]?   // the extra names the certificate is made for (nil from an older server)
}

/// Overall health, which decides the colour of the dot on the menu bar icon.
enum Health: Equatable {
    case none      // nothing configured yet: plain icon, no dot
    case ok        // everything online
    case warning   // something is offline or still starting
    case problem   // something is unresponsive, or the server itself is down
    case unknown   // can't tell (server starting, or status unavailable)
}

enum CertificateNames {
    /// The names typed in the certificate dialog: separated by commas, semicolons, spaces or lines, and forgiving about
    /// what was pasted ("https://your.domain.com:8443/" is "your.domain.com"). No name appears twice. Whether each one
    /// can go in a certificate is the server's to say.
    static func parse(_ text: String) -> [String] {
        var names: [String] = []
        for piece in text.components(separatedBy: CharacterSet(charactersIn: ",; \n\t")) {
            var name = piece
            if let scheme = name.range(of: "://") { name = String(name[scheme.upperBound...]) }
            if let slash = name.firstIndex(of: "/") { name = String(name[..<slash]) }
            // "host:port", but not an IPv6 address, which has several colons
            if name.filter({ $0 == ":" }).count == 1, let colon = name.firstIndex(of: ":") { name = String(name[..<colon]) }
            if name.isEmpty || names.contains(where: { $0.caseInsensitiveCompare(name) == .orderedSame }) { continue }
            names.append(name)
        }
        return names
    }
}

enum Summary {
    /// How often the menu bar app asks the server for status until the server says otherwise.
    static let defaultPollSeconds: TimeInterval = 3

    /// The interval the server asked for, kept within what it allows (1 second to an hour); nil when it didn't say.
    static func pollInterval(reported: Double?) -> TimeInterval? {
        guard let reported, reported.isFinite else { return nil }
        return min(3600, max(1, reported))
    }

    /// The worst of the services and the tracked drives: a stormy drive is a problem like an unresponsive service,
    /// and a cloudy one is a warning like an offline service.
    static func health(of services: [Service], disks: [Disk] = []) -> Health {
        if services.isEmpty && disks.isEmpty { return .none }
        let states = Set(services.map(\.status))
        let zones = Set(disks.map { $0.zone ?? "unknown" })
        if states.contains("unresponsive") || zones.contains("stormy") { return .problem }
        if states.contains("offline") || states.contains("starting") || zones.contains("cloudy") { return .warning }
        if states.contains("unknown") || zones.contains("unknown") { return .unknown }
        return .ok
    }

    /// "3 online · 1 unresponsive · 1 disk stormy"
    static func headline(of services: [Service], disks: [Disk] = []) -> String {
        if services.isEmpty && disks.isEmpty { return "No services yet" }
        let order = ["online", "starting", "offline", "unresponsive", "unknown"]
        var parts = order.compactMap { state -> String? in
            let n = services.filter { $0.status == state }.count
            return n > 0 ? "\(n) \(state)" : nil
        }
        for zone in ["sunny", "cloudy", "stormy", "unknown"] {
            let n = disks.filter { ($0.zone ?? "unknown") == zone }.count
            if n > 0 { parts.append("\(n) \(n == 1 ? "disk" : "disks") \(zone)") }
        }
        return parts.joined(separator: " · ")
    }

    /// "823.7 GB used of 2.0 TB (41%)", counted in thousands as Finder does.
    /// An unplugged drive says so, and that what it says of its use was true when it was last read.
    static func diskDetail(_ disk: Disk) -> String {
        let size = ByteCountFormatter.string(fromByteCount: disk.sizeBytes, countStyle: .decimal)
        guard let used = disk.usedBytes, disk.sizeBytes > 0 else { return disk.isDisconnected ? "Disconnected" : "\(size), how much is used isn't known" }
        let percent = Int((Double(used) / Double(disk.sizeBytes) * 100).rounded())
        let detail = "\(ByteCountFormatter.string(fromByteCount: used, countStyle: .decimal)) used of \(size) (\(percent)%)"
        return disk.isDisconnected ? "Disconnected; \(detail) when last read" : detail
    }

    static func dashboardURL(port: Int?) -> URL {
        URL(string: "https://localhost:\(port ?? 8443)")!
    }

    /// The page where the first login is created. The one-time token goes in the URL *fragment*, which browsers
    /// never send to any server or write to logs; the page puts it back into the form that is posted.
    static func setupURL(port: Int?, token: String, username: String) -> URL {
        var components = URLComponents(string: "https://localhost:\(port ?? 8443)/setup")!
        let name = username.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? ""
        components.percentEncodedFragment = "t=\(token)&u=\(name)"
        return components.url!
    }

    static func accountURL(port: Int?) -> URL {
        URL(string: "https://localhost:\(port ?? 8443)/account")!
    }
}
