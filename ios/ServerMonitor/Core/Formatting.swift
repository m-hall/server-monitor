import Foundation

/// How the dashboard words things, so the app and the web page say the same. Each function here has a twin in
/// public/app.ts.
enum Format {
    /// Decimal units, as Finder and the drive's label count them: "823.7 GB", "2.0 TB", "1.2 KB", "512 bytes".
    static func bytes(_ bytes: Double) -> String {
        let units = ["bytes", "KB", "MB", "GB", "TB", "PB"]
        var n = bytes
        var i = 0
        while n >= 1000 && i < units.count - 1 { n /= 1000; i += 1 }
        if i == 0 { return "\(Int64(n)) bytes" }
        // String(format:) without a locale always writes a full stop, as the web page does.
        return n >= 100 ? "\(Int64(n.rounded())) \(units[i])" : "\(String(format: "%.1f", n)) \(units[i])"
    }

    static func bytes(_ bytes: Int64) -> String { self.bytes(Double(bytes)) }

    /// "1.2 MB/s", "512 B/s"
    static func rate(_ bytesPerSecond: Double) -> String {
        bytesPerSecond < 1000 ? "\(Int(bytesPerSecond.rounded())) B/s" : "\(bytes(bytesPerSecond))/s"
    }

    /// How long the Mac has been up: "6d 9h", "3h 12m", "12m".
    static func duration(seconds: Double) -> String {
        let total = Int(max(0, seconds))
        let (days, hours, minutes) = (total / 86400, total / 3600 % 24, total / 60 % 60)
        if days > 0 { return "\(days)d \(hours)h" }
        if hours > 0 { return "\(hours)h \(minutes)m" }
        return "\(minutes)m"
    }

    /// How long until the next full refresh of the drives: hours and minutes ("1:05") from a minute on, then seconds ("42s").
    static func countdown(seconds: Double) -> String {
        if seconds < 60 { return "\(Int(max(0, seconds.rounded(.up))))s" }
        let minutes = Int(seconds / 60)
        return "\(minutes / 60):" + String(format: "%02d", minutes % 60)
    }

    /// How often the drives are read again, as it follows "every": "hour", "15 minutes", "90 seconds".
    static func refreshEvery(seconds: Double) -> String {
        let secs = Int(seconds.rounded())
        let (unit, size) = secs % 3600 == 0 ? ("hour", 3600) : secs % 60 == 0 ? ("minute", 60) : ("second", 1)
        let n = secs / size
        return n == 1 ? unit : "\(n) \(unit)s"
    }

    /// A percentage that is already one, as a whole number: "17%".
    static func share(_ percent: Double) -> String { "\(Int(percent.rounded()))%" }

    /// A process's memory, from `ps`'s kilobytes.
    static func memory(kb: Int) -> String {
        if kb >= 1024 * 1024 { return String(format: "%.1f GB", Double(kb) / 1024 / 1024) }
        return "\(Int((Double(kb) / 1024).rounded())) MB"
    }

    /// `ps` writes how long a process has been up as [[dd-]hh:]mm:ss.
    static func uptime(_ etime: String) -> String {
        var rest = Substring(etime)
        var days = 0
        if let dash = rest.firstIndex(of: "-") {
            guard let d = Int(rest[..<dash]) else { return etime }
            days = d
            rest = rest[rest.index(after: dash)...]
        }
        let parts = rest.split(separator: ":", omittingEmptySubsequences: false).map { Int($0) }
        guard parts.count >= 2, parts.count <= 3, !parts.contains(where: { $0 == nil }) else { return etime }
        let numbers = parts.map { $0! }
        let hours = numbers.count == 3 ? numbers[0] : 0
        let minutes = numbers[numbers.count - 2]
        let seconds = numbers[numbers.count - 1]
        if days > 0 { return "\(days)d \(hours)h" }
        if hours > 0 { return "\(hours)h \(minutes)m" }
        if minutes > 0 { return "\(minutes)m \(seconds)s" }
        return "\(seconds)s"
    }

    /// "stopped", "zombie" ... when `ps` flags something, otherwise what the state letter means.
    static func state(flags: [String], stat: String) -> String {
        if !flags.isEmpty { return flags.joined(separator: ", ") }
        switch stat.first {
        case "R": return "running"
        case "S": return "sleeping"
        case "I": return "idle"
        default: return stat
        }
    }

    /// A share of a whole, as a whole percentage.
    static func percent(_ part: Double, of whole: Double) -> String {
        guard whole > 0 else { return "0%" }
        return "\(Int((part / whole * 100).rounded()))%"
    }

    /// "823.7 GB used of 2.0 TB (41%)"
    static func used(_ used: Int64, of size: Int64) -> String {
        "\(bytes(used)) used of \(bytes(size)) (\(percent(Double(used), of: Double(size))))"
    }

    static func shellQuote(_ text: String) -> String {
        "'" + text.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }

    /// What a service with no nickname is called: the first letter of each word of its name, in capitals ("Plex Media
    /// Server" is "PMS"), or the first 3 letters of a name that is one word ("PostgreSQL" is "Pos"). A word is a run of
    /// letters and digits. The server and the dashboard work it out the same way (src/nickname.ts).
    static func defaultNickname(_ name: String) -> String {
        let words = name.components(separatedBy: CharacterSet.alphanumerics.inverted).filter { !$0.isEmpty }
        switch words.count {
        case 0: return String(name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(3))
        case 1: return String(words[0].prefix(3))
        default: return words.compactMap(\.first).map { String($0) }.joined().uppercased()
        }
    }

    /// A service id made from its name: lowercase letters and digits with single dashes, at most 40 characters.
    static func slug(_ name: String) -> String {
        var out = ""
        var pendingDash = false
        for scalar in name.lowercased().unicodeScalars {
            let isWordCharacter = (scalar >= "a" && scalar <= "z") || (scalar >= "0" && scalar <= "9")
            if isWordCharacter {
                if pendingDash && !out.isEmpty { out.append("-") }
                pendingDash = false
                out.unicodeScalars.append(scalar)
            } else {
                pendingDash = true
            }
        }
        var slug = String(out.prefix(40))
        while slug.hasSuffix("-") { slug.removeLast() }
        return slug.isEmpty ? "service" : slug
    }

    /// `base`, or `base-2`, `base-3` ... the first that no service has yet.
    static func uniqueID(_ base: String, taken: Set<String>) -> String {
        if !taken.contains(base) { return base }
        var i = 2
        while taken.contains("\(base)-\(i)") { i += 1 }
        return "\(base)-\(i)"
    }

    /// The editor's starting point for a running process (the "Monitor" button): a port check if the process is
    /// listening on one, otherwise a process check, and a guess at how to start it again.
    static func monitoringDraft(for process: ProcessRow, taken: Set<String>) -> StoredApp {
        let bundle = appBundle(in: process.command)
        let check: StoredCheck = process.ports.first.map { StoredCheck(type: .port, port: $0) }
            ?? StoredCheck(type: .process, name: process.name)
        return StoredApp(
            id: uniqueID(slug(process.name), taken: taken),
            name: process.name,
            check: check,
            process: process.ports.isEmpty ? nil : Matcher(name: process.name),
            start: bundle.map { "open -a \(shellQuote($0))" } ?? process.command
        )
    }

    /// "/Applications/Foo.app" from "/Applications/Foo.app/Contents/MacOS/Foo --flag".
    static func appBundle(in command: String) -> String? {
        guard let range = command.range(of: ".app/") else { return nil }
        return String(command[..<command.index(range.lowerBound, offsetBy: 4)])
    }
}
