import Foundation

// What the forms hold while they're being filled in, and the checks that turn them into what the server accepts. The
// server checks everything again (src/config.ts); these exist so a mistake is pointed out before anything is sent, and
// they say what the server would.

struct ValidationError: Error, Equatable, LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

/// Numbers typed on a phone keyboard may use a comma for the decimal point.
func parseNumber(_ text: String) -> Double? {
    let cleaned = text.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: ",", with: ".")
    guard !cleaned.isEmpty, let value = Double(cleaned), value.isFinite else { return nil }
    return value
}

func parseWholeNumber(_ text: String) -> Int? {
    guard let value = parseNumber(text), value == value.rounded(), abs(value) < 1e15 else { return nil }
    return Int(value)
}

// MARK: - A service

struct ServiceDraft: Equatable {
    enum MatchBy: String, CaseIterable, Equatable { case name, pattern }

    static let idPattern = try! NSRegularExpression(pattern: "^[a-z0-9][a-z0-9_-]{0,63}$")
    static let defaultGraceSeconds = 30
    static let maxNicknameLength = 20

    var id = ""
    var name = ""
    /// The id of the symbol chosen for the service, or blank for the app's own icon.
    var symbol = ""
    var description = ""
    var checkType: StoredCheck.Kind = .process
    var checkMatchBy: MatchBy = .name
    var checkMatchValue = ""
    var host = ""
    var port = ""
    var url = ""
    var expectStatus = ""
    var insecure = false
    var procMatchBy: MatchBy = .name
    var procMatchValue = ""
    var start = ""
    var cwd = ""
    var startGraceSeconds = String(defaultGraceSeconds)
    var observeOnly = false
    /// An existing service keeps its id: it is the key it's stored under.
    var isNew = true
    /// Until the id has been typed by hand, it follows the name.
    var idEdited = false

    init() {}

    init(app: StoredApp, isNew: Bool = false) {
        self.isNew = isNew
        idEdited = !isNew
        id = app.id
        name = app.name
        symbol = app.symbol ?? ""
        description = app.description ?? ""
        checkType = app.check.type
        checkMatchBy = app.check.pattern != nil && app.check.pattern != "" ? .pattern : .name
        checkMatchValue = app.check.pattern.flatMap { $0.isEmpty ? nil : $0 } ?? app.check.name ?? ""
        host = app.check.host.flatMap { $0 == "127.0.0.1" ? nil : $0 } ?? ""
        port = app.check.port.map(String.init) ?? ""
        url = app.check.url ?? ""
        expectStatus = app.check.expectStatus.map(String.init) ?? ""
        insecure = app.check.insecure ?? false
        procMatchBy = app.process?.pattern != nil && app.process?.pattern != "" ? .pattern : .name
        procMatchValue = app.process?.pattern.flatMap { $0.isEmpty ? nil : $0 } ?? app.process?.name ?? ""
        start = app.start ?? ""
        cwd = app.cwd ?? ""
        startGraceSeconds = String(app.startGraceSeconds ?? Self.defaultGraceSeconds)
        observeOnly = app.observeOnly ?? false
    }

    /// Keeps the id in step with the name, for a new service whose id hasn't been typed by hand.
    mutating func nameChanged(taken: Set<String>) {
        guard isNew, !idEdited else { return }
        id = Format.uniqueID(Format.slug(name), taken: taken)
    }

    static func isValidID(_ id: String) -> Bool {
        ServiceDraft.idPattern.firstMatch(in: id, range: NSRange(id.startIndex..., in: id)) != nil
    }

    private static func matcher(_ by: MatchBy, _ value: String) -> Matcher? {
        let value = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty else { return nil }
        return by == .name ? Matcher(name: value) : Matcher(pattern: value)
    }

