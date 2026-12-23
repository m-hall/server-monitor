import Foundation

// The shapes that cross the wire between a Server Monitor server and its clients: the Swift side of src/api.ts. The two
// have to be kept in step. Only Foundation is used here, so the Mac-side tests (ios/test.sh) can compile this file.

enum ServiceStatus: String, Codable, Equatable, Sendable {
    case online, starting, unresponsive, offline, unknown

    /// A status this app has never heard of (from a newer server) is shown as unknown rather than failing to load.
    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = ServiceStatus(rawValue: raw) ?? .unknown
    }
}

/// What the server lets this client quit: any of the user's processes, only those of configured services, or nothing.
enum KillScope: String, Codable, Equatable, Sendable {
    case any, apps, off

    /// A scope this app doesn't know is treated as the most careful one.
    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = KillScope(rawValue: raw) ?? .off
    }
}

struct Features: Codable, Equatable, Sendable {
    var killScope: KillScope
    var canEdit: Bool
    /// The server looks for new versions of itself, and can be asked to install them (see `UpdateStatus`).
    var updates: Bool

    static let readOnly = Features(killScope: .off, canEdit: false)

    init(killScope: KillScope, canEdit: Bool, updates: Bool = false) {
        self.killScope = killScope
        self.canEdit = canEdit
        self.updates = updates
    }

    private enum Keys: String, CodingKey { case killScope, canEdit, updates }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        killScope = try c.decode(KillScope.self, forKey: .killScope)
        canEdit = try c.decode(Bool.self, forKey: .canEdit)
        updates = try c.decodeIfPresent(Bool.self, forKey: .updates) ?? false // a server from before updates existed
    }
}

/// How often things are checked, in seconds.
struct Polling: Codable, Equatable, Sendable {
    var servicesInAppSeconds: Int   // services, while a dashboard or this app is open
    var servicesIdleSeconds: Int    // services that count toward the status, checked by the menu bar app
    var disksSeconds: Int           // how long the list of drives is remembered

    static let standard = Polling(servicesInAppSeconds: 5, servicesIdleSeconds: 3, disksSeconds: 3600)
}

// MARK: - Services

/// What to look for in the process list: an exact process name, or text anywhere in the command line.
struct Matcher: Codable, Equatable, Sendable {
    var name: String?
    var pattern: String?
}

struct StoredCheck: Codable, Equatable, Sendable {
    enum Kind: String, Codable, CaseIterable, Sendable { case port, http, process }

    var type: Kind
    var host: String?
    var port: Int?
    var url: String?
    var expectStatus: Int?
    var insecure: Bool?
    var name: String?
    var pattern: String?
}

/// A service as it is written in config.json, and as the editor sends it back.
struct StoredApp: Codable, Equatable, Identifiable, Sendable {
    var id: String
    var name: String
    var symbol: String?   // left out for the app's own icon (if it is an app); else the id of one of `Symbols.service`
    var description: String?
    var check: StoredCheck
    var process: Matcher?
    var start: String?
    var cwd: String?
    var startGraceSeconds: Int?
    var observeOnly: Bool?

    init(id: String, name: String, symbol: String? = nil, description: String? = nil, check: StoredCheck, process: Matcher? = nil,
         start: String? = nil, cwd: String? = nil, startGraceSeconds: Int? = nil, observeOnly: Bool? = nil) {
        self.id = id
        self.name = name
        self.symbol = symbol
        self.description = description
        self.check = check
        self.process = process
        self.start = start
        self.cwd = cwd
        self.startGraceSeconds = startGraceSeconds
        self.observeOnly = observeOnly
    }

    private enum Keys: String, CodingKey {
        case id, name, symbol, description, check, process, start, cwd, startGraceSeconds, observeOnly
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        symbol = try c.decodeIfPresent(String.self, forKey: .symbol)
        description = try c.decodeIfPresent(String.self, forKey: .description)
        check = try c.decode(StoredCheck.self, forKey: .check)
        process = try c.decodeIfPresent(Matcher.self, forKey: .process)
        start = try c.decodeIfPresent(String.self, forKey: .start)
        cwd = try c.decodeIfPresent(String.self, forKey: .cwd)
        // The server accepts any number from 0 to 3600 here, so a hand-edited config.json can hold a fraction.
        startGraceSeconds = try c.decodeIfPresent(Double.self, forKey: .startGraceSeconds).map { Int($0.rounded()) }
        observeOnly = try c.decodeIfPresent(Bool.self, forKey: .observeOnly)
    }
}

