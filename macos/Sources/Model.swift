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

    /// Validation for the "create login" dialog; returns an error message, or nil if fine.
    static func validateLogin(username: String, password: String, confirmation: String) -> String? {
        let name = username.trimmingCharacters(in: .whitespacesAndNewlines)
        if name.isEmpty { return "Enter a username." }
        if name.contains("\n") || name.contains("\r") { return "The username can't contain line breaks." }
        if password.count < 12 { return "The password must be at least 12 characters." }
        if password.count > 1024 { return "The password is too long (1024 characters at most)." }
        if password.contains("\n") || password.contains("\r") { return "The password can't contain line breaks." }
        if password != confirmation { return "The passwords don't match." }
        return nil
    }
}
