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

/// How often each kind of client asks for fresh statuses, in seconds.
struct Polling: Codable, Equatable, Sendable {
    var dashboardSeconds: Int
    var menuBarSeconds: Int

    static let standard = Polling(dashboardSeconds: 5, menuBarSeconds: 3)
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
    var description: String?
    var check: StoredCheck
    var process: Matcher?
    var start: String?
    var cwd: String?
    var startGraceSeconds: Int?
    var affectsStatus: Bool?

    init(id: String, name: String, description: String? = nil, check: StoredCheck, process: Matcher? = nil, start: String? = nil,
         cwd: String? = nil, startGraceSeconds: Int? = nil, affectsStatus: Bool? = nil) {
        self.id = id
        self.name = name
        self.description = description
        self.check = check
        self.process = process
        self.start = start
        self.cwd = cwd
        self.startGraceSeconds = startGraceSeconds
        self.affectsStatus = affectsStatus
    }

    private enum Keys: String, CodingKey {
        case id, name, description, check, process, start, cwd, startGraceSeconds, affectsStatus
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        description = try c.decodeIfPresent(String.self, forKey: .description)
        check = try c.decode(StoredCheck.self, forKey: .check)
        process = try c.decodeIfPresent(Matcher.self, forKey: .process)
        start = try c.decodeIfPresent(String.self, forKey: .start)
        cwd = try c.decodeIfPresent(String.self, forKey: .cwd)
        // The server accepts any number from 0 to 3600 here, so a hand-edited config.json can hold a fraction.
        startGraceSeconds = try c.decodeIfPresent(Double.self, forKey: .startGraceSeconds).map { Int($0.rounded()) }
        affectsStatus = try c.decodeIfPresent(Bool.self, forKey: .affectsStatus)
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
    var affectsStatus: Bool
    var status: ServiceStatus
    var detail: String
    var canStart: Bool
    var canQuit: Bool
    var processes: [ProcessSummary]
    var lastStart: LastStart?
    var checkedAt: Double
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
    var key: String          // what the drive's limits are filed under
    var usedBytes: Int64?    // nil when no volume says
    var usedUnknown: Int     // how many volumes could not say, because they are not mounted
    var checkedAt: Double    // milliseconds since 1970; the server remembers the list for an hour
    var volumes: [DiskVolume]
    var limits: DiskLimits
    var customLimits: Bool   // false: `limits` are the defaults
    var tracked: Bool        // counted in the server's status (the colour of the menu bar icon on the Mac)
    var zone: SpaceZone?     // nil when the drive's use is not known
    var cloudyFromBytes: Double
    var stormyFromBytes: Double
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
}

struct DiskResponse: Decodable, Equatable, Sendable {
    var disk: DiskDriveStatus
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
