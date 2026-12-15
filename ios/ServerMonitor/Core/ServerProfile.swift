import Foundation

/// A server this app connects to. The password is not part of it: that lives in the Keychain, under `id`.
struct ServerProfile: Codable, Equatable, Identifiable, Sendable {
    var id: UUID
    var name: String
    var url: URL
    var username: String
    /// The SHA-256 of the one certificate the user chose to trust for this server (upper-case hex), for servers whose
    /// certificate no certificate authority vouches for, such as the one the Mac app makes itself.
    var pinnedFingerprint: String?

    init(id: UUID = UUID(), name: String, url: URL, username: String, pinnedFingerprint: String? = nil) {
        self.id = id
        self.name = name
        self.url = url
        self.username = username
        self.pinnedFingerprint = pinnedFingerprint
    }

    /// "host:port", as it's shown under the name.
    var address: String { ServerAddress.display(url) }

    /// The name it was given, or its address.
    var displayName: String {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? (url.host ?? address) : trimmed
    }
}

enum ServerAddress {
    /// The port the server listens on unless it's told otherwise (`server.port` in config.json).
    static let defaultPort = 8443

    /// What was typed ("mac.local", "192.168.1.20:9000", "https://nas.example.com:8443/") as the address the app will
    /// talk to: HTTPS, a host, a port, and nothing after it.
    static func parse(_ text: String) throws -> URL {
        var input = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if input.isEmpty { throw ValidationError("Enter the server's address.") }
        if let schemeEnd = input.range(of: "://") {
            let scheme = input[..<schemeEnd.lowerBound].lowercased()
            if scheme == "http" { throw ValidationError("Server Monitor only uses HTTPS. Use https:// or leave the scheme out.") }
            if scheme != "https" { throw ValidationError("That doesn't look like a server address.") }
        } else {
            input = "https://" + input
        }
        guard let parsed = URLComponents(string: input), let host = parsed.host, !host.isEmpty else {
            throw ValidationError("That doesn't look like a server address.")
        }
        if let port = parsed.port, !(1...65535).contains(port) { throw ValidationError("The port must be from 1 to 65535.") }
        var out = URLComponents()
        out.scheme = "https"
        out.host = host.lowercased()
        out.port = parsed.port ?? defaultPort
        guard let url = out.url else { throw ValidationError("That doesn't look like a server address.") }
        return url
    }

    /// "mac.local:8443", or "[fe80::1]:8443" for an IPv6 address.
    static func display(_ url: URL) -> String {
        guard let host = url.host else { return url.absoluteString }
        let shown = host.contains(":") ? "[\(host)]" : host
        guard let port = url.port else { return shown }
        return "\(shown):\(port)"
    }
}
