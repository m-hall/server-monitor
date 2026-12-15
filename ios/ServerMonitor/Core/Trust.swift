import CryptoKit
import Foundation
import Security

// The dashboard's own certificate is one the Mac made for itself, so no certificate authority vouches for it and iOS
// refuses it. The way to use such a server safely is the way SSH does: the first time, show the certificate's
// fingerprint and let the person say whether it is the one on their Mac, then remember it, and refuse the connection
// if it ever changes. A server with a real certificate (Let's Encrypt, `tailscale cert`) needs none of this.

/// A certificate the system doesn't trust, which the person may choose to.
struct CertificateIssue: Equatable, Sendable {
    /// SHA-256 of the certificate the server showed, upper-case hex.
    var fingerprint: String
    /// The certificate the person trusted before, when the server now shows a different one.
    var replaced: String?
}

enum Fingerprint {
    static func sha256(of certificate: Data) -> String {
        SHA256.hash(data: certificate).map { String(format: "%02X", $0) }.joined()
    }

    /// "AB:CD:EF:..." (what `openssl x509 -fingerprint -sha256` prints).
    static func display(_ hex: String) -> String {
        var groups: [String] = []
        var rest = Substring(hex)
        while !rest.isEmpty {
            groups.append(String(rest.prefix(2)))
            rest = rest.dropFirst(2)
        }
        return groups.joined(separator: ":")
    }

    /// Lets a fingerprint be compared however it was written: with or without colons or spaces, in either case.
    static func normalize(_ text: String) -> String {
        text.uppercased().filter { $0.isHexDigit }
    }
}

enum TrustPolicy {
    enum Decision: Equatable { case accept, reject }

    /// A certificate the system trusts is accepted; so is the one certificate the person pinned for this server.
    /// Anything else is refused. (A server that moves to a real certificate keeps working with no pin; one whose
    /// self-signed certificate was remade is refused until the person has looked at the new fingerprint.)
    static func decide(systemTrusts: Bool, presented: String, pinned: String?) -> Decision {
        if systemTrusts { return .accept }
        if let pinned, Fingerprint.normalize(pinned) == presented { return .accept }
        return .reject
    }
}

/// Decides about the server's certificate for one connection, and keeps connections from following redirects (the
/// account form answers with one, and the answer is the answer).
final class ConnectionDelegate: NSObject, URLSessionDelegate, URLSessionTaskDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var pinned: String?
    private var refused: String?

    init(pinned: String?) {
        self.pinned = pinned.map(Fingerprint.normalize)
    }

    var pin: String? {
        get { lock.withLock { pinned } }
        set { lock.withLock { pinned = newValue.map(Fingerprint.normalize) } }
    }

    /// The fingerprint of the last certificate that was refused, so the person can be asked about it.
    func takeRefused() -> String? {
        lock.withLock {
            defer { refused = nil }
            return refused
        }
    }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust else {
            completionHandler(.performDefaultHandling, nil)
            return
        }
        let leaf = (SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first
        guard let leaf else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        let presented = Fingerprint.sha256(of: SecCertificateCopyData(leaf) as Data)
        let systemTrusts = SecTrustEvaluateWithError(trust, nil)
        switch TrustPolicy.decide(systemTrusts: systemTrusts, presented: presented, pinned: pin) {
        case .accept:
            completionHandler(.useCredential, URLCredential(trust: trust))
        case .reject:
            lock.withLock { refused = presented }
            // Let the system fail the connection its usual way, so the error says what was wrong with the certificate.
            completionHandler(.performDefaultHandling, nil)
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