    /// The service as the server wants it, or what is wrong with the form.
    func build() throws -> StoredApp {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let id = id.trimmingCharacters(in: .whitespacesAndNewlines)
        if name.isEmpty { throw ValidationError("Give the service a name.") }
        if !Self.isValidID(id) {
            throw ValidationError("The ID must be lowercase letters, digits, \"-\" or \"_\" (up to 64, not starting with - or _).")
        }

        var check = StoredCheck(type: checkType)
        switch checkType {
        case .process:
            guard let m = Self.matcher(checkMatchBy, checkMatchValue) else {
                throw ValidationError(checkMatchBy == .name ? "Enter the exact name of the process." : "Enter the text to look for in the command line.")
            }
            check.name = m.name
            check.pattern = m.pattern
        case .port:
            guard let port = parseWholeNumber(port), (1...65535).contains(port) else {
                throw ValidationError("The port must be a whole number from 1 to 65535.")
            }
            check.port = port
            let host = host.trimmingCharacters(in: .whitespacesAndNewlines)
            check.host = host.isEmpty ? nil : host
        case .http:
            let text = url.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let parsed = URL(string: text), let scheme = parsed.scheme?.lowercased(), ["http", "https"].contains(scheme), parsed.host != nil else {
                throw ValidationError("Enter a web address starting with http:// or https://.")
            }
            check.url = text
            let status = expectStatus.trimmingCharacters(in: .whitespaces)
            if !status.isEmpty {
                guard let code = parseWholeNumber(status), (100...599).contains(code) else {
                    throw ValidationError("The expected status must be a whole number from 100 to 599.")
                }
                check.expectStatus = code
            }
            if insecure { check.insecure = true }
        }

        let graceText = startGraceSeconds.trimmingCharacters(in: .whitespaces)
        guard let grace = parseWholeNumber(graceText.isEmpty ? String(Self.defaultGraceSeconds) : graceText), (0...3600).contains(grace) else {
            throw ValidationError("The wait before calling a started service unresponsive must be 0 to 3600 seconds.")
        }

        func clean(_ text: String) -> String? {
            let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
            return t.isEmpty ? nil : t
        }
        return StoredApp(
            id: id,
            name: name,
            symbol: clean(symbol),
            description: clean(description),
            check: check,
            process: checkType == .process ? nil : Self.matcher(procMatchBy, procMatchValue),
            start: clean(start),
            cwd: clean(cwd),
            startGraceSeconds: grace,
            observeOnly: observeOnly
        )
    }
}

// MARK: - A drive's limits

/// One of a drive's two levels as it's typed: a number, and what it counts in.
struct LevelDraft: Equatable {
    enum Unit: String, CaseIterable, Equatable {
        case percent = "%", gigabytes = "GB", terabytes = "TB"

        var label: String {
            switch self {
            case .percent: return "% of the drive"
            case .gigabytes: return "GB used"
            case .terabytes: return "TB used"
            }
        }
        /// GB and TB are counted in thousands, as Finder does.
        var bytes: Double { self == .terabytes ? 1e12 : 1e9 }
    }

    var value: String
    var unit: Unit

    init(value: String = "", unit: Unit = .percent) {
        self.value = value
        self.unit = unit
    }

    init(level: SpaceLevel) {
        switch level {
        case .percent(let p):
            self.init(value: Self.trim(p), unit: .percent)
        case .bytes(let b):
            let unit: Unit = Double(b) >= Unit.terabytes.bytes ? .terabytes : .gigabytes
            self.init(value: Self.trim(Double(b) / unit.bytes), unit: unit)
        }
    }

    /// 80 -> "80", 1.8 -> "1.8", 0.0015 -> "0.002"
    private static func trim(_ n: Double) -> String {
        var text = String(format: "%.3f", n)
        while text.contains(".") && (text.hasSuffix("0") || text.hasSuffix(".")) { text.removeLast() }
        return text
    }

    func build(_ label: String) throws -> SpaceLevel {
        guard let n = parseNumber(value) else { throw ValidationError("Enter a number for the \(label) level.") }
        switch unit {
        case .percent:
            guard n > 0 && n <= 100 else { throw ValidationError("The \(label) level must be more than 0% and at most 100%.") }
            return .percent(n)
        case .gigabytes, .terabytes:
            let bytes = (n * unit.bytes).rounded()
            guard bytes >= 1 && bytes < 9e15 else { throw ValidationError("The \(label) level must be at least 1 byte.") }
            return .bytes(Int64(bytes))
        }
    }
}

struct LimitsDraft: Equatable {
    var cloudy: LevelDraft
    var stormy: LevelDraft
    var tracked: Bool
    var stormyIfDisconnected: Bool
    var nickname: String
    /// The id of the symbol chosen for the drive, or blank for the one that goes with what it is.
    var symbol: String

    init(drive: DiskDriveStatus) {
        cloudy = LevelDraft(level: drive.limits.cloudy)
        stormy = LevelDraft(level: drive.limits.stormy)
        tracked = drive.tracked
        stormyIfDisconnected = drive.keepsWhenDisconnected
        nickname = drive.customNickname == true ? (drive.nickname ?? "") : ""
        symbol = drive.symbol ?? ""
    }

    /// The nickname as it is sent: trimmed, and blank for the default.
    func buildNickname() throws -> String {
        let nickname = nickname.trimmingCharacters(in: .whitespacesAndNewlines)
        if nickname.count > ServiceDraft.maxNicknameLength { throw ValidationError("The nickname can be at most \(ServiceDraft.maxNicknameLength) characters.") }
        return nickname
    }