struct LastStart: Codable, Equatable, Sendable {
    var at: Double   // milliseconds since 1970
    var failed: Bool
    var message: String
}

struct ProcessSummary: Codable, Equatable, Sendable {
    var pid: Int
    var name: String
    var stat: String
    var flags: [String]
    var cpu: Double
    var rssKb: Int
    var etime: String
    var started: String
}

struct AppStatus: Codable, Equatable, Identifiable, Sendable {
    var id: String
    var name: String
    var description: String
    var observeOnly: Bool
    var status: ServiceStatus
    var detail: String
    var symbol: String? = nil   // the symbol chosen for it (shown instead of any app icon); missing from a server from before symbols
    var icon: Bool? = nil       // the service is a Mac app whose icon can be fetched (`ServerClient.appIcon`)
    var canStart: Bool
    var canQuit: Bool
    var processes: [ProcessSummary]
    var lastStart: LastStart?
    var checkedAt: Double

    var hasAppIcon: Bool { icon ?? false }
}

/// One row of the process list.
struct ProcessRow: Codable, Equatable, Identifiable, Sendable {
    var pid: Int
    var name: String
    var stat: String
    var flags: [String]
    var cpu: Double
    var rssKb: Int
    var etime: String
    var started: String
    var ppid: Int
    var user: String
    var mine: Bool
    var command: String
    var ports: [Int]
    var monitoredBy: [String]
    var killable: Bool
    var protectedReason: String?

    /// A pid can be reused, so the pid and its start time together name the process.
    var id: String { "\(pid)@\(started)" }
}

// MARK: - Disks

/// One volume (or partition) on a disk. APFS volumes share their container's space, so for them `sizeBytes` is the
/// whole container's and `usedBytes` is only what this volume holds.
struct DiskVolume: Codable, Equatable, Identifiable, Sendable {
    var id: String
    var name: String
    var kind: String
    var mounted: Bool
    var mountPoint: String?
    var sizeBytes: Int64
    var usedBytes: Int64?
    var freeBytes: Int64?
    var shared: Bool
    var system: Bool
    var canUnmount: Bool? = nil  // false for the volumes macOS runs from; missing from an older server, which offered no unmounting

    /// Whether to offer Unmount for it: only an older server (which can't do it either) leaves this out.
    var unmountable: Bool { canUnmount ?? true }
}

/// When a drive starts to fill up: a level is a share of the drive, or an amount of used space.
enum SpaceLevel: Codable, Equatable, Sendable {
    case percent(Double)
    case bytes(Int64)

    private enum Keys: String, CodingKey { case percent, bytes }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        if let percent = try c.decodeIfPresent(Double.self, forKey: .percent) {
            self = .percent(percent)
        } else if let bytes = try c.decodeIfPresent(Int64.self, forKey: .bytes) {
            self = .bytes(bytes)
        } else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "A level needs percent or bytes"))
        }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        switch self {
        case .percent(let value): try c.encode(value, forKey: .percent)
        case .bytes(let value): try c.encode(value, forKey: .bytes)
        }
    }
}

/// Sunny from empty to `cloudy`, cloudy from there to `stormy`, stormy from there to full.
struct DiskLimits: Codable, Equatable, Sendable {
    var cloudy: SpaceLevel
    var stormy: SpaceLevel

    /// What every drive is held to until its own limits are set (src/limits.ts).
    static let standard = DiskLimits(cloudy: .percent(80), stormy: .percent(95))
}

enum SpaceZone: String, Codable, Equatable, Sendable {
    case sunny, cloudy, stormy
}

