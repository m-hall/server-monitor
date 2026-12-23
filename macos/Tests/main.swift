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

// tracked drives
func disk(_ zone: String?, used: Int64? = 400, size: Int64 = 1000) -> Disk { Disk(id: "d", name: "Drive", zone: zone, usedBytes: used, sizeBytes: size) }
check(Summary.health(of: [], disks: []) == .none, "no services and no drives -> no dot")
check(Summary.health(of: [], disks: [disk("sunny")]) == .ok, "a sunny drive on its own -> ok")
check(Summary.health(of: [svc("online")], disks: [disk("sunny"), disk("sunny")]) == .ok, "sunny drives leave the services' health alone")
check(Summary.health(of: [svc("online")], disks: [disk("cloudy")]) == .warning, "a cloudy drive -> warning")
check(Summary.health(of: [svc("online")], disks: [disk("sunny"), disk("stormy")]) == .problem, "a stormy drive -> problem")
check(Summary.health(of: [svc("unresponsive")], disks: [disk("sunny")]) == .problem, "an unresponsive service is still a problem beside sunny drives")
check(Summary.health(of: [svc("offline")], disks: [disk("cloudy")]) == .warning, "offline and cloudy -> warning")
check(Summary.health(of: [svc("online")], disks: [disk(nil)]) == .unknown, "a drive whose use isn't known -> unknown")
check(Summary.health(of: [svc("offline")], disks: [disk(nil)]) == .warning, "offline beats a drive that isn't known")
check(Summary.health(of: [svc("online")], disks: [disk(nil), disk("cloudy")]) == .warning, "a cloudy drive beats one that isn't known")
check(Summary.health(of: [svc("online")]) == .ok, "health still works with no drives passed")
check(Summary.headline(of: [], disks: [disk("sunny"), disk("sunny")]) == "2 disks sunny", "headline: drives alone")
check(Summary.headline(of: [svc("online"), svc("online")], disks: [disk("stormy")]) == "2 online · 1 disk stormy", "headline: services, then drives")
check(Summary.headline(of: [svc("online")], disks: [disk("stormy"), disk("sunny"), disk(nil)]) == "1 online · 1 disk sunny · 1 disk stormy · 1 disk unknown", "headline: drives in a fixed order")
check(Summary.headline(of: [], disks: []) == "No services yet", "headline: nothing tracked")
check(Summary.diskDetail(disk("sunny", used: 400, size: 1000)).contains("40%"), "drive detail: the share used")
check(Summary.diskDetail(disk("sunny", used: 400_000_000_000, size: 1_000_000_000_000)).contains("GB") && Summary.diskDetail(disk("sunny", used: 400_000_000_000, size: 1_000_000_000_000)).contains("TB"), "drive detail: counted in GB and TB")
var unplugged = disk("stormy", used: 400, size: 1000); unplugged.disconnected = true
check(Summary.diskDetail(unplugged).hasPrefix("Disconnected;") && Summary.diskDetail(unplugged).contains("40%"), "drive detail: an unplugged drive says it was last read")
check((try? JSONDecoder().decode(Disk.self, from: Data(#"{"id":"k","name":"Backup","zone":"stormy","disconnected":true,"usedBytes":1,"sizeBytes":10}"#.utf8)))?.isDisconnected == true, "drive detail: the control socket says a drive is disconnected")
check(Summary.diskDetail(disk(nil, used: nil, size: 1_000_000_000_000)).contains("isn't known"), "drive detail: use not known")
check(Summary.diskDetail(disk("sunny", used: 5, size: 0)).contains("isn't known"), "drive detail: no size, no percentage (and no dividing by zero)")

// URL
check(Summary.dashboardURL(port: 9000).absoluteString == "https://localhost:9000", "dashboard URL uses the configured port")
check(Summary.dashboardURL(port: nil).absoluteString == "https://localhost:8443", "dashboard URL defaults to 8443")

// decoding what the control socket really sends
let json = #"{"version":"1.0.0","port":8443,"selfSigned":true,"needsSetup":true,"apps":[{"id":"a","name":"A","status":"online","detail":"1 process","canStart":false}]}"#
let decoded = try? JSONDecoder().decode(StatusResponse.self, from: Data(json.utf8))
check(decoded?.apps.first?.name == "A" && decoded?.port == 8443 && decoded?.needsSetup == true, "decodes control socket status JSON (including needsSetup)")
let older = #"{"version":"1.0.0","port":8443,"selfSigned":true,"apps":[]}"#
check((try? JSONDecoder().decode(StatusResponse.self, from: Data(older.utf8)))?.needsSetup == nil, "decodes a status without needsSetup (older server)")

// tracked drives from the control socket, which are optional so an older server still decodes
let withDisks = #"{"version":"1.0.0","port":8443,"selfSigned":true,"apps":[],"disks":[{"id":"Stick · 1000","name":"Stick","zone":"cloudy","usedBytes":900,"sizeBytes":1000},{"id":"B · 2","name":"B","zone":null,"usedBytes":null,"sizeBytes":2000000000000}]}"#
let decodedDisks = (try? JSONDecoder().decode(StatusResponse.self, from: Data(withDisks.utf8)))?.disks
check(decodedDisks?.count == 2 && decodedDisks?[0].zone == "cloudy" && decodedDisks?[0].usedBytes == 900, "decodes tracked drives")
check(decodedDisks?[1].zone == nil && decodedDisks?[1].usedBytes == nil && decodedDisks?[1].sizeBytes == 2_000_000_000_000, "decodes a drive whose use isn't known (and sizes past 32 bits)")
check(decoded?.disks == nil, "decodes a status without drives (older server)")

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

// update checks: versions
func v(_ text: String) -> AppVersion { AppVersion(text)! }
check(v("1.10.0") > v("1.9.0"), "versions compare numerically, not as text")
check(v("v2.0.0") > v("1.99.99"), "a leading v is ignored")
check(v("1.2") == v("1.2.0"), "missing parts count as zero")
check(v("1.2.0") < v("1.2.1") && !(v("1.2.1") < v("1.2.0")), "patch releases are ordered")
check(v("V1.0.0").description == "1.0.0", "versions print without the v")
check(v("1.2.0-pre-release") < v("1.2.0") && !(v("1.2.0") < v("1.2.0-pre-release")), "a pre-release is older than its release")
check(v("1.2.0-pre-release") > v("1.1.9"), "a pre-release is newer than the previous release")
check(v("1.2.0-pre-release.2") > v("1.2.0-pre-release") && v("1.2.0-pre-release.10") > v("1.2.0-pre-release.9"), "pre-releases of one version are ordered")
check(v("v1.2.0-pre-release").isPreRelease && !v("1.2.0").isPreRelease, "pre-releases are recognised")
check(v("1.2.0-pre-release.2").description == "1.2.0-pre-release.2", "a pre-release prints with its suffix")
for bad in ["", "v", "1.2.3-", "1.2.3-be ta", "1..2", "latest", "1.x", "١.٢"] { check(AppVersion(bad) == nil, "not a version: “\(bad)”") }

// update checks: GitHub's answer
func releaseJSON(tag: String, page: String = "https://github.com/o/r/releases/tag/v1.1.0", assets: String = "[]") -> Data {
    Data(#"{"tag_name":"\#(tag)","html_url":"\#(page)","draft":false,"assets":\#(assets)}"#.utf8)
}
let dmgAsset = #"[{"name":"Server-Monitor-1.1.0-arm64.dmg.sha256","browser_download_url":"https://github.com/o/r/releases/download/v1.1.0/a.sha256"},{"name":"Server-Monitor-1.1.0-arm64.dmg","browser_download_url":"https://github.com/o/r/releases/download/v1.1.0/Server-Monitor-1.1.0-arm64.dmg"}]"#
if case .success(.available(let update)) = Updates.interpret(status: 200, data: releaseJSON(tag: "v1.1.0", assets: dmgAsset), current: "1.0.0") {
    check(update.version == v("1.1.0"), "a newer release is reported")
    check(update.downloadURL.lastPathComponent == "Server-Monitor-1.1.0-arm64.dmg", "the download is the .dmg, not its checksum")
    check(update.diskImageURL?.lastPathComponent == "Server-Monitor-1.1.0-arm64.dmg", "the disk image is the .dmg")
    check(update.checksumURL?.lastPathComponent == "a.sha256", "the checksum is the .sha256 beside the image")
    check(update.canInstallAutomatically, "an image with its checksum can be installed automatically")
    check(update.releaseNotesURL.absoluteString == "https://github.com/o/r/releases/tag/v1.1.0", "release notes link is the release page")
} else { check(false, "a newer release is reported") }
if case .success(.available(let update)) = Updates.interpret(status: 200, data: releaseJSON(tag: "v1.1.0"), current: "1.0.0") {
    check(update.downloadURL == update.releaseNotesURL, "no .dmg attached: download falls back to the release page")
    check(!update.canInstallAutomatically && update.diskImageURL == nil, "no .dmg attached: nothing to install automatically")
} else { check(false, "release without assets still counts as an update") }
// pre-releases and drafts are never offered, even if GitHub were to return one as the latest
let preJSON = Data(#"{"tag_name":"v1.2.0-pre-release","html_url":"https://github.com/o/r/releases/tag/v1.2.0-pre-release","prerelease":true,"assets":[]}"#.utf8)
check(Updates.interpret(status: 200, data: preJSON, current: "1.1.0") == .success(.upToDate), "a release flagged as a pre-release is ignored")
check(Updates.interpret(status: 200, data: releaseJSON(tag: "v1.2.0-pre-release"), current: "1.1.0") == .success(.upToDate), "a pre-release tag is ignored even if not flagged")
let draftJSON = Data(#"{"tag_name":"v1.2.0","html_url":"https://github.com/o/r/releases/tag/v1.2.0","draft":true,"assets":[]}"#.utf8)
check(Updates.interpret(status: 200, data: draftJSON, current: "1.1.0") == .success(.upToDate), "a draft is ignored")
if case .success(.available(let update)) = Updates.interpret(status: 200, data: releaseJSON(tag: "v1.2.0"), current: "1.2.0-pre-release") {
    check(update.version == v("1.2.0"), "someone on a pre-release is offered its final release")
} else { check(false, "someone on a pre-release is offered its final release") }
check(Updates.interpret(status: 200, data: releaseJSON(tag: "v1.0.0"), current: "1.0.0") == .success(.upToDate), "same version is up to date")
check(Updates.interpret(status: 200, data: releaseJSON(tag: "v0.9.0"), current: "1.0.0") == .success(.upToDate), "an older release isn't offered as an update")
check(Updates.interpret(status: 404, data: Data(), current: "1.0.0") == .success(.noReleases), "404 means no releases yet")
for status in [403, 429] {
    if case .failure(let error) = Updates.interpret(status: status, data: Data(), current: "1.0.0") { check(error.message.contains("limiting"), "HTTP \(status) is explained as rate limiting") }
    else { check(false, "HTTP \(status) is a failure") }
}
if case .failure = Updates.interpret(status: 500, data: Data(), current: "1.0.0") { check(true, "HTTP 500 is a failure") } else { check(false, "HTTP 500 is a failure") }
if case .failure = Updates.interpret(status: 200, data: Data("<html>".utf8), current: "1.0.0") { check(true, "a response that isn't JSON is a failure") } else { check(false, "a response that isn't JSON is a failure") }
if case .failure = Updates.interpret(status: 200, data: releaseJSON(tag: "nightly"), current: "1.0.0") { check(true, "a release tag that isn't a version is a failure") } else { check(false, "a release tag that isn't a version is a failure") }
if case .failure = Updates.interpret(status: 200, data: releaseJSON(tag: "v1.1.0"), current: "dev") { check(true, "an unrecognised installed version is a failure") } else { check(false, "an unrecognised installed version is a failure") }
if case .failure = Updates.interpret(status: 200, data: releaseJSON(tag: "v1.1.0", page: "https://evil.example/x"), current: "1.0.0") { check(true, "a release page off GitHub is refused") } else { check(false, "a release page off GitHub is refused") }
let evilAsset = #"[{"name":"x.dmg","browser_download_url":"https://evil.example/x.dmg"}]"#
if case .success(.available(let update)) = Updates.interpret(status: 200, data: releaseJSON(tag: "v1.1.0", assets: evilAsset), current: "1.0.0") {
    check(update.downloadURL == update.releaseNotesURL, "a download link off GitHub is ignored")
} else { check(false, "a download link off GitHub is ignored") }
check(Updates.trustedURL("http://github.com/o/r") == nil, "plain http links are refused")
check(Updates.trustedURL("https://github.com.evil.example/o") == nil && Updates.trustedURL("https://notgithub.com/o") == nil, "look-alike hosts are refused")
check(Updates.trustedURL("https://objects.github.com/x") != nil && Updates.trustedURL("https://github.com/o/r") != nil, "github.com and its subdomains are accepted")
check(UpdateCheck.upToDate.update == nil && UpdateCheck.noReleases.update == nil, "only an available check carries an update")
if case .success(let found) = Updates.interpret(status: 200, data: releaseJSON(tag: "v1.1.0"), current: "1.0.0") { check(found.update?.version == v("1.1.0"), "an available check carries its update") } else { check(false, "an available check carries its update") }
let imageOnly = #"[{"name":"Server-Monitor-1.1.0-arm64.dmg","browser_download_url":"https://github.com/o/r/releases/download/v1.1.0/Server-Monitor-1.1.0-arm64.dmg"}]"#
if case .success(.available(let update)) = Updates.interpret(status: 200, data: releaseJSON(tag: "v1.1.0", assets: imageOnly), current: "1.0.0") {
    check(update.diskImageURL != nil && update.checksumURL == nil && !update.canInstallAutomatically, "an image with no checksum is only offered for download")
} else { check(false, "an image with no checksum is only offered for download") }
let otherChecksum = #"[{"name":"Server-Monitor-1.1.0-arm64.dmg","browser_download_url":"https://github.com/o/r/releases/download/v1.1.0/Server-Monitor-1.1.0-arm64.dmg"},{"name":"Other.dmg.sha256","browser_download_url":"https://github.com/o/r/releases/download/v1.1.0/Other.dmg.sha256"}]"#
if case .success(.available(let update)) = Updates.interpret(status: 200, data: releaseJSON(tag: "v1.1.0", assets: otherChecksum), current: "1.0.0") {
    check(update.checksumURL == nil, "a checksum for some other file isn't used")
} else { check(false, "a checksum for some other file isn't used") }
if case .success(.available(let update)) = Updates.interpret(status: 200, data: releaseJSON(tag: "v1.1.0", assets: dmgAsset), current: "1.0.0") {
    let args = Updates.installerArguments(script: URL(fileURLWithPath: "/A/B.app/Contents/Resources/server/bin/update-app.ts"), app: URL(fileURLWithPath: "/Applications/Server Monitor.app"),
                                          pid: 42, update: update, backupDirectory: URL(fileURLWithPath: "/S/Previous Version"))
    check(args == ["/A/B.app/Contents/Resources/server/bin/update-app.ts", "--app", "/Applications/Server Monitor.app", "--pid", "42", "--version", "1.1.0",
                   "--dmg-url", "https://github.com/o/r/releases/download/v1.1.0/Server-Monitor-1.1.0-arm64.dmg",
                   "--sha256-url", "https://github.com/o/r/releases/download/v1.1.0/a.sha256", "--backup-dir", "/S/Previous Version"], "the installer is given the app, its process, the release files and the backup folder")
} else { check(false, "the installer is given its arguments") }
check(Updates.installerFailure(inLog: "2026-01-01T00:00:00Z Downloading\nerror: The download failed (HTTP 500).\n") == "The download failed (HTTP 500).", "the installer's reason is its last error line")
check(Updates.installerFailure(inLog: "2026-01-01T00:00:00Z Downloading\n") == nil, "no error line, no reason")
check(Updates.releasesURL(repository: "o/r").absoluteString == "https://github.com/o/r/releases", "View Releases opens the releases page")
let serverEnv = Updates.serverEnvironment(repository: "o/r", app: URL(fileURLWithPath: "/Applications/Server Monitor.app"), pid: 42,
                                          backupDirectory: URL(fileURLWithPath: "/S/Previous Version"), log: URL(fileURLWithPath: "/L/update.log"))
check(serverEnv == ["MONITOR_UPDATE_REPOSITORY": "o/r", "MONITOR_APP_BUNDLE": "/Applications/Server Monitor.app", "MONITOR_APP_PID": "42",
                    "MONITOR_UPDATE_BACKUP_DIR": "/S/Previous Version", "MONITOR_UPDATE_LOG": "/L/update.log"], "the server is told where releases are and which app to replace")
check(Paths.nodeEnvironment()["MONITOR_UPDATE_REPOSITORY"] == Updates.repository, "the server only offers updates when the app does")
check(!Updates.canReplaceItself(at: URL(fileURLWithPath: "/private/var/folders/x/AppTranslocation/ABC/d/Server Monitor.app")), "a quarantine-translocated copy can't replace itself")
check(!Updates.canReplaceItself(at: URL(fileURLWithPath: "/usr/bin/ServerMonitor")), "something that isn't an .app can't replace itself")
let scratch = FileManager.default.temporaryDirectory.appendingPathComponent("sm-swift-\(UUID().uuidString)")
try? FileManager.default.createDirectory(at: scratch, withIntermediateDirectories: true)
check(Updates.canReplaceItself(at: scratch.appendingPathComponent("Server Monitor.app")), "an app in a writable folder can replace itself")
try? FileManager.default.removeItem(at: scratch)
check(!Updates.canReplaceItself(at: URL(fileURLWithPath: "/System/Applications/Server Monitor.app")), "an app in a folder we can't write to can't replace itself")
check(Updates.automaticCheckInterval == 24 * 60 * 60, "background checks repeat daily")
check(Updates.latestReleaseURL(repository: "o/r").absoluteString == "https://api.github.com/repos/o/r/releases/latest", "the latest-release endpoint")

print(failures == 0 ? "\nall Swift model tests passed" : "\n\(failures) FAILED")
exit(failures == 0 ? 0 : 1)

// the names typed for the certificate
check(CertificateNames.parse("your.domain.com") == ["your.domain.com"], "certificate names: one name")
check(CertificateNames.parse("your.domain.com, 10.0.0.5;\nnas.local  ") == ["your.domain.com", "10.0.0.5", "nas.local"], "certificate names: commas, semicolons, spaces and lines separate")
check(CertificateNames.parse("https://your.domain.com:8443/dashboard") == ["your.domain.com"], "certificate names: a pasted address is cut back to the name")
check(CertificateNames.parse("your.domain.com:8443") == ["your.domain.com"], "certificate names: a port is dropped")
check(CertificateNames.parse("fe80::1") == ["fe80::1"], "certificate names: an IPv6 address keeps its colons")
check(CertificateNames.parse("Your.domain.com your.DOMAIN.com") == ["Your.domain.com"], "certificate names: no name twice, whatever its case")
check(CertificateNames.parse("  ,; ").isEmpty && CertificateNames.parse("").isEmpty, "certificate names: nothing typed is no names")
let withNames = #"{"version":"1","port":8443,"selfSigned":true,"apps":[],"certificateNames":["your.domain.com"]}"#
check((try? JSONDecoder().decode(StatusResponse.self, from: Data(withNames.utf8)))?.certificateNames == ["your.domain.com"], "decodes certificateNames")
check((try? JSONDecoder().decode(StatusResponse.self, from: Data(older.utf8)))?.certificateNames == nil, "decodes a status without certificateNames (older server)")
