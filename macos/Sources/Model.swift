import Foundation

/// One monitored service as reported by the local control socket (`GET /status`).
struct Service: Decodable, Equatable {
    let id: String
    let name: String
    let status: String   // online | starting | offline | unresponsive | unknown
    let detail: String
    let canStart: Bool
}

struct StatusResponse: Decodable, Equatable {
    let version: String
    let port: Int
    let selfSigned: Bool
    let needsSetup: Bool?   // true on a brand-new install, until the first login is created in the browser
    let pollSeconds: Double?   // how often to ask again; set from the dashboard's Settings (nil from an older server)
    let apps: [Service]
}

/// Overall health, which decides the colour of the dot on the menu bar icon.
enum Health: Equatable {
    case none      // nothing configured yet: plain icon, no dot
    case ok        // everything online
    case warning   // something is offline or still starting
    case problem   // something is unresponsive, or the server itself is down
    case unknown   // can't tell (server starting, or status unavailable)
}

enum Summary {
    /// How often the menu bar app asks the server for status until the server says otherwise.
    static let defaultPollSeconds: TimeInterval = 3

    /// The interval the server asked for, kept within what it allows (1 second to an hour); nil when it didn't say.
    static func pollInterval(reported: Double?) -> TimeInterval? {
        guard let reported, reported.isFinite else { return nil }
        return min(3600, max(1, reported))
    }

    static func health(of services: [Service]) -> Health {
        if services.isEmpty { return .none }
        let states = Set(services.map(\.status))
        if states.contains("unresponsive") { return .problem }
        if states.contains("offline") || states.contains("starting") { return .warning }
        if states.contains("unknown") { return .unknown }
        return .ok
    }

    /// "3 online · 1 unresponsive"
    static func headline(of services: [Service]) -> String {
        if services.isEmpty { return "No services yet" }
        let order = ["online", "starting", "offline", "unresponsive", "unknown"]
        let parts = order.compactMap { state -> String? in
            let n = services.filter { $0.status == state }.count
            return n > 0 ? "\(n) \(state)" : nil
        }
        return parts.joined(separator: " · ")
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
