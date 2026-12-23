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

/// One tile of the Dashboard tab's list of what counts toward the status: a service by its name, or a drive by its nickname.
struct StatusTile: Identifiable, Equatable, Sendable {
    enum Source: Equatable, Sendable {
        case service(StatusService)
        case drive(TrackedDisk)
    }

    let source: Source

    var id: String {
        switch source {
        case .service(let service): return "service-\(service.id)"
        case .drive(let disk): return "drive-\(disk.id)"
        }
    }

    /// What the tile shows. A name too long for it is cut short, so the whole of it is in `detail` too.
    var label: String {
        switch source {
        case .service(let service): return service.name
        case .drive(let disk): return disk.label
        }
    }

    /// The state in a word, for the tile's border colour to say aloud: "online", "cloudy" ...
    var state: String {
        switch source {
        case .service(let service): return service.status.rawValue
        case .drive(let disk): return disk.zone?.rawValue ?? "unknown"
        }
    }

    /// The whole name, and what there is to say about it.
    var detail: String {
        switch source {
        case .service(let service):
            return service.detail
        case .drive(let disk):
            guard let used = disk.usedBytes, disk.sizeBytes > 0 else { return disk.isDisconnected ? "disconnected" : "use not known" }
            return disk.isDisconnected ? "disconnected; \(Format.used(used, of: disk.sizeBytes)) when it was last read" : Format.used(used, of: disk.sizeBytes)
        }
    }

    var title: String {
        switch source {
        case .service(let service): return service.name
        case .drive(let disk): return "\(disk.name) (drive)"
        }
    }

    /// How bad it is: the red ones (offline or stormy) first, then the amber (starting, unresponsive or cloudy), then what
    /// isn't known, and last the green (online or sunny).
    var tier: Int {
        switch source {
        case .service(let service):
            switch service.status {
            case .offline: return 0
            case .starting, .unresponsive: return 1
            case .unknown: return 2
            case .online: return 3
            }
        case .drive(let disk):
            switch disk.zone {
            case .stormy: return 0
            case .cloudy: return 1
            case nil: return 2
            case .sunny: return 3
            }
        }
    }

    var isDrive: Bool {
        if case .drive = source { return true }
        return false
    }
}

extension Summary {
    /// The tiles, the worst first, then services before drives, then by what is shown (as the web dashboard orders them).
    static func tiles(for status: StatusSummary) -> [StatusTile] {
        let tiles = status.services.map { StatusTile(source: .service($0)) } + status.disks.map { StatusTile(source: .drive($0)) }
        return tiles.enumerated().sorted { a, b in
            if a.element.tier != b.element.tier { return a.element.tier < b.element.tier }
            if a.element.isDrive != b.element.isDrive { return !a.element.isDrive }
            let order = a.element.label.localizedStandardCompare(b.element.label)
            return order != .orderedSame ? order == .orderedAscending : a.offset < b.offset
        }.map(\.element)
    }
}
