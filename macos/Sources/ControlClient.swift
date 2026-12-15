import Foundation
import Darwin

enum ControlError: LocalizedError {
    case failed(String)
    var errorDescription: String? {
        switch self { case .failed(let message): return message }
    }
}

/// Minimal HTTP/1.0 client for the server's local control socket. URLSession can't talk to unix sockets,
/// and the protocol here is small enough that plain POSIX calls are simpler than pulling in a framework.
/// Blocking: call from a background queue.
enum ControlClient {
    static func request(method: String, path: String, socketPath: String, body: Data? = nil, timeout: Int = 3) throws -> (status: Int, body: Data) {
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw ControlError.failed("socket: \(String(cString: strerror(errno)))") }
        defer { close(fd) }

        var tv = timeval(tv_sec: timeout, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        var noSigPipe: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let pathBytes = Array(socketPath.utf8CString) // includes the trailing NUL
        guard pathBytes.count <= MemoryLayout.size(ofValue: addr.sun_path) else {
            throw ControlError.failed("socket path too long")
        }
        withUnsafeMutableBytes(of: &addr.sun_path) { raw in
            for (i, byte) in pathBytes.enumerated() { raw[i] = UInt8(bitPattern: byte) }
        }
        addr.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)

        let connected = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard connected == 0 else { throw ControlError.failed("connect: \(String(cString: strerror(errno)))") }

        let payload = body ?? Data()
        let type = body == nil ? "" : "Content-Type: application/json\r\n"
        let request = Array("\(method) \(path) HTTP/1.0\r\nHost: localhost\r\n\(type)Content-Length: \(payload.count)\r\n\r\n".utf8) + payload
        var sent = 0
        while sent < request.count {
            let n = request[sent...].withUnsafeBytes { write(fd, $0.baseAddress, $0.count) }
            guard n > 0 else { throw ControlError.failed("write: \(String(cString: strerror(errno)))") }
            sent += n
        }

        var response = Data()
        var buffer = [UInt8](repeating: 0, count: 16 * 1024)
        while true {
            let n = read(fd, &buffer, buffer.count)
            if n == 0 { break }
            guard n > 0 else { throw ControlError.failed("read: \(String(cString: strerror(errno)))") }
            response.append(buffer, count: n)
        }
        return try parse(response)
    }

    static func parse(_ response: Data) throws -> (status: Int, body: Data) {
        let separator = Data("\r\n\r\n".utf8)
        guard let split = response.range(of: separator) else { throw ControlError.failed("malformed response") }
        let head = String(decoding: response[..<split.lowerBound], as: UTF8.self)
        let parts = head.split(separator: " ", maxSplits: 2, omittingEmptySubsequences: true)
        guard parts.count >= 2, let status = Int(parts[1]) else { throw ControlError.failed("malformed status line") }
        return (status, response[split.upperBound...])
    }

    static func status(socketPath: String) throws -> StatusResponse {
        let (code, body) = try request(method: "GET", path: "/status", socketPath: socketPath)
        guard code == 200 else { throw ControlError.failed("status returned HTTP \(code)") }
        return try JSONDecoder().decode(StatusResponse.self, from: body)
    }

    /// Returns nil on success, otherwise a message to show the user.
    static func start(serviceID: String, socketPath: String) -> String? {
        do {
            let (code, body) = try request(method: "POST", path: "/apps/\(serviceID)/start", socketPath: socketPath)
            if code == 202 { return nil }
            let message = (try? JSONSerialization.jsonObject(with: body) as? [String: Any])?["error"] as? String
            return message ?? "The server answered HTTP \(code)."
        } catch {
            return error.localizedDescription
        }
    }

    /// Asks the server to make its certificate for these names (host names or IP addresses) the next time it starts.
    /// Returns nil on success, otherwise a message to show the user.
    static func setCertificateNames(_ names: [String], socketPath: String) -> String? {
        do {
            let body = try JSONSerialization.data(withJSONObject: ["names": names])
            let (code, answer) = try request(method: "POST", path: "/certificate-names", socketPath: socketPath, body: body)
            if code == 200 { return nil }
            let message = (try? JSONSerialization.jsonObject(with: answer) as? [String: Any])?["error"] as? String
            return message ?? "The server answered HTTP \(code)."
        } catch {
            return error.localizedDescription
        }
    }
}
