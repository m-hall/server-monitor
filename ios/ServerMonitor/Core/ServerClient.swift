import Foundation

/// Why talking to a server failed, worded for the person using the app.
enum ServerError: Error, Equatable, LocalizedError, Sendable {
    case unreachable(String)
    case certificate(CertificateIssue)
    /// There is no saved password to sign in with.
    case signInRequired
    /// The server refused the username or password.
    case wrongLogin(String)
    /// Too many wrong passwords: the server shuts that device out for a while.
    case locked(retryAfter: Int)
    case http(status: Int, message: String)
    case badResponse

    var errorDescription: String? {
        switch self {
        case .unreachable(let message): return message
        case .certificate(let issue):
            return issue.replaced == nil
                ? "The server's certificate isn't one this device trusts yet."
                : "The server's certificate has changed since you trusted it."
        case .signInRequired: return "Sign in to continue."
        case .wrongLogin(let message): return message
        case .locked(let seconds):
            return seconds >= 120 ? "Too many attempts. Try again in \((seconds + 59) / 60) minutes." : "Too many attempts. Try again in \(max(seconds, 1)) seconds."
        case .http(_, let message): return message
        case .badResponse: return "The server's answer wasn't what this app expects. Is it a Server Monitor of the same version?"
        }
    }

    /// The server turned the request down because this account may not do that (read-only config, quitting off).
    var isForbidden: Bool {
        if case .http(let status, _) = self { return status == 403 }
        return false
    }

    var statusCode: Int? {
        if case .http(let status, _) = self { return status }
        return nil
    }
}

struct Credentials: Equatable, Sendable {
    var username: String
    var password: String
}