/// A drive as the dashboard sees it: what was read from it, and where that puts it among its limits.
struct DiskDriveStatus: Codable, Equatable, Identifiable, Sendable {
    var id: String
    var name: String
    var sizeBytes: Int64
    var `internal`: Bool
    var solidState: Bool?
    var `protocol`: String
    var raid: Raid? = nil    // set when this is a RAID set: one drive, however many disks it is made of
    var key: String          // what the drive's limits are filed under
    var usedBytes: Int64?    // nil when no volume says
    var usedUnknown: Int     // how many volumes could not say, because they are not mounted
    var checkedAt: Double    // milliseconds since 1970; the server remembers the list for an hour
    var volumes: [DiskVolume]
    var limits: DiskLimits
    var customLimits: Bool   // false: `limits` are the defaults
    var tracked: Bool        // counted in the server's status (the colour of the menu bar icon on the Mac)
    var stormyIfDisconnected: Bool? = nil  // when tracked and unplugged, it stays listed as it was last read, and is stormy; missing from an older server
    var disconnected: Bool? = nil          // not connected now: this is what was read from it at `checkedAt`, and it is stormy; missing from an older server
    var nickname: String?    // missing from a server older than nicknames; use `label`
    var customNickname: Bool?   // false: `nickname` is the default
    var symbol: String? = nil      // the symbol chosen for it (an id from `Symbols.disk`); nil: `autoSymbol` is used
    var autoSymbol: String? = nil  // the one that goes with what the Mac says it is; missing from a server from before symbols
    var zone: SpaceZone?     // nil when the drive's use is not known
    var cloudyFromBytes: Double
    var stormyFromBytes: Double

    /// What it is called in a small space: its nickname, as the server worked it out.
    var label: String { nickname ?? Format.defaultNickname(name) }

    var keepsWhenDisconnected: Bool { stormyIfDisconnected ?? false }
    var isDisconnected: Bool { disconnected ?? false }

    /// A drive with a nickname of its own is shown by it; one with the default is shown by its name.
    var hasCustomNickname: Bool { customNickname ?? false }

    /// What shows beside it: the symbol chosen for it, else the one that goes with what it is.
    var symbolChoice: SymbolChoice { Symbols.forDisk(symbol ?? autoSymbol) }
}

/// A RAID set, which the Mac shows as one drive.
struct Raid: Codable, Equatable, Sendable {
    var level: String?
    var status: String?
    var members: Int
}

// MARK: - Responses

struct LoginResponse: Decodable, Equatable, Sendable {
    var username: String
    var csrf: String
    var features: Features
}

struct AppsResponse: Decodable, Equatable, Sendable {
    var apps: [AppStatus]
    var pollSeconds: Int?
    /// Nil from a server that doesn't look for updates (or is too old to).
    var update: UpdateStatus?
}

// MARK: - Updates

/// A newer version of Server Monitor than the one the server is running.
struct AvailableUpdate: Codable, Equatable, Sendable {
    var version: String
    var releaseNotesUrl: String
}

/// Where a server stands on updates. It comes with every answer about the services, so a new version (or an install under
/// way) shows up within one refresh.
struct UpdateStatus: Codable, Equatable, Sendable {
    struct Installing: Codable, Equatable, Sendable {
        var version: String
        var startedAt: Double   // milliseconds since 1970
    }

    var currentVersion: String
    var checking: Bool
    var checkedAt: Double?      // when the last check worked, in milliseconds since 1970
    var available: AvailableUpdate?
    var installing: Installing?
    var canInstall: Bool        // the server can install it itself, by replacing its own app
    var installBlocked: String? // why not, when there is an update that can't be
    var error: String?          // why the last check or install failed
    var releasesUrl: String
}

// MARK: - Dashboard

/// How the machine itself is doing. Percentages are of the whole machine (all its cores together); anything the server
/// couldn't read is nil.
struct SystemStats: Codable, Equatable, Sendable {
    struct CPU: Codable, Equatable, Sendable {
        var usedPercent: Double
        var userPercent: Double
        var systemPercent: Double
    }

    struct Memory: Codable, Equatable, Sendable {
        var totalBytes: Int64
        /// What Activity Monitor calls "Memory Used": app + wired + compressed.
        var usedBytes: Int64
        var appBytes: Int64?
        var wiredBytes: Int64?
        var compressedBytes: Int64?
        /// Files kept in memory for speed; given back when something needs the space.
        var cachedBytes: Int64?
        var swapUsedBytes: Int64?
        var swapTotalBytes: Int64?
    }

    /// Wi-Fi and Ethernet together.
    struct Network: Codable, Equatable, Sendable {
        var inBytesPerSecond: Double
        var outBytesPerSecond: Double
        var inTotalBytes: Int64    // since the Mac started
        var outTotalBytes: Int64
    }

    var hostname: String
    var system: String
    var chip: String?
    var cores: Int
    var uptimeSeconds: Double
    /// Over the last 1, 5 and 15 minutes.
    var loadAverage: [Double]
    var processCount: Int?
    var cpu: CPU
    var memory: Memory
    var network: Network?
    var sampledAt: Double   // milliseconds since 1970
}