    /// The two levels, checked the way the server does: stormy has to be above cloudy. A percentage and an amount can
    /// only be compared once the drive's size is known.
    func build(driveBytes: Int64) throws -> DiskLimits {
        let limits = DiskLimits(cloudy: try cloudy.build("cloudy"), stormy: try stormy.build("stormy"))
        if let problem = limits.orderProblem(driveBytes: driveBytes) { throw ValidationError(problem) }
        return limits
    }
}

extension SpaceLevel {
    func bytes(ofDrive driveBytes: Int64) -> Double {
        switch self {
        case .percent(let p): return Double(driveBytes) * p / 100
        case .bytes(let b): return Double(b)
        }
    }
}

extension DiskLimits {
    /// Why these levels can't be used, or nil if they can (src/limits.ts `orderProblem`).
    func orderProblem(driveBytes: Int64?) -> String? {
        let ordered: Bool
        switch (cloudy, stormy) {
        case (.percent(let a), .percent(let b)): ordered = a < b
        case (.bytes(let a), .bytes(let b)): ordered = a < b
        default:
            guard let driveBytes else { return nil }
            ordered = cloudy.bytes(ofDrive: driveBytes) < stormy.bytes(ofDrive: driveBytes)
        }
        return ordered ? nil : "The stormy level must be higher than the cloudy level."
    }
}

// MARK: - Poll rates

/// One refresh rate as it's typed: a whole number, and whether it counts seconds, minutes or hours.
struct RateDraft: Equatable {
    enum Unit: String, CaseIterable, Equatable {
        case seconds, minutes, hours

        var label: String { rawValue.capitalized }
        var seconds: Int { self == .hours ? 3600 : self == .minutes ? 60 : 1 }
    }

    var value: String
    var unit: Unit

    init(value: String, unit: Unit) {
        self.value = value
        self.unit = unit
    }

    /// Shown in the biggest unit that divides the rate evenly: 3600 is "1 hour", 90 is "90 seconds".
    init(seconds: Int) {
        unit = seconds > 0 && seconds % 3600 == 0 ? .hours : seconds > 0 && seconds % 60 == 0 ? .minutes : .seconds
        value = String(seconds / unit.seconds)
    }

    /// The rate in seconds, which has to be from 1 second to `max` seconds (`maxText` is how that reads, "1 hour").
    func build(_ label: String, max: Int, maxText: String) throws -> Int {
        guard let n = parseWholeNumber(value), n >= 1, n <= max / unit.seconds else {
            throw ValidationError("\(label) must be a whole number of seconds, minutes or hours, from 1 second to \(maxText).")
        }
        return n * unit.seconds
    }
}

struct PollingDraft: Equatable {
    var servicesInApp: RateDraft
    var servicesIdle: RateDraft
    var disks: RateDraft

    init(_ polling: Polling) {
        servicesInApp = RateDraft(seconds: polling.servicesInAppSeconds)
        servicesIdle = RateDraft(seconds: polling.servicesIdleSeconds)
        disks = RateDraft(seconds: polling.disksSeconds)
    }

    func build() throws -> Polling {
        Polling(
            servicesInAppSeconds: try servicesInApp.build("The services in app refresh rate", max: 3600, maxText: "1 hour"),
            servicesIdleSeconds: try servicesIdle.build("The services idle refresh rate", max: 3600, maxText: "1 hour"),
            disksSeconds: try disks.build("The disks refresh rate", max: 86400, maxText: "24 hours")
        )
    }
}

// MARK: - The login

struct LoginChangeDraft: Equatable {
    static let minimumPasswordLength = 12

    var username = ""
    var current = ""
    var password = ""
    var confirm = ""

    /// The same checks as the server's `validateNewLogin`, worded as the account page words them.
    func validate() throws {
        let name = username.trimmingCharacters(in: .whitespaces)
        if name.isEmpty || name.count > 100 || name.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7f }) {
            throw ValidationError("Enter a username (up to 100 characters, no line breaks).")
        }
        if current.isEmpty { throw ValidationError("Enter your current password.") }
        if password.count < Self.minimumPasswordLength { throw ValidationError("The new password must be at least 12 characters.") }
        if password.count > 1024 { throw ValidationError("The new password is too long (1024 characters at most).") }
        if password != confirm { throw ValidationError("The new passwords don't match.") }
    }

    /// What the server's account page says for each of its error codes (public/account.ts).
    static func message(forCode code: String) -> String {
        switch code {
        case "wrong": return "The current password is incorrect."
        case "username": return "Enter a username (up to 100 characters, no line breaks)."
        case "short": return "The new password must be at least 12 characters."
        case "long": return "The new password is too long (1024 characters at most)."
        case "mismatch": return "The new passwords don't match."
        case "locked": return "Too many attempts. Wait a moment and try again."
        default: return "The login could not be changed."
        }
    }
}
