import Foundation

var failures = 0
func check(_ condition: @autoclosure () -> Bool, _ message: String) {
    if condition() { print("PASS  \(message)") } else { print("FAIL  \(message)"); failures += 1 }
}
func svc(_ status: String) -> Service { Service(id: status, name: status, status: status, detail: "", canStart: true) }

// health
check(Summary.health(of: []) == .none, "no services -> no dot")
check(Summary.health(of: [svc("online"), svc("online")]) == .ok, "all online -> ok")
check(Summary.health(of: [svc("online"), svc("offline")]) == .warning, "one offline -> warning")
check(Summary.health(of: [svc("online"), svc("starting")]) == .warning, "starting -> warning")
check(Summary.health(of: [svc("offline"), svc("unresponsive")]) == .problem, "unresponsive beats offline")
check(Summary.health(of: [svc("online"), svc("unknown")]) == .unknown, "unknown alone -> unknown")
check(Summary.health(of: [svc("offline"), svc("unknown")]) == .warning, "offline beats unknown")

// headline
check(Summary.headline(of: []) == "No services yet", "headline: empty")
check(Summary.headline(of: [svc("online"), svc("online"), svc("unresponsive")]) == "2 online · 1 unresponsive", "headline: counts in fixed order")
check(Summary.headline(of: [svc("unresponsive"), svc("online")]) == "1 online · 1 unresponsive", "headline: order independent of input")

// URL
check(Summary.dashboardURL(port: 9000).absoluteString == "https://localhost:9000", "dashboard URL uses the configured port")
check(Summary.dashboardURL(port: nil).absoluteString == "https://localhost:8443", "dashboard URL defaults to 8443")

// decoding what the control socket really sends
let json = #"{"version":"1.0.0","port":8443,"selfSigned":true,"needsSetup":true,"apps":[{"id":"a","name":"A","status":"online","detail":"1 process","canStart":false}]}"#
let decoded = try? JSONDecoder().decode(StatusResponse.self, from: Data(json.utf8))
check(decoded?.apps.first?.name == "A" && decoded?.port == 8443 && decoded?.needsSetup == true, "decodes control socket status JSON (including needsSetup)")
let older = #"{"version":"1.0.0","port":8443,"selfSigned":true,"apps":[]}"#
check((try? JSONDecoder().decode(StatusResponse.self, from: Data(older.utf8)))?.needsSetup == nil, "decodes a status without needsSetup (older server)")

// the poll rate the server asks for
let withRate = #"{"version":"1.0.0","port":8443,"selfSigned":true,"pollSeconds":10,"apps":[]}"#
check((try? JSONDecoder().decode(StatusResponse.self, from: Data(withRate.utf8)))?.pollSeconds == 10, "decodes pollSeconds")
check(decoded?.pollSeconds == nil, "decodes a status without pollSeconds (older server)")
check(Summary.pollInterval(reported: 10) == 10, "poll interval: the reported rate is used")
check(Summary.pollInterval(reported: nil) == nil, "poll interval: none reported -> keep the current one")
check(Summary.pollInterval(reported: 0) == 1 && Summary.pollInterval(reported: -5) == 1, "poll interval: never faster than every second")
check(Summary.pollInterval(reported: 99999) == 3600, "poll interval: never slower than every hour")
check(Summary.pollInterval(reported: .nan) == nil, "poll interval: nonsense is ignored")

// URLs the app opens
let setup = Summary.setupURL(port: 9000, token: "tok_en-123", username: "Mia Hall & co")
check(setup.scheme == "https" && setup.host == "localhost" && setup.port == 9000 && setup.path == "/setup", "setup URL targets https://localhost:<port>/setup")
check(setup.query == nil, "setup URL: the token is not in the query string (which would reach the server and its logs)")
check(setup.fragment == "t=tok_en-123&u=Mia%20Hall%20%26%20co" || setup.fragment == "t=tok_en-123&u=Mia Hall & co", "setup URL: token and username travel in the fragment")
check(URLComponents(url: setup, resolvingAgainstBaseURL: false)?.percentEncodedFragment == "t=tok_en-123&u=Mia%20Hall%20%26%20co", "setup URL: username is percent-encoded so & and spaces can't break the fragment")
check(Summary.setupURL(port: nil, token: "t", username: "x").port == 8443, "setup URL defaults to port 8443")
check(Summary.accountURL(port: 9000).absoluteString == "https://localhost:9000/account", "account URL")

// the one-time setup token
let t1 = Paths.setupToken
check(t1.count >= 40 && t1.range(of: "^[A-Za-z0-9_-]+$", options: .regularExpression) != nil, "setup token: long and URL-safe (\(t1.count) chars)")
check(Paths.setupToken == t1, "setup token: stable for the life of the app")
check(Paths.nodeEnvironment()["MONITOR_SETUP_TOKEN"] == (Paths.hasLogin ? nil : t1), "setup token: only handed to the server while no login exists")

// certificate trust: a certificate nobody trusted must not be reported as trusted (the positive case needs the user's
// confirmation dialog, so it can't be exercised in a test)
let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("sm-cert-\(UUID().uuidString)")
try! FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
defer { try? FileManager.default.removeItem(at: tmp) }
let gen = Process()
gen.executableURL = URL(fileURLWithPath: "/usr/bin/openssl")
gen.arguments = ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", tmp.appendingPathComponent("k.pem").path, "-out", tmp.appendingPathComponent("c.pem").path,
                 "-days", "30", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"]
gen.standardOutput = FileHandle.nullDevice; gen.standardError = FileHandle.nullDevice
try! gen.run(); gen.waitUntilExit()
check(!CertificateTrust.isTrusted(file: tmp.appendingPathComponent("c.pem")), "an untrusted self-signed certificate is reported as untrusted")
check(!CertificateTrust.isTrusted(file: tmp.appendingPathComponent("missing.pem")), "a missing certificate is reported as untrusted")
check(CertificateTrust.trust(file: tmp.appendingPathComponent("missing.pem")) != nil, "trusting a missing certificate reports an error instead of crashing")

print(failures == 0 ? "\nall Swift model tests passed" : "\n\(failures) FAILED")
exit(failures == 0 ? 0 : 1)