/// A tracked drive, as the server counts it toward the status.
struct TrackedDisk: Codable, Equatable, Identifiable, Sendable {
    var id: String
    var name: String
    var nickname: String?   // missing from a server older than nicknames; use `label`
    var symbol: String? = nil   // the one to show for it: the one chosen, or the one that goes with what it is
    var zone: SpaceZone?   // nil when the drive's use is not known
    var disconnected: Bool? = nil   // not connected now: the rest is what was read from it when it last was, and it is stormy; missing from an older server
    var usedBytes: Int64?
    var sizeBytes: Int64
    var cloudyFromBytes: Double? = nil   // the limits worked out for this drive's size; missing from an older server
    var stormyFromBytes: Double? = nil
    var isDisconnected: Bool { disconnected ?? false }

    var label: String { nickname ?? Format.defaultNickname(name) }
    var symbolChoice: SymbolChoice { Symbols.forDisk(symbol) }
}

struct StatusService: Codable, Equatable, Identifiable, Sendable {
    var id: String
    var name: String
    var symbol: String? = nil
    var icon: Bool? = nil
    var ports: [Int]? = nil     // the ports its check watches and its processes listen on, lowest first; missing from an older server
    var status: ServiceStatus
    var detail: String

    var hasAppIcon: Bool { icon ?? false }

    /// The ports as a subtitle (":3000 :8080"), or nil when the service has none to show.
    var portsLabel: String? {
        guard let ports, !ports.isEmpty else { return nil }
        return ports.map { ":\($0)" }.joined(separator: " ")
    }
}

/// Everything that counts toward how the server is doing overall (the same rule as the Mac's menu bar icon), worked out by
/// the server: the services that aren't observe only, and the drives that are tracked.
struct StatusSummary: Codable, Equatable, Sendable {
    var health: Health
    var headline: String
    var services: [StatusService]
    var disks: [TrackedDisk]
    var observeOnly: Int       // services left out of the status
    var disksError: String?      // why the tracked drives are missing from `disks`, when they are
}

/// What the Dashboard tab shows. A server from before the tab existed answers 404.
struct Dashboard: Decodable, Equatable, Sendable {
    var system: SystemStats
    var status: StatusSummary
    var pollSeconds: Int?
    var update: UpdateStatus?
}

struct UpdateResponse: Decodable, Equatable, Sendable {
    var update: UpdateStatus
}

struct ConfigResponse: Decodable, Equatable, Sendable {
    var apps: [StoredApp]
    var polling: Polling
    var canEdit: Bool
}

struct ProcessesResponse: Decodable, Equatable, Sendable {
    var processes: [ProcessRow]
}

struct DisksResponse: Decodable, Equatable, Sendable {
    var disks: [DiskDriveStatus]
    var refreshedAt: Double?     // when the server last read the whole list, in milliseconds since 1970; missing from an older server
    var refreshEveryMs: Double?  // how often the server reads it again (when asked, once that long has passed)

    /// The refresh schedule, when the server said it.
    var refresh: DisksRefresh? {
        guard let refreshedAt, let refreshEveryMs else { return nil }
        return DisksRefresh(at: Date(timeIntervalSince1970: refreshedAt / 1000), every: refreshEveryMs / 1000)
    }
}

/// When the whole list of drives was last read, and how often (in seconds) it is read again.
struct DisksRefresh: Equatable, Sendable {
    var at: Date
    var every: TimeInterval

    var next: Date { at.addingTimeInterval(every) }
}

struct DiskResponse: Decodable, Equatable, Sendable {
    var disk: DiskDriveStatus
}

/// The answer to mounting or unmounting a volume: its drive as it is now (nil when the drive has gone).
struct VolumeResponse: Decodable, Equatable, Sendable {
    var disk: DiskDriveStatus?
}

struct AppResponse: Decodable, Equatable, Sendable {
    var app: StoredApp
}

struct PollingResponse: Decodable, Equatable, Sendable {
    var polling: Polling
}

struct DiskSettingResponse: Decodable, Equatable, Sendable {
    var limits: DiskLimits?
    var tracked: Bool
}

/// Replies that only say it worked (`{ "ok": true, ... }`).
struct Acknowledgement: Decodable, Sendable {}