/// One server, signed in or able to sign in. It carries the session cookie and the CSRF token by hand rather than
/// through the system's cookie jar: every server has its own, and the session shouldn't outlive the app anyway.
actor ServerClient {
    static let cookieName = "__Host-session"

    let baseURL: URL
    private let session: URLSession
    private let delegate: ConnectionDelegate
    private let credentials: @Sendable () -> Credentials?
    private var token: String?
    private var csrf: String?
    private var loginTask: Task<LoginResponse, Error>?
    private(set) var features: Features = .readOnly

    /// `configuration` is for tests, which swap in a stand-in for the network.
    init(baseURL: URL, pinnedFingerprint: String?, credentials: @escaping @Sendable () -> Credentials?,
         configuration: URLSessionConfiguration = .ephemeral) {
        self.baseURL = baseURL
        self.credentials = credentials
        delegate = ConnectionDelegate(pinned: pinnedFingerprint)
        configuration.httpCookieAcceptPolicy = .never
        configuration.httpShouldSetCookies = false
        configuration.httpCookieStorage = nil
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = 15
        configuration.waitsForConnectivity = false
        session = URLSession(configuration: configuration, delegate: delegate, delegateQueue: nil)
    }

    deinit { session.invalidateAndCancel() }

    nonisolated func trust(fingerprint: String?) { delegate.pin = fingerprint }

    func close() {
        session.invalidateAndCancel()
    }

    /// Drops the session, so the next request signs in again (with the saved login, which may just have changed).
    func forgetSession() {
        token = nil
        csrf = nil
    }

    // MARK: Signing in

    /// Signs in with the saved credentials, or `override`. Calls made while a sign-in is under way share it.
    @discardableResult
    func signIn(_ override: Credentials? = nil) async throws -> LoginResponse {
        if let loginTask { return try await loginTask.value }
        let task = Task { try await self.login(override ?? self.credentials()) }
        loginTask = task
        defer { loginTask = nil }
        return try await task.value
    }

    private func login(_ credentials: Credentials?) async throws -> LoginResponse {
        guard let credentials else { throw ServerError.signInRequired }
        token = nil
        csrf = nil
        let (data, response) = try await transport(method: "POST", path: "/api/login", body: .json(LoginBody(username: credentials.username, password: credentials.password)))
        switch response.statusCode {
        case 200:
            guard let login = try? JSONDecoder().decode(LoginResponse.self, from: data), let cookie = Self.sessionToken(in: response) else {
                throw ServerError.badResponse
            }
            token = cookie
            csrf = login.csrf
            features = login.features
            return login
        case 401:
            throw ServerError.wrongLogin(Self.message(in: data) ?? "Invalid username or password")
        case 429:
            throw ServerError.locked(retryAfter: Int(response.value(forHTTPHeaderField: "Retry-After") ?? "") ?? 30)
        default:
            throw Self.failure(response.statusCode, data)
        }
    }

    /// Ends the session on the server, then forgets it here. A server that can't be reached has nothing to end.
    func signOut() async {
        if token != nil { _ = try? await transport(method: "POST", path: "/api/logout", body: .json(Empty()), authorize: true) }
        token = nil
        csrf = nil
    }

    var isSignedIn: Bool { token != nil }

    // MARK: Requests

    private struct LoginBody: Encodable { var username: String; var password: String }
    private struct Empty: Encodable {}

    private enum Body {
        case none
        case json(any Encodable)
        case form([String: String])
    }

    /// Sends one request with the session attached. No sign-in, no interpretation of the status.
    private func transport(method: String, path: String, body: Body = .none, authorize: Bool = false) async throws -> (Data, HTTPURLResponse) {
        guard let url = URL(string: baseURL.absoluteString + path) else { throw ServerError.badResponse }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("ServerMonitor-iOS", forHTTPHeaderField: "User-Agent")
        if authorize, let token { request.setValue("\(Self.cookieName)=\(token)", forHTTPHeaderField: "Cookie") }
        switch body {
        case .none: break
        case .json(let value):
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            if authorize, let csrf { request.setValue(csrf, forHTTPHeaderField: "X-CSRF-Token") }
            request.httpBody = try JSONEncoder().encode(value)
        case .form(let fields):
            request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
            request.httpBody = Data(Self.formEncoded(fields).utf8)
        }
        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else { throw ServerError.badResponse }
            return (data, http)
        } catch let error as URLError {
            throw map(error)
        }
    }

    /// A request that needs a session: signs in first if there isn't one, and once more if the server says the session
    /// has ended (the server restarted, or the login was changed on another device).
    private func authorized(method: String, path: String, body: Body = .none) async throws -> (Data, HTTPURLResponse) {
        if token == nil { try await signIn() }
        var result = try await transport(method: method, path: path, body: body, authorize: true)
        if result.1.statusCode == 401 {
            token = nil
            try await signIn()
            result = try await transport(method: method, path: path, body: body, authorize: true)
        }
        return result
    }

    private func call<T: Decodable>(_ method: String, _ path: String, body: (any Encodable)? = nil, as type: T.Type = T.self) async throws -> T {
        let isRead = method == "GET"
        // The server wants every change to be JSON, even when there's nothing to say.
        let payload: Body = isRead ? .none : .json(body ?? Empty())
        let (data, response) = try await authorized(method: method, path: path, body: payload)
        guard (200..<300).contains(response.statusCode) else { throw Self.failure(response.statusCode, data) }
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw ServerError.badResponse
        }
    }

    private static func segment(_ text: String) -> String {
        text.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? text
    }

    // MARK: The dashboard's data

    func me() async throws -> LoginResponse {
        let login: LoginResponse = try await call("GET", "/api/me")
        csrf = login.csrf
        features = login.features
        return login
    }

    func dashboard() async throws -> Dashboard { try await call("GET", "/api/dashboard") }
    func apps() async throws -> AppsResponse { try await call("GET", "/api/apps") }
    func config() async throws -> ConfigResponse { try await call("GET", "/api/config") }
    func processes(all: Bool) async throws -> [ProcessRow] {
        try await call("GET", "/api/processes\(all ? "?all=1" : "")", as: ProcessesResponse.self).processes
    }
    func disks() async throws -> [DiskDriveStatus] { try await diskList().disks }
    func diskList() async throws -> DisksResponse { try await call("GET", "/api/disks", as: DisksResponse.self) }

    /// The icon of the Mac app a service is, as PNG data; nil when the server has none for it (the app was removed since
    /// the last look).
    func appIcon(_ id: String) async throws -> Data? {
        let (data, response) = try await authorized(method: "GET", path: "/api/apps/\(Self.segment(id))/icon")
        if response.statusCode == 404 { return nil }
        guard (200..<300).contains(response.statusCode) else { throw Self.failure(response.statusCode, data) }
        return data
    }

    // MARK: Actions

    private struct QuitBody: Encodable { var force: Bool }
    private struct QuitProcessBody: Encodable { var force: Bool; var started: String }
    private struct AppBody: Encodable { var app: StoredApp }
    private struct PollingBody: Encodable { var polling: Polling }
    private struct DiskBody: Encodable {
        var key: String
        var limits: DiskLimits?
        var tracked: Bool
        var stormyIfDisconnected: Bool?
        var nickname: String
        var symbol: String

        // `limits: null` is how the server is told to go back to the defaults, so it must be written out.
        func encode(to encoder: Encoder) throws {
            var c = encoder.container(keyedBy: CodingKeys.self)
            try c.encode(key, forKey: .key)
            if let limits { try c.encode(limits, forKey: .limits) } else { try c.encodeNil(forKey: .limits) }
            try c.encode(tracked, forKey: .tracked)
            if let stormyIfDisconnected { try c.encode(stormyIfDisconnected, forKey: .stormyIfDisconnected) }
            try c.encode(nickname, forKey: .nickname)
            try c.encode(symbol, forKey: .symbol)
        }

        private enum CodingKeys: String, CodingKey { case key, limits, tracked, stormyIfDisconnected, nickname, symbol }
    }

    private struct InstallBody: Encodable { var version: String }

    /// Asks the server to look for a newer version now (it also looks daily by itself).
    func checkForUpdates() async throws -> UpdateStatus {
        try await call("POST", "/api/update/check", as: UpdateResponse.self).update
    }

    /// Asks the server to install `version`, which has to be the one it offered. It answers as soon as the updater has
    /// started; the server then restarts itself some moments later.
    func installUpdate(version: String) async throws -> UpdateStatus {
        try await call("POST", "/api/update/install", body: InstallBody(version: version), as: UpdateResponse.self).update
    }

    func start(_ id: String) async throws {
        _ = try await call("POST", "/api/apps/\(Self.segment(id))/start", as: Acknowledgement.self)
    }

    func quit(_ id: String, force: Bool) async throws {
        _ = try await call("POST", "/api/apps/\(Self.segment(id))/quit", body: QuitBody(force: force), as: Acknowledgement.self)
    }

    func quitProcess(pid: Int, started: String, force: Bool) async throws {
        _ = try await call("POST", "/api/processes/\(pid)/quit", body: QuitProcessBody(force: force, started: started), as: Acknowledgement.self)
    }

    func refreshDisks() async throws -> [DiskDriveStatus] { try await refreshDiskList().disks }

    func refreshDiskList() async throws -> DisksResponse {
        try await call("POST", "/api/disks/refresh", as: DisksResponse.self)
    }

    func refreshDisk(_ id: String) async throws -> DiskDriveStatus {
        try await call("POST", "/api/disks/\(Self.segment(id))/refresh", as: DiskResponse.self).disk
    }

    /// Mounts or unmounts one volume, and answers with its drive as it is afterwards (nil when the drive has gone).
    func setMounted(_ volumeID: String, mount: Bool) async throws -> DiskDriveStatus? {
        try await call("POST", "/api/disks/volumes/\(Self.segment(volumeID))/\(mount ? "mount" : "unmount")", as: VolumeResponse.self).disk
    }

    @discardableResult
    func save(_ app: StoredApp) async throws -> StoredApp {
        try await call("PUT", "/api/config/apps/\(Self.segment(app.id))", body: AppBody(app: app), as: AppResponse.self).app
    }

    func delete(appID id: String) async throws {
        _ = try await call("DELETE", "/api/config/apps/\(Self.segment(id))", as: Acknowledgement.self)
    }

    func set(polling: Polling) async throws -> Polling {
        try await call("PUT", "/api/config/polling", body: PollingBody(polling: polling), as: PollingResponse.self).polling
    }

    /// Sets a drive's limits (nil: back to the defaults), whether it is tracked, whether it stays listed and stormy when it is
    /// unplugged (nil: as it was), and its nickname and symbol (blank: back to the defaults), in one write.
    func setDisk(key: String, limits: DiskLimits?, tracked: Bool, stormyIfDisconnected: Bool? = nil, nickname: String = "", symbol: String = "") async throws {
        _ = try await call("PUT", "/api/config/disk", body: DiskBody(key: key, limits: limits, tracked: tracked, stormyIfDisconnected: stormyIfDisconnected, nickname: nickname, symbol: symbol),
                           as: DiskSettingResponse.self)
    }

    /// Changes the login from the account page's form, which answers with a redirect rather than JSON. Every other
    /// device is signed out; this one stays signed in.
    func changeLogin(_ draft: LoginChangeDraft) async throws {
        if token == nil { try await signIn() }
        if csrf == nil { _ = try await me() }
        let form = ["csrf": csrf ?? "", "username": draft.username.trimmingCharacters(in: .whitespaces), "current": draft.current,
                    "password": draft.password, "confirm": draft.confirm]
        let (data, response) = try await transport(method: "POST", path: "/account", body: .form(form), authorize: true)
        guard response.statusCode == 303, let location = response.value(forHTTPHeaderField: "Location"),
              let parts = URLComponents(string: "https://placeholder" + location) else {
            throw Self.failure(response.statusCode, data)
        }
        if parts.queryItems?.first(where: { $0.name == "ok" })?.value == "1" { return }
        if parts.path == "/" { token = nil; throw ServerError.signInRequired } // no session: the server sent us to the front page
        throw ServerError.http(status: 400, message: LoginChangeDraft.message(forCode: parts.queryItems?.first(where: { $0.name == "e" })?.value ?? ""))
    }

    // MARK: Helpers

    private static func formEncoded(_ fields: [String: String]) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        return fields.sorted { $0.key < $1.key }
            .map { "\($0.key)=\($0.value.addingPercentEncoding(withAllowedCharacters: allowed) ?? "")" }
            .joined(separator: "&")
    }

    /// The session cookie's value from a login response's `Set-Cookie` header.
    static func sessionToken(in response: HTTPURLResponse) -> String? {
        let header = response.value(forHTTPHeaderField: "Set-Cookie") ?? ""
        guard let start = header.range(of: "\(cookieName)=") else { return nil }
        let value = header[start.upperBound...].prefix { $0 != ";" && $0 != "," }
        return value.isEmpty ? nil : String(value)
    }

    static func message(in data: Data) -> String? {
        struct Body: Decodable { var error: String? }
        return (try? JSONDecoder().decode(Body.self, from: data))?.error
    }

    static func failure(_ status: Int, _ data: Data) -> ServerError {
        .http(status: status, message: message(in: data) ?? "The server answered \(status).")
    }

    /// A request that was cancelled (the screen asking for it went away) isn't a failure to report.
    private func map(_ error: URLError) -> Error {
        switch error.code {
        case .serverCertificateUntrusted, .serverCertificateHasBadDate, .serverCertificateNotYetValid, .serverCertificateHasUnknownRoot,
             .secureConnectionFailed, .clientCertificateRejected, .clientCertificateRequired:
            if let fingerprint = delegate.takeRefused() {
                return ServerError.certificate(CertificateIssue(fingerprint: fingerprint, replaced: delegate.pin))
            }
            return ServerError.unreachable("Could not make a secure connection to the server.")
        case .cannotConnectToHost:
            return ServerError.unreachable("Could not connect. Is the server running, and are the address and port right?")
        case .cannotFindHost, .dnsLookupFailed:
            return ServerError.unreachable("Could not find that host. Check the address.")
        case .timedOut:
            return ServerError.unreachable("The server didn't answer in time.")
        case .notConnectedToInternet:
            return ServerError.unreachable("No network connection. If the server is on your home network, make sure this app may use the local network (Settings → Server Monitor).")
        case .networkConnectionLost:
            return ServerError.unreachable("The connection was lost.")
        case .cancelled:
            return CancellationError()
        default:
            return ServerError.unreachable(error.localizedDescription)
        }
    }
}
