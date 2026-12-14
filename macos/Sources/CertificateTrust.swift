import Foundation

/// The dashboard uses a self-signed certificate it generated itself. Browsers refuse to offer saving a password on
/// a page with an untrusted certificate, so the app can ask macOS to trust *that one certificate* (only for TLS, only
/// for this user). macOS shows its own confirmation and asks for your password or Touch ID.
enum CertificateTrust {
    static var certificate: URL { Paths.appSupport.appendingPathComponent("data/tls/cert.pem") }

    @discardableResult
    private static func security(_ arguments: [String]) -> (status: Int32, output: String) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/security")
        p.arguments = arguments
        let pipe = Pipe()
        p.standardOutput = pipe
        p.standardError = pipe
        do { try p.run() } catch { return (-1, error.localizedDescription) }
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        return (p.terminationStatus, String(decoding: data, as: UTF8.self))
    }

    /// Whether macOS already trusts the certificate for TLS on `localhost` (what the browser will check).
    static func isTrusted(file: URL = certificate) -> Bool {
        guard FileManager.default.fileExists(atPath: file.path) else { return false }
        return security(["verify-cert", "-c", file.path, "-p", "ssl", "-s", "localhost", "-L"]).status == 0
    }

    /// Asks macOS to trust the certificate for TLS. Returns an error message, or nil on success.
    static func trust(file: URL = certificate) -> String? {
        guard FileManager.default.fileExists(atPath: file.path) else { return "The dashboard certificate hasn't been created yet." }
        let result = security(["add-trusted-cert", "-r", "trustRoot", "-p", "ssl", file.path])
        if result.status == 0 { return nil }
        let text = result.output.trimmingCharacters(in: .whitespacesAndNewlines)
        return text.isEmpty ? "macOS did not accept the certificate." : text
    }
}
