import Foundation

// When the phone should speak up. The app looks at each server now and then (while it is open, and when iOS lets it in the
// background) and compares what it sees with what it saw last time: a notification is a change for the worse, said once.
// Only Foundation is used here, so the Mac-side tests (ios/test.sh) can compile this file.

/// Which alerts the person wants. The first two are on until they say otherwise; the third is off, because it is only useful
/// to someone who has set their server up to be reached from anywhere (see the README).
struct AlertSettings: Codable, Equatable, Sendable {
    /// A service that counts toward the server's status goes offline (or stops answering).
    var serviceDown = true
    /// A tracked drive moves to a worse zone: sunny to cloudy, or cloudy to stormy.
    var diskThreshold = true
    /// The server can no longer be connected to (or needs a new password, or approval of its certificate). Off unless asked
    /// for: away from the server's network, a server that can only be reached from there always looks gone.
    var unreachable = false

    var anyOn: Bool { serviceDown || diskThreshold || unreachable }

    init() {}

    private enum Keys: String, CodingKey { case serviceDown, diskThreshold, unreachable }

    /// A setting a saved copy doesn't have (one added since) takes its usual value.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        serviceDown = try c.decodeIfPresent(Bool.self, forKey: .serviceDown) ?? true
        diskThreshold = try c.decodeIfPresent(Bool.self, forKey: .diskThreshold) ?? true
        unreachable = try c.decodeIfPresent(Bool.self, forKey: .unreachable) ?? false
    }
}

/// How the last attempt to talk to a server went.
enum Reach: Equatable, Sendable {
    case working
    case unreachable(String)
    case signInRequired
    case certificate
}

/// What one look at a server turned up. A list is nil when it wasn't read this time (so nothing is known about it).
struct AlertSnapshot: Sendable {
    var reach: Reach
    var services: [AppStatus]?
    var disks: [DiskDriveStatus]?
}

/// What was true the last time a server was looked at: the things the next look is compared with.
struct AlertMemory: Codable, Equatable, Sendable {
    var services: [String: ServiceStatus] = [:]
    var zones: [String: SpaceZone] = [:]
    /// Looks in a row that couldn't reach the server.
    var failures = 0
    /// The person has been told (or it was never working, so there is nothing to tell) that the server can't be reached.
    var told = false
}

struct AlertEvent: Equatable, Sendable {
    enum Kind: Equatable, Sendable {
        case serviceDown(name: String, status: ServiceStatus)
        case diskFilling(name: String, zone: SpaceZone, used: Int64?, size: Int64)
        case diskDisconnected(name: String)
        case cannotConnect(Reach)
    }

    var kind: Kind
    /// Names the thing the alert is about, so an alert about it again replaces the one still on the screen.
    var key: String

    var message: String {
        switch kind {
        case .serviceDown(let name, let status):
            return status == .unresponsive ? "\(name) isn't responding." : "\(name) is offline."
        case .diskFilling(let name, let zone, let used, let size):
            let how = zone == .stormy ? "is almost full" : "is filling up"
            guard let used else { return "\(name) \(how)." }
            return "\(name) \(how): \(Format.used(used, of: size))."
        case .diskDisconnected(let name):
            return "\(name) was disconnected."
        case .cannotConnect(let reach):
            switch reach {
            case .unreachable(let why): return "Can't reach the server. \(why)"
            case .signInRequired: return "The server needs you to sign in again."
            case .certificate: return "The server's certificate needs your approval."
            case .working: return ""
            }
        }
    }
}

extension ServiceStatus {
    /// Not working, as opposed to starting up or not known.
    var isDown: Bool { self == .offline || self == .unresponsive }
}

extension SpaceZone {
    /// How full: sunny is the best, stormy the worst.
    var rank: Int {
        switch self {
        case .sunny: return 0
        case .cloudy: return 1
        case .stormy: return 2
        }
    }
}

enum AlertEvaluator {
    /// Compares a look at a server with the last one (`memory`; nil if there was none). Returns what to tell the person and
    /// what to remember for next time. The memory is updated whether or not an alert is switched off, so turning one on
    /// later doesn't announce something that has been wrong all along.
    ///
    /// Only changes for the worse are announced: a service that was working and now isn't, a drive in a worse zone than
    /// before, a server that was answering and no longer is. A first look announces nothing; it only sets the baseline.
    /// `failuresNeeded` is how many looks in a row must fail to reach the server before that is announced (several while
    /// the app is open and asking every few seconds, so a blip doesn't count; one in the background, where a look is rare).
    static func evaluate(_ snapshot: AlertSnapshot, memory: AlertMemory?, settings: AlertSettings, failuresNeeded: Int)
        -> (events: [AlertEvent], memory: AlertMemory) {
        var next = memory ?? AlertMemory()
        let isFirstLook = memory == nil
        var events: [AlertEvent] = []

        switch snapshot.reach {
        case .working:
            next.failures = 0
            next.told = false
        case let failed:
            if isFirstLook {
                next.told = true
            } else if !next.told {
                next.failures += 1
                if next.failures >= failuresNeeded {
                    next.told = true
                    if settings.unreachable { events.append(AlertEvent(kind: .cannotConnect(failed), key: "connection")) }
                }
            }
        }

        if let services = snapshot.services {
            var statuses: [String: ServiceStatus] = [:]
            for app in services where !app.observeOnly {
                let before = next.services[app.id]
                // A status that can't be told isn't a change: remember what was known before.
                let now = app.status == .unknown ? (before ?? .unknown) : app.status
                statuses[app.id] = now
                if let before, !before.isDown, now.isDown, settings.serviceDown {
                    events.append(AlertEvent(kind: .serviceDown(name: app.name, status: now), key: "service-\(app.id)"))
                }
            }
            next.services = statuses
        }

        if let disks = snapshot.disks {
            var zones: [String: SpaceZone] = [:]
            for drive in disks where drive.tracked {
                guard let zone = drive.zone else {
                    if let known = next.zones[drive.key] { zones[drive.key] = known }
                    continue
                }
                zones[drive.key] = zone
                if let before = next.zones[drive.key], zone.rank > before.rank, settings.diskThreshold {
                    let kind: AlertEvent.Kind = drive.isDisconnected
                        ? .diskDisconnected(name: drive.name)
                        : .diskFilling(name: drive.name, zone: zone, used: drive.usedBytes, size: drive.sizeBytes)
                    events.append(AlertEvent(kind: kind, key: "disk-\(drive.key)"))
                }
            }
            next.zones = zones
        }

        return (events, next)
    }
}
