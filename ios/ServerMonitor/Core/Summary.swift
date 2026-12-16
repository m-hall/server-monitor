import Foundation

/// How a server is doing overall: the colour of the dot beside it. The same rule as the Mac's menu bar icon.
enum Health: String, Codable, Equatable, Sendable {
    case none      // nothing to report on yet: no services, and no tracked drives
    case ok        // everything online
    case warning   // something is offline or still starting, or a drive is cloudy
    case problem   // something is unresponsive, or a drive is stormy
    case unknown   // can't tell

    /// A state this app has never heard of (from a newer server) is shown as unknown rather than failing to load.
    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Health(rawValue: raw) ?? .unknown
    }
}

enum Summary {
    private static let order: [ServiceStatus] = [.online, .starting, .offline, .unresponsive, .unknown]

    /// The services that count are the ones not set to "observe only", and the drives that count are the tracked
    /// ones. (That is the rule the menu bar icon follows, so a service that is often down on purpose doesn't leave a
    /// server looking unwell.)
    static func counted(services: [AppStatus], disks: [DiskDriveStatus]) -> (services: [AppStatus], disks: [DiskDriveStatus]) {
        (services.filter { !$0.observeOnly }, disks.filter(\.tracked))
    }

    /// The worst of the counted services and drives: a stormy drive is a problem like an unresponsive service, and a
    /// cloudy one is a warning like an offline service.
    static func health(services: [AppStatus], disks: [DiskDriveStatus]) -> Health {
        let (services, disks) = counted(services: services, disks: disks)
        if services.isEmpty && disks.isEmpty { return Health.none }
        let states = Set(services.map(\.status))
        let zones = Set(disks.map { $0.zone?.rawValue ?? "unknown" })
        if states.contains(.unresponsive) || zones.contains("stormy") { return .problem }
        if states.contains(.offline) || states.contains(.starting) || zones.contains("cloudy") { return .warning }
        if states.contains(.unknown) || zones.contains("unknown") { return .unknown }
        return .ok
    }

    /// "3 online · 1 unresponsive · 1 disk stormy"
    static func headline(services: [AppStatus], disks: [DiskDriveStatus]) -> String {
        if services.isEmpty && disks.filter(\.tracked).isEmpty { return "No services yet" }
        let (services, disks) = counted(services: services, disks: disks)
        var parts = order.compactMap { state -> String? in
            let n = services.filter { $0.status == state }.count
            return n > 0 ? "\(n) \(state.rawValue)" : nil
        }
        for zone in ["sunny", "cloudy", "stormy", "unknown"] {
            let n = disks.filter { ($0.zone?.rawValue ?? "unknown") == zone }.count
            if n > 0 { parts.append("\(n) \(n == 1 ? "disk" : "disks") \(zone)") }
        }
        return parts.isEmpty ? "Nothing counts toward the status" : parts.joined(separator: " · ")
    }
}
