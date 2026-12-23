import Foundation

// Tests for ServerMonitor/Core. Run with ios/test.sh. The first half is pure logic. The second half talks to a real
// server (Tests/fixture-server.ts, started by test.sh) and only runs when IOS_TEST_SERVER is set.

var failures = 0
func check(_ condition: @autoclosure () -> Bool, _ message: String) {
    if condition() { print("PASS  \(message)") } else { print("FAIL  \(message)"); failures += 1 }
}
func decode<T: Decodable>(_ type: T.Type, _ json: String) -> T? { try? JSONDecoder().decode(T.self, from: Data(json.utf8)) }
func encoded<T: Encodable>(_ value: T) -> String {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    return String(decoding: (try? encoder.encode(value)) ?? Data(), as: UTF8.self)
}

func service(_ status: ServiceStatus, counts: Bool = true) -> AppStatus {
    AppStatus(id: status.rawValue, name: status.rawValue, description: "", observeOnly: !counts, status: status, detail: "", canStart: true,
              canQuit: true, processes: [], lastStart: nil, checkedAt: 0)
}
func drive(_ zone: SpaceZone?, tracked: Bool = true) -> DiskDriveStatus {
    DiskDriveStatus(id: "disk0", name: "Drive", sizeBytes: 1000, internal: true, solidState: true, protocol: "USB", key: "Drive · 1000",
                    usedBytes: zone == nil ? nil : 400, usedUnknown: 0, checkedAt: 0, volumes: [], limits: .standard, customLimits: false,
                    tracked: tracked, zone: zone, cloudyFromBytes: 800, stormyFromBytes: 950)
}

// MARK: - Wire format

let appJSON = #"""
{"id":"web","name":"Web","check":{"type":"http","url":"http://127.0.0.1:3000/health","expectStatus":200,"insecure":true},
 "process":{"name":"node"},"start":"npm start","cwd":"/srv/web","startGraceSeconds":45,"observeOnly":true}
"""#
let app = decode(StoredApp.self, appJSON)
check(app?.check.type == .http && app?.check.expectStatus == 200 && app?.check.insecure == true, "decodes a stored service's check")
check(app?.process?.name == "node" && app?.startGraceSeconds == 45 && app?.observeOnly == true, "decodes the rest of a stored service")
check(decode(StoredApp.self, #"{"id":"a","name":"A","check":{"type":"process","name":"x"},"startGraceSeconds":2.5}"#)?.startGraceSeconds == 3,
      "a fractional grace period from a hand-edited config.json still loads")
check(decode(StoredApp.self, #"{"id":"a","name":"A","check":{"type":"process","name":"x"}}"#)?.observeOnly == nil, "optional fields may be missing")
let minimal = StoredApp(id: "a", name: "A", check: StoredCheck(type: .port, port: 80))

// A drive's default nickname: the first letter of each word, or the first 3 letters of a one-word name.
check(Format.countdown(seconds: 42.2) == "43s" && Format.countdown(seconds: 0) == "0s" && Format.countdown(seconds: -5) == "0s", "a countdown under a minute is in seconds")
check(Format.countdown(seconds: 60) == "0:01" && Format.countdown(seconds: 3725) == "1:02" && Format.countdown(seconds: 3600) == "1:00", "a countdown of a minute or more is hours and minutes")
check(Format.refreshEvery(seconds: 3600) == "hour" && Format.refreshEvery(seconds: 900) == "15 minutes" && Format.refreshEvery(seconds: 90) == "90 seconds" && Format.refreshEvery(seconds: 7200) == "2 hours" && Format.refreshEvery(seconds: 60) == "minute", "the refresh rate is hours, minutes or seconds")
check(decode(DisksResponse.self, #"{"disks":[],"refreshedAt":1000000,"refreshEveryMs":3600000}"#)?.refresh?.next == Date(timeIntervalSince1970: 4600), "the disk list says when it was read and when it will be again")
check(decode(DisksResponse.self, #"{"disks":[]}"#)?.refresh == nil, "a server from before the refresh time gives none")
check(Format.defaultNickname("Plex Media Server") == "PMS", "a nickname defaults to the first letter of each word")
check(Format.defaultNickname("Web-App") == "WA" && Format.defaultNickname("  Plex   Media ") == "PM", "a word is a run of letters and digits")
check(Format.defaultNickname("PostgreSQL") == "Pos" && Format.defaultNickname("Go") == "Go", "a one-word name gives its first 3 letters")
check(Format.defaultNickname("???") == "???", "a name with no words gives its first 3 characters")
check(decode(StoredApp.self, #"{"id":"a","name":"A","nickname":"aa","check":{"type":"process","name":"x"}}"#)?.name == "A",
      "a service's nickname, from an older config.json, is ignored")
var named = ServiceDraft()
named.id = "a"; named.name = "Alpha Beta"; named.checkMatchValue = "x"
check((try? named.build())?.name == "Alpha Beta", "a service is sent by its name")

// A drive's nickname
let nickDriveJSON = #"{"id":"disk0","name":"APPLE SSD AP2048Z","sizeBytes":1000,"internal":true,"solidState":true,"protocol":"Apple Fabric","key":"k","usedBytes":400,"usedUnknown":0,"checkedAt":0,"volumes":[],"limits":{"cloudy":{"percent":80},"stormy":{"percent":95}},"customLimits":false,"tracked":true,"zone":"sunny","cloudyFromBytes":800,"stormyFromBytes":950}"#
check(decode(DiskDriveStatus.self, nickDriveJSON)?.label == "ASA", "a server from before nicknames gives a drive the default one")
check(decode(DiskDriveStatus.self, nickDriveJSON.replacingOccurrences(of: #""tracked":true,"#, with: #""tracked":true,"nickname":"ssd","customNickname":true,"#))?.label == "ssd", "a drive's label is the nickname the server sent")
check(decode(TrackedDisk.self, #"{"id":"k","name":"Backup","zone":"sunny","usedBytes":1,"sizeBytes":10}"#)?.label == "Bac", "so is a tracked drive in an older server's status")
var driveNickname = LimitsDraft(drive: drive(.sunny))
check(driveNickname.nickname == "" && (try? driveNickname.buildNickname()) == "", "a drive with no nickname chosen shows a blank one")
driveNickname.nickname = "  ssd "
check((try? driveNickname.buildNickname()) == "ssd", "a drive's nickname is trimmed")
driveNickname.nickname = String(repeating: "x", count: 21)
check((try? driveNickname.buildNickname()) == nil, "a drive's nickname over 20 characters is refused")
check(encoded(minimal) == #"{"check":{"port":80,"type":"port"},"id":"a","name":"A"}"#, "a service is sent without the fields it doesn't have")

let statusJSON = #"""
{"apps":[{"id":"a","name":"A","description":"","observeOnly":false,"status":"online","detail":"1 process","canStart":false,"canQuit":true,
 "processes":[{"pid":9,"name":"node","stat":"S","flags":[],"cpu":1.5,"rssKb":2048,"etime":"01:02","started":"Mon Dec 14 10:00:00 2026"}],
 "lastStart":{"at":1,"failed":true,"message":"exit 1"},"checkedAt":1765000000000},
 {"id":"b","name":"B","description":"","observeOnly":false,"status":"from-the-future","detail":"","canStart":true,"canQuit":false,"processes":[],"lastStart":null,"checkedAt":1}],
 "pollSeconds":5}
"""#
let statuses = decode(AppsResponse.self, statusJSON)
check(statuses?.apps.count == 2 && statuses?.apps[0].processes[0].rssKb == 2048 && statuses?.pollSeconds == 5, "decodes the service statuses")
check(statuses?.apps[0].lastStart?.failed == true && statuses?.apps[1].lastStart == nil, "decodes a last start, and a null one")
check(statuses?.apps[1].status == .unknown, "a status from a newer server shows as unknown")
check(decode(Features.self, #"{"killScope":"sometimes","canEdit":true}"#)?.killScope == .off, "a kill scope this app doesn't know is treated as off")
check(decode(Features.self, #"{"killScope":"any","canEdit":true}"#)?.updates == false, "a server from before updates existed offers none")
check(decode(Features.self, #"{"killScope":"any","canEdit":true,"updates":true}"#)?.updates == true, "a server says whether it looks for updates")

// MARK: - Updates

check(statuses?.update == nil, "a server that says nothing about updates has none")
let updateJSON = #"{"currentVersion":"1.2.2","checking":false,"checkedAt":1765000000000,"available":{"version":"1.3.0","releaseNotesUrl":"https://github.com/o/r/releases/tag/v1.3.0"},"installing":null,"canInstall":true,"installBlocked":null,"error":null,"releasesUrl":"https://github.com/o/r/releases"}"#
let offered = decode(UpdateStatus.self, updateJSON)
check(offered?.available?.version == "1.3.0" && offered?.canInstall == true && offered?.installing == nil && offered?.error == nil, "decodes an update that is on offer")
check(offered?.headline == "Update 1.3.0 available", "an update on offer is announced by its version")
check(decode(AppsResponse.self, #"{"apps":[],"update":"# + updateJSON + "}")?.update?.currentVersion == "1.2.2", "the update status comes with the service statuses")
let underway = decode(UpdateStatus.self, #"{"currentVersion":"1.2.2","checking":false,"checkedAt":null,"available":{"version":"1.3.0","releaseNotesUrl":"https://github.com/o/r/releases/tag/v1.3.0"},"installing":{"version":"1.3.0","startedAt":1765000000000},"canInstall":false,"installBlocked":null,"error":null,"releasesUrl":"https://github.com/o/r/releases"}"#)
check(underway?.installing?.version == "1.3.0" && underway?.headline == "Installing 1.3.0…", "an install under way is announced, ahead of the update itself")
let blocked = decode(UpdateStatus.self, #"{"currentVersion":"1.2.2","checking":false,"checkedAt":1,"available":{"version":"1.3.0","releaseNotesUrl":"https://github.com/o/r/releases/tag/v1.3.0"},"installing":null,"canInstall":false,"installBlocked":"Not inside the app.","error":"GitHub is limiting requests.","releasesUrl":"https://github.com/o/r/releases"}"#)
check(blocked?.canInstall == false && blocked?.installBlocked == "Not inside the app." && blocked?.error == "GitHub is limiting requests.", "decodes why an update can't be installed, and the last error")
check(decode(UpdateStatus.self, #"{"currentVersion":"1.2.2","checking":false,"checkedAt":null,"available":null,"installing":null,"canInstall":false,"installBlocked":null,"error":null,"releasesUrl":"https://github.com/o/r/releases"}"#)?.headline == nil, "nothing to announce when up to date")
check(UpdateStatus.link("https://github.com/o/r/releases") != nil && UpdateStatus.link("http://github.com/o/r") == nil && UpdateStatus.link("javascript:alert(1)") == nil && UpdateStatus.link(nil) == nil, "only https links are opened")

func status(version: String, installing: String? = nil, error: String? = nil) -> UpdateStatus {
    UpdateStatus(currentVersion: version, checking: false, checkedAt: 1, available: nil,
                 installing: installing.map { .init(version: $0, startedAt: 1) }, canInstall: false, installBlocked: nil, error: error, releasesUrl: "https://github.com/o/r/releases")
}
check(InstallProgress.evaluate(installing: "1.3.0", status: status(version: "1.2.2", installing: "1.3.0")) == .waiting, "an install is waited for while the updater works")
check(InstallProgress.evaluate(installing: "1.3.0", status: nil) == .waiting, "and while the server is away restarting")
check(InstallProgress.evaluate(installing: "1.3.0", status: status(version: "1.3.0")) == .finished(version: "1.3.0"), "it has worked when the server is back as the new version")
check(InstallProgress.evaluate(installing: "1.3.0", status: status(version: "1.2.2", error: "The download doesn't match its checksum.")) == .failed("The download doesn't match its checksum."), "it has failed when the old version stops saying it is installing, and why")
if case .failed(let message) = InstallProgress.evaluate(installing: "1.3.0", status: status(version: "1.2.2")) {
    check(message.contains("1.2.2"), "a failure with no reason says which version the server is still on")
} else { check(false, "a failure with no reason says which version the server is still on") }

let driveJSON = #"""
{"id":"disk0","name":"APPLE SSD","sizeBytes":2001111162880,"internal":true,"solidState":true,"protocol":"Apple Fabric","key":"APPLE SSD · 2001111162880",
 "usedBytes":823700000000,"usedUnknown":1,"checkedAt":1765000000000,
 "volumes":[{"id":"disk1s1","name":"Data","kind":"APFS","mounted":true,"mountPoint":"/System/Volumes/Data","sizeBytes":1990000000000,"usedBytes":800000000000,"freeBytes":1100000000000,"shared":true,"system":false},
            {"id":"disk1s3","name":"Recovery","kind":"APFS","mounted":false,"mountPoint":null,"sizeBytes":1990000000000,"usedBytes":null,"freeBytes":null,"shared":true,"system":true}],
 "limits":{"cloudy":{"percent":80},"stormy":{"bytes":1900000000000}},"customLimits":true,"tracked":true,"zone":"cloudy",
 "cloudyFromBytes":1600888930304,"stormyFromBytes":1900000000000}
"""#
let decodedDrive = decode(DiskDriveStatus.self, driveJSON)
check(decodedDrive?.volumes.allSatisfy { $0.unmountable } == true && decodedDrive?.volumes[0].canUnmount == nil, "a server from before unmounting leaves it to the app to offer it")
check(decode(DiskVolume.self, #"{"id":"disk1s1","name":"Data","kind":"APFS","mounted":true,"mountPoint":"/System/Volumes/Data","sizeBytes":1,"usedBytes":null,"freeBytes":null,"shared":true,"system":false,"canUnmount":false}"#)?.unmountable == false, "a volume macOS runs from is not offered for unmounting")
check(decodedDrive?.sizeBytes == 2_001_111_162_880 && decodedDrive?.volumes[1].usedBytes == nil && decodedDrive?.volumes[1].mountPoint == nil, "decodes a drive (sizes past 32 bits, unmounted volumes)")
check(decodedDrive?.limits.cloudy == .percent(80) && decodedDrive?.limits.stormy == .bytes(1_900_000_000_000) && decodedDrive?.zone == .cloudy, "decodes both kinds of level, and the zone")
check(encoded(DiskLimits(cloudy: .percent(70), stormy: .bytes(5))) == #"{"cloudy":{"percent":70},"stormy":{"bytes":5}}"#, "levels are sent as the server wants them")
check(decode(SpaceLevel.self, #"{"both":1}"#) == nil, "a level with neither percent nor bytes is refused")

// MARK: - Wording

check(Format.bytes(Int64(512)) == "512 bytes", "bytes: small")
check(Format.bytes(Int64(1500)) == "1.5 KB", "bytes: one decimal below 100")
check(Format.bytes(Int64(823_700_000_000)) == "824 GB", "bytes: whole numbers from 100 up (as the web page rounds)")
check(Format.bytes(Int64(2_001_111_162_880)) == "2.0 TB", "bytes: terabytes, counted in thousands")
check(Format.memory(kb: 2048) == "2 MB" && Format.memory(kb: 3 * 1024 * 1024) == "3.0 GB", "memory: MB, then GB")
check(Format.uptime("00:42") == "42s" && Format.uptime("03:07") == "3m 7s", "uptime: minutes and seconds")
check(Format.uptime("02:03:04") == "2h 3m" && Format.uptime("3-04:05:06") == "3d 4h", "uptime: hours, and days")
check(Format.uptime("garbage") == "garbage", "uptime: what can't be read is shown as it came")
check(Format.state(flags: ["stopped"], stat: "T") == "stopped" && Format.state(flags: [], stat: "S+") == "sleeping" && Format.state(flags: [], stat: "Z") == "Z", "state label")
check(Format.slug("My Web App!") == "my-web-app" && Format.slug("  ") == "service" && Format.slug(String(repeating: "a", count: 60)).count == 40, "slug")
check(Format.uniqueID("web", taken: ["web", "web-2"]) == "web-3" && Format.uniqueID("db", taken: ["web"]) == "db", "unique id")
check(Format.shellQuote("it's") == "'it'\\''s'", "shell quoting")
check(Format.appBundle(in: "/Applications/Foo Bar.app/Contents/MacOS/Foo --x") == "/Applications/Foo Bar.app" && Format.appBundle(in: "/usr/bin/node x.js") == nil, "app bundle in a command")

let running = ProcessRow(pid: 4, name: "Foo", stat: "S", flags: [], cpu: 0, rssKb: 0, etime: "00:10", started: "x", ppid: 1, user: "mia", mine: true,
                        command: "/Applications/Foo.app/Contents/MacOS/Foo", ports: [], monitoredBy: [], killable: true, protectedReason: nil)
let fromApp = Format.monitoringDraft(for: running, taken: [])
check(fromApp.check.type == .process && fromApp.check.name == "Foo" && fromApp.start == "open -a '/Applications/Foo.app'" && fromApp.process == nil, "monitor a running app: a process check, started with open -a")
var listening = running
listening.ports = [3000, 3001]
listening.command = "node server.js"
let fromServer = Format.monitoringDraft(for: listening, taken: ["foo"])
check(fromServer.check.type == .port && fromServer.check.port == 3000 && fromServer.process?.name == "Foo" && fromServer.start == "node server.js" && fromServer.id == "foo-2",
      "monitor a listening process: a port check, watching the process")

// MARK: - Dashboard

let dashboardJSON = #"""
{"system":{"hostname":"mini.local","system":"macOS 15.2","chip":"Apple M4","cores":10,"uptimeSeconds":551065,"loadAverage":[4.15,3.35,3.4],"processCount":null,
 "cpu":{"usedPercent":17.5,"userPercent":12,"systemPercent":5.5},
 "memory":{"totalBytes":68719476736,"usedBytes":32910016512,"appBytes":25647644672,"wiredBytes":5751160832,"compressedBytes":1511211008,"cachedBytes":33440055296,"swapUsedBytes":null,"swapTotalBytes":null},
 "network":{"inBytesPerSecond":1243.3,"outBytesPerSecond":817,"inTotalBytes":162818574889,"outTotalBytes":12188047221},"sampledAt":1765000000000},
 "status":{"health":"problem","headline":"1 online · 1 disk stormy","services":[{"id":"web","name":"Web","status":"online","detail":"1 process"}],
  "disks":[{"id":"Stick · 1000","name":"Stick","zone":"stormy","usedBytes":950,"sizeBytes":1000},{"id":"x","name":"X","zone":null,"usedBytes":null,"sizeBytes":5}],
  "observeOnly":2,"disksError":null},
 "pollSeconds":5,"update":null}
"""#
let dash = decode(Dashboard.self, dashboardJSON)
check(dash?.system.cores == 10 && dash?.system.memory.totalBytes == 68_719_476_736 && dash?.system.memory.swapUsedBytes == nil, "decodes the machine's numbers, and the ones it couldn't read")
check(dash?.system.processCount == nil && dash?.system.network?.inTotalBytes == 162_818_574_889 && dash?.system.loadAverage.count == 3, "decodes the network, load and a missing process count")
check(dash?.status.health == .problem && dash?.status.services.first?.status == .online && dash?.status.observeOnly == 2, "decodes what counts toward the status")
check(dash?.status.disks.map(\.zone) == [.stormy, nil] && dash?.status.disksError == nil && dash?.pollSeconds == 5, "decodes the tracked drives, one whose use isn't known")
check(decode(Dashboard.self, dashboardJSON.replacingOccurrences(of: "\"problem\"", with: "\"from-the-future\""))?.status.health == .unknown, "a health from a newer server shows as unknown")
check(decode(Dashboard.self, dashboardJSON.replacingOccurrences(of: #""network":{"inBytesPerSecond":1243.3,"outBytesPerSecond":817,"inTotalBytes":162818574889,"outTotalBytes":12188047221}"#, with: #""network":null"#))?.system.network == nil,
      "a machine whose network can't be read has none")

check(Format.rate(0) == "0 B/s" && Format.rate(999.4) == "999 B/s" && Format.rate(1243) == "1.2 KB/s" && Format.rate(52_000_000) == "52.0 MB/s", "rate: bytes, then KB/s and up")
check(Format.duration(seconds: 59) == "0m" && Format.duration(seconds: 3 * 3600 + 12 * 60) == "3h 12m" && Format.duration(seconds: 551_065) == "6d 9h", "duration: minutes, hours, days")
check(Format.share(17.5) == "18%" && Format.share(0.2) == "0%", "a percentage as a whole number")

func reading(_ at: Double, cpu: Double, down: Double = 0, up: Double = 0) -> SystemStats {
    var system = dash!.system
    system.sampledAt = at
    system.cpu.usedPercent = cpu
    system.network = SystemStats.Network(inBytesPerSecond: down, outBytesPerSecond: up, inTotalBytes: 0, outTotalBytes: 0)
    return system
}
var history = DashboardHistory()
history.add(reading(1, cpu: 10, down: 100, up: 5))
history.add(reading(1, cpu: 99))   // the same reading again: not added twice
history.add(reading(2, cpu: 20, down: 200, up: 6))
check(history.cpu == [10, 20] && history.netIn == [100, 200] && history.netOut == [5, 6], "history: one point per reading")
for i in 3...80 { history.add(reading(Double(i), cpu: Double(i))) }
check(history.cpu.count == DashboardHistory.length && history.cpu.last == 80 && history.cpu.first == 21, "history: keeps only the last readings")
var noNetwork = dash!.system
noNetwork.network = nil
noNetwork.sampledAt = 1
var quiet = DashboardHistory()
quiet.add(noNetwork)
check(quiet.netIn == [0] && quiet.netOut == [0], "history: a machine without a network reading counts as quiet")

// MARK: - Symbols and icons

let symbolStatusJSON = #"""
{"apps":[{"id":"db","name":"DB","description":"","observeOnly":false,"status":"online","detail":"","symbol":"database","icon":false,"canStart":false,"canQuit":true,"processes":[],"lastStart":null,"checkedAt":1},
 {"id":"app","name":"App","description":"","observeOnly":false,"status":"online","detail":"","symbol":null,"icon":true,"canStart":false,"canQuit":true,"processes":[],"lastStart":null,"checkedAt":1},
 {"id":"old","name":"Old","description":"","observeOnly":false,"status":"online","detail":"","canStart":false,"canQuit":true,"processes":[],"lastStart":null,"checkedAt":1}]}
"""#
let symbolApps = decode(AppsResponse.self, symbolStatusJSON)?.apps
check(symbolApps?[0].symbol == "database" && symbolApps?[0].hasAppIcon == false, "a service says which symbol it was given")
check(symbolApps?[1].symbol == nil && symbolApps?[1].hasAppIcon == true, "a service that is a Mac app says it has an icon")
check(symbolApps?[2].symbol == nil && symbolApps?[2].hasAppIcon == false, "a server from before symbols gives none")
check(decode(StoredApp.self, #"{"id":"a","name":"A","symbol":"mail","check":{"type":"process","name":"x"}}"#)?.symbol == "mail", "a stored service keeps its symbol")
check(encoded(StoredApp(id: "a", name: "A", symbol: "mail", check: StoredCheck(type: .port, port: 80))) == #"{"check":{"port":80,"type":"port"},"id":"a","name":"A","symbol":"mail"}"#, "a service is sent with its symbol")
var symbolDraft = ServiceDraft(app: StoredApp(id: "a", name: "A", symbol: "mail", check: StoredCheck(type: .process, name: "x")))
check(symbolDraft.symbol == "mail" && (try? symbolDraft.build())?.symbol == "mail", "a service's symbol goes into its editor and back out")
symbolDraft.symbol = ""
check((try? symbolDraft.build())?.symbol == nil, "Automatic is sent as no symbol, which puts back the app's own icon")

let symbolDriveJSON = nickDriveJSON.replacingOccurrences(of: #""tracked":true,"#, with: #""tracked":true,"raid":{"level":"Mirror","status":"Online","members":2},"symbol":"usb","autoSymbol":"raid","#)
let symbolDrive = decode(DiskDriveStatus.self, symbolDriveJSON)
check(symbolDrive?.symbolChoice.id == "usb" && symbolDrive?.raid?.members == 2 && symbolDrive?.raid?.level == "Mirror", "a drive says its symbol, and that it is a RAID set")
check(decode(DiskDriveStatus.self, symbolDriveJSON.replacingOccurrences(of: #""symbol":"usb""#, with: #""symbol":null"#))?.symbolChoice.id == "raid", "a drive with no symbol chosen shows the one that goes with what it is")
check(decode(DiskDriveStatus.self, nickDriveJSON)?.symbolChoice.id == "disk" && decode(DiskDriveStatus.self, nickDriveJSON)?.raid == nil, "a server from before symbols gives a drive the hard disk")
check(LimitsDraft(drive: symbolDrive!).symbol == "usb" && LimitsDraft(drive: drive(.sunny)).symbol == "", "a drive's symbol goes into its editor, and Automatic is blank")
check(Symbols.forService("nonsense") == nil && Symbols.forService(nil) == nil && Symbols.forService("mail")?.systemName == "envelope", "a symbol this app doesn't know is shown as none")
check(Symbols.forDisk("nonsense").id == "disk" && Symbols.forDisk(nil).id == "disk", "a drive symbol this app doesn't know is shown as the hard disk")

// The ids and labels are the web dashboard's (public/symbols.ts), which is what the server checks a config file against.
func webSymbols(_ source: Substring) -> [String] {
    let regex = try! NSRegularExpression(pattern: #"(?m)^  (\w+): \{\s*label: '([^']*)'"#)
    let text = String(source)
    return regex.matches(in: text, range: NSRange(text.startIndex..., in: text)).map { match in
        func part(_ i: Int) -> String { String(text[Range(match.range(at: i), in: text)!]) }
        return "\(part(1)) \(part(2))"
    }
}
if let source = try? String(contentsOfFile: FileManager.default.currentDirectoryPath + "/../public/symbols.ts", encoding: .utf8),
   let split = source.range(of: "export const DISK_SYMBOLS") {
    check(webSymbols(source[..<split.lowerBound]) == Symbols.service.map { "\($0.id) \($0.label)" }, "the service symbols are the web dashboard's, in its order")
    check(webSymbols(source[split.lowerBound...]) == Symbols.disk.map { "\($0.id) \($0.label)" }, "the drive symbols are the web dashboard's, in its order")
} else { print("SKIP  the symbols are not compared with public/symbols.ts (not found)") }

// the tiles of what counts toward the status
func statusTile(service id: String, _ status: ServiceStatus) -> StatusService { StatusService(id: id, name: id, status: status, detail: "") }
func statusTile(disk id: String, _ zone: SpaceZone?) -> TrackedDisk { TrackedDisk(id: id, name: id, nickname: id, zone: zone, usedBytes: nil, sizeBytes: 10) }
let tiled = Summary.tiles(for: StatusSummary(
    health: .problem, headline: "",
    services: [statusTile(service: "b", .online), statusTile(service: "a10", .unresponsive), statusTile(service: "a9", .unresponsive), statusTile(service: "c", .offline), statusTile(service: "u", .unknown)],
    disks: [statusTile(disk: "sunny", .sunny), statusTile(disk: "storm", .stormy), statusTile(disk: "cloud", .cloudy), statusTile(disk: "who", nil)],
    observeOnly: 0, disksError: nil))
check(tiled.map(\.label) == ["c", "storm", "a9", "a10", "cloud", "u", "who", "b", "sunny"], "tiles: the worst first, then services before drives, then by name (numbers in order)")
check(tiled.map(\.id).count == Set(tiled.map(\.id)).count, "tiles: a service and a drive with the same name are two tiles")
check(tiled.first?.state == "offline" && tiled[1].state == "stormy" && tiled.first?.detail == "", "tiles: say their state in a word")
check(decode(TrackedDisk.self, #"{"id":"k","name":"Backup","zone":"sunny","usedBytes":400,"sizeBytes":1000,"cloudyFromBytes":800,"stormyFromBytes":950}"#).map { $0.cloudyFromBytes == 800 && $0.stormyFromBytes == 950 } == true, "tiles: a drive in the status says where its zones start")
check(decode(TrackedDisk.self, #"{"id":"k","name":"Backup","zone":"sunny","usedBytes":1,"sizeBytes":10}"#)?.cloudyFromBytes == nil, "tiles: and a drive from an older server does not")
check(StatusTile(source: .drive(TrackedDisk(id: "k", name: "Backup", nickname: "bk", zone: .stormy, disconnected: true, usedBytes: 400, sizeBytes: 1000))).detail == "disconnected; 400 bytes used of 1.0 KB (40%) when it was last read", "tiles: a drive that is unplugged says it was last read")
check(decode(TrackedDisk.self, #"{"id":"k","name":"Backup","zone":"stormy","disconnected":true,"usedBytes":1,"sizeBytes":10}"#)?.isDisconnected == true, "tiles: a drive in the status says it is disconnected")
check(StatusTile(source: .drive(TrackedDisk(id: "k", name: "Backup", nickname: "bk", zone: .sunny, usedBytes: 400, sizeBytes: 1000))).detail == "400 bytes used of 1.0 KB (40%)"
      && StatusTile(source: .drive(statusTile(disk: "x", nil))).detail == "use not known", "tiles: a drive's tile says how full it is, when that is known")
check(decode(StatusService.self, #"{"id":"w","name":"W","status":"online","detail":"","ports":[3000,8080]}"#)?.portsLabel == ":3000 :8080", "tiles: a service in the status says its ports")
check(decode(StatusService.self, #"{"id":"w","name":"W","status":"online","detail":""}"#)?.portsLabel == nil
      && decode(StatusService.self, #"{"id":"w","name":"W","status":"online","detail":"","ports":[]}"#)?.portsLabel == nil, "tiles: and one without ports, or from an older server, shows none")

// MARK: - Health

check(Summary.health(services: [], disks: []) == .none, "no services: no dot")
check(Summary.health(services: [service(.online), service(.online)], disks: []) == .ok, "all online: ok")
check(Summary.health(services: [service(.online), service(.offline)], disks: []) == .warning, "one offline: warning")
check(Summary.health(services: [service(.offline), service(.unresponsive)], disks: []) == .problem, "unresponsive beats offline")
check(Summary.health(services: [service(.online), service(.unknown)], disks: []) == .unknown, "unknown alone: unknown")
check(Summary.health(services: [service(.offline, counts: false)], disks: []) == .none, "an observe-only service doesn't count")
check(Summary.health(services: [service(.online)], disks: [drive(.stormy)]) == .problem, "a stormy tracked drive is a problem")
check(Summary.health(services: [service(.online)], disks: [drive(.cloudy)]) == .warning, "a cloudy tracked drive is a warning")
check(Summary.health(services: [service(.online)], disks: [drive(.stormy, tracked: false)]) == .ok, "an untracked drive doesn't count")
check(Summary.health(services: [service(.online)], disks: [drive(nil)]) == .unknown, "a drive whose use isn't known: unknown")
check(Summary.headline(services: [], disks: []) == "No services yet", "headline: empty")
check(Summary.headline(services: [service(.online), service(.online), service(.unresponsive)], disks: []) == "2 online · 1 unresponsive", "headline: counts in a fixed order")
check(Summary.headline(services: [service(.online)], disks: [drive(.stormy), drive(.sunny)]) == "1 online · 1 disk sunny · 1 disk stormy", "headline: then the drives")
check(Summary.headline(services: [service(.offline, counts: false)], disks: []) == "Nothing counts toward the status", "headline: only observe-only services")

// MARK: - Addresses and certificates

func url(_ text: String) -> String? { try? ServerAddress.parse(text).absoluteString }
check(url("mac-mini.local") == "https://mac-mini.local:8443", "address: a bare host gets https and the default port")
check(url("  192.168.1.20:9000 ") == "https://192.168.1.20:9000", "address: a port is kept, spaces are not")
check(url("https://Nas.Example.com/dashboard?x=1") == "https://nas.example.com:8443", "address: the path and query are dropped, the host lower-cased")
check(url("https://example.com:443") == "https://example.com:443", "address: an explicit 443 is kept")
check(url("http://mac.local") == nil, "address: plain http is refused")
check(url("") == nil && url("ftp://x") == nil && url("https://") == nil && url("host:99999") == nil, "address: nonsense is refused")
check(url("[fe80::1]:8443") == "https://[fe80::1]:8443", "address: an IPv6 address")
check(ServerAddress.display(URL(string: "https://[fe80::1]:8443")!) == "[fe80::1]:8443" && ServerAddress.display(URL(string: "https://mac.local:8443")!) == "mac.local:8443", "address: as shown under a name")
let profile = ServerProfile(name: " ", url: URL(string: "https://mac.local:8443")!, username: "mia")
check(profile.displayName == "mac.local", "a server without a name is shown by its host")
check((try? JSONDecoder().decode(ServerProfile.self, from: JSONEncoder().encode(profile))) == profile, "a server profile survives being saved")

let digest = Fingerprint.sha256(of: Data("abc".utf8))
check(digest == "BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD", "fingerprint: SHA-256 as upper-case hex")
check(Fingerprint.display("AABBCC") == "AA:BB:CC", "fingerprint: shown with colons")
check(Fingerprint.normalize("aa:bb cc") == "AABBCC", "fingerprint: written any way, compared the same")
check(TrustPolicy.decide(systemTrusts: true, presented: "AA", pinned: nil) == .accept, "trust: a certificate the system trusts is accepted")
check(TrustPolicy.decide(systemTrusts: false, presented: "AA", pinned: nil) == .reject, "trust: an unknown certificate is refused")
check(TrustPolicy.decide(systemTrusts: false, presented: "AA", pinned: "aa") == .accept, "trust: the pinned certificate is accepted")
check(TrustPolicy.decide(systemTrusts: false, presented: "BB", pinned: "AA") == .reject, "trust: a different certificate than the pinned one is refused")

// MARK: - Forms

var draft = ServiceDraft()
draft.name = "My App"
draft.nameChanged(taken: [])
check(draft.id == "my-app", "service form: the id follows the name")
draft.id = "custom"
draft.idEdited = true
draft.name = "Other"
draft.nameChanged(taken: [])
check(draft.id == "custom", "service form: an id typed by hand stays")
draft.checkMatchValue = "node"
check((try? draft.build())?.check == StoredCheck(type: .process, name: "node"), "service form: a process check by name")
draft.checkMatchBy = .pattern
check((try? draft.build())?.check == StoredCheck(type: .process, pattern: "node"), "service form: a process check by command line")
draft.checkMatchValue = " "
check((try? draft.build()) == nil, "service form: a process check needs something to look for")

var portDraft = ServiceDraft()
portDraft.name = "DB"; portDraft.id = "db"; portDraft.checkType = .port; portDraft.port = "5432"; portDraft.procMatchValue = "postgres"
let portApp = try? portDraft.build()
check(portApp?.check == StoredCheck(type: .port, port: 5432) && portApp?.process == Matcher(name: "postgres") && portApp?.startGraceSeconds == 30, "service form: a port check, with a process to watch")
portDraft.port = "70000"
check((try? portDraft.build()) == nil, "service form: a port out of range")
portDraft.port = "abc"
check((try? portDraft.build()) == nil, "service form: a port that isn't a number")

var urlDraft = ServiceDraft()
urlDraft.name = "Web"; urlDraft.id = "web"; urlDraft.checkType = .http; urlDraft.url = "http://127.0.0.1:3000/health"; urlDraft.expectStatus = "204"; urlDraft.insecure = true
check((try? urlDraft.build())?.check == StoredCheck(type: .http, url: "http://127.0.0.1:3000/health", expectStatus: 204, insecure: true), "service form: a URL check")
urlDraft.url = "ftp://x"
check((try? urlDraft.build()) == nil, "service form: only http and https addresses")
urlDraft.url = "http://x"; urlDraft.expectStatus = "99"
check((try? urlDraft.build()) == nil, "service form: a status out of range")
urlDraft.expectStatus = ""; urlDraft.startGraceSeconds = "4000"
check((try? urlDraft.build()) == nil, "service form: a grace period out of range")
urlDraft.startGraceSeconds = "0"
check((try? urlDraft.build())?.startGraceSeconds == 0, "service form: a grace period of zero")

var badID = ServiceDraft()
badID.name = "X"; badID.checkMatchValue = "x"
for id in ["", "Upper", "-dash", "has space", String(repeating: "a", count: 65)] { badID.id = id; check((try? badID.build()) == nil, "service form: id \"\(id.prefix(12))\" is refused") }
badID.id = "ok_1-b"
check((try? badID.build()) != nil, "service form: a good id")
badID.name = "  "
check((try? badID.build()) == nil, "service form: a name is needed")

let roundTrip = ServiceDraft(app: app!)
check((try? roundTrip.build()) == app, "service form: an existing service survives opening and saving")
check(ServiceDraft(app: StoredApp(id: "p", name: "P", check: StoredCheck(type: .port, host: "127.0.0.1", port: 1))).host == "", "service form: the default host is left blank")

check(LevelDraft(level: .percent(80)).value == "80" && LevelDraft(level: .percent(92.5)).value == "92.5", "level: a percentage as typed")
check(LevelDraft(level: .bytes(1_800_000_000_000)).value == "1.8" && LevelDraft(level: .bytes(1_800_000_000_000)).unit == .terabytes, "level: terabytes")
check(LevelDraft(level: .bytes(250_000_000_000)).value == "250" && LevelDraft(level: .bytes(250_000_000_000)).unit == .gigabytes, "level: gigabytes")
check((try? LevelDraft(value: "1,5", unit: .terabytes).build("x")) == .bytes(1_500_000_000_000), "level: a comma for the decimal point")
check((try? LevelDraft(value: "0", unit: .percent).build("x")) == nil && (try? LevelDraft(value: "101", unit: .percent).build("x")) == nil && (try? LevelDraft(value: "", unit: .percent).build("x")) == nil, "level: percentages from above 0 to 100")
check(DiskLimits(cloudy: .percent(90), stormy: .percent(80)).orderProblem(driveBytes: 1000) != nil, "limits: stormy must be above cloudy")
check(DiskLimits(cloudy: .percent(80), stormy: .bytes(900)).orderProblem(driveBytes: 1000) == nil && DiskLimits(cloudy: .percent(80), stormy: .bytes(700)).orderProblem(driveBytes: 1000) != nil, "limits: a percentage against an amount is compared on this drive")
var limitsDraft = LimitsDraft(drive: drive(.sunny))
check((try? limitsDraft.build(driveBytes: 1000)) == .standard, "limits: the defaults, as the form shows them")
limitsDraft.stormy = LevelDraft(value: "10", unit: .percent)
check((try? limitsDraft.build(driveBytes: 1000)) == nil, "limits: the form refuses levels in the wrong order")

check((try? PollingDraft(Polling(servicesInAppSeconds: 5, servicesIdleSeconds: 3, disksSeconds: 3600)).build()) == Polling(servicesInAppSeconds: 5, servicesIdleSeconds: 3, disksSeconds: 3600), "polling: as shown")
check((try? PollingDraft(Polling(servicesInAppSeconds: 0, servicesIdleSeconds: 3, disksSeconds: 3600)).build()) == nil && (try? PollingDraft(Polling(servicesInAppSeconds: 5, servicesIdleSeconds: 4000, disksSeconds: 3600)).build()) == nil, "polling: 1 to 3600 seconds for services")
check((try? PollingDraft(Polling(servicesInAppSeconds: 5, servicesIdleSeconds: 3, disksSeconds: 86400)).build()) != nil && (try? PollingDraft(Polling(servicesInAppSeconds: 5, servicesIdleSeconds: 3, disksSeconds: 86401)).build()) == nil, "polling: up to a day for disks")
check(RateDraft(seconds: 3600) == RateDraft(value: "1", unit: .hours) && RateDraft(seconds: 120) == RateDraft(value: "2", unit: .minutes) && RateDraft(seconds: 90) == RateDraft(value: "90", unit: .seconds), "polling: shown in the biggest unit that fits")
var rates = PollingDraft(Polling(servicesInAppSeconds: 5, servicesIdleSeconds: 3, disksSeconds: 3600))
rates.servicesInApp = RateDraft(value: "2", unit: .minutes); rates.disks = RateDraft(value: "1", unit: .hours)
check((try? rates.build()) == Polling(servicesInAppSeconds: 120, servicesIdleSeconds: 3, disksSeconds: 3600), "polling: minutes and hours are counted in seconds")
rates.servicesIdle = RateDraft(value: "2", unit: .hours)
check((try? rates.build()) == nil, "polling: services are at most an hour")
rates.servicesIdle = RateDraft(value: "1", unit: .hours); rates.disks = RateDraft(value: "25", unit: .hours)
check((try? rates.build()) == nil, "polling: disks are at most a day")
var login = LoginChangeDraft(username: "mia", current: "old", password: "a-long-new-password", confirm: "a-long-new-password")
check((try? login.validate()) != nil, "login: a good change")
login.password = "short"; login.confirm = "short"
check((try? login.validate()) == nil, "login: the new password needs 12 characters")
login.password = "a-long-new-password"; login.confirm = "another-long-password"
check((try? login.validate()) == nil, "login: the two new passwords must match")
login.confirm = login.password; login.username = "  "
check((try? login.validate()) == nil, "login: a username is needed")

// MARK: - Alerts

func svc(_ id: String, _ status: ServiceStatus, counts: Bool = true) -> AppStatus {
    var s = service(status, counts: counts)
    s.id = id; s.name = id.capitalized
    return s
}
func look(_ services: [AppStatus]? = nil, _ disks: [DiskDriveStatus]? = nil, reach: Reach = .working) -> AlertSnapshot {
    AlertSnapshot(reach: reach, services: services, disks: disks)
}
var everyAlert = AlertSettings(); everyAlert.unreachable = true
func judge(_ snapshot: AlertSnapshot, after memory: AlertMemory?, _ settings: AlertSettings = everyAlert, failuresNeeded: Int = 1)
    -> (events: [AlertEvent], memory: AlertMemory) {
    AlertEvaluator.evaluate(snapshot, memory: memory, settings: settings, failuresNeeded: failuresNeeded)
}

let baseline = judge(look([svc("web", .online), svc("db", .offline)], [drive(.sunny)]), after: nil)
check(baseline.events.isEmpty, "alerts: a first look only sets the baseline, even when something is already down")
let webDown = judge(look([svc("web", .offline), svc("db", .offline)]), after: baseline.memory)
check(webDown.events.map(\.key) == ["service-web"], "alerts: a service going offline is announced; one already down isn't")
check(webDown.events.first?.message == "Web is offline.", "alerts: says which service")
check(judge(look([svc("web", .unresponsive)]), after: baseline.memory).events.first?.message == "Web isn't responding.", "alerts: an unresponsive service is down too")
check(judge(look([svc("web", .offline)]), after: webDown.memory).events.isEmpty, "alerts: a service that stays down is announced once")
let webBack = judge(look([svc("web", .online)]), after: webDown.memory)
check(webBack.events.isEmpty && judge(look([svc("web", .offline)]), after: webBack.memory).events.count == 1, "alerts: a service that recovers and fails again is announced again")
check(judge(look([svc("web", .starting)]), after: baseline.memory).events.isEmpty, "alerts: a service that is starting isn't down")
check(judge(look([svc("web", .unknown)]), after: baseline.memory).events.isEmpty
      && judge(look([svc("web", .offline)]), after: judge(look([svc("web", .unknown)]), after: baseline.memory).memory).events.count == 1,
      "alerts: a status that can't be told keeps what was known")
let observeOnlyBefore = judge(look([svc("jobs", .online, counts: false)]), after: nil)
check(judge(look([svc("jobs", .offline, counts: false)]), after: observeOnlyBefore.memory).events.isEmpty, "alerts: a service set to observe only is left out")
check(judge(look([svc("new", .offline)]), after: baseline.memory).events.isEmpty, "alerts: a service seen for the first time sets its baseline")
var noServiceAlerts = AlertSettings(); noServiceAlerts.serviceDown = false
let silenced = judge(look([svc("web", .offline)]), after: baseline.memory, noServiceAlerts)
check(silenced.events.isEmpty && silenced.memory.services["web"] == .offline, "alerts: a switched-off alert says nothing, and still remembers")
check(judge(look([svc("web", .offline)]), after: silenced.memory).events.isEmpty, "alerts: turning it on later doesn't announce what was already wrong")

let disksBase = judge(look(nil, [drive(.sunny)]), after: nil)
let cloudy = judge(look(nil, [drive(.cloudy)]), after: disksBase.memory)
check(cloudy.events.map(\.key) == ["disk-Drive · 1000"], "alerts: a drive going from sunny to cloudy is announced")
check(cloudy.events.first?.message == "Drive is filling up: 400 bytes used of 1.0 KB (40%).", "alerts: says how full the drive is")
check(judge(look(nil, [drive(.cloudy)]), after: cloudy.memory).events.isEmpty, "alerts: a drive that stays cloudy is announced once")
let stormy = judge(look(nil, [drive(.stormy)]), after: cloudy.memory)
check(stormy.events.count == 1 && stormy.events[0].message.hasPrefix("Drive is almost full"), "alerts: cloudy to stormy is a new threshold")
check(judge(look(nil, [drive(.stormy)]), after: disksBase.memory).events.count == 1, "alerts: sunny straight to stormy is announced")
let eased = judge(look(nil, [drive(.cloudy)]), after: stormy.memory)
check(eased.events.isEmpty && judge(look(nil, [drive(.stormy)]), after: eased.memory).events.count == 1, "alerts: easing off isn't announced, but getting worse again is")
check(judge(look(nil, [drive(.stormy, tracked: false)]), after: disksBase.memory).events.isEmpty, "alerts: a drive that isn't tracked is left out")
var unplugged = drive(.stormy); unplugged.disconnected = true; unplugged.stormyIfDisconnected = true
let unplugging = judge(look(nil, [unplugged]), after: disksBase.memory)
check(unplugging.events.first?.message == "Drive was disconnected.", "alerts: a tracked drive that is unplugged is announced as disconnected, not as full")
check(judge(look(nil, [unplugged]), after: unplugging.memory).events.isEmpty, "alerts: and only once")
check(decode(DiskDriveStatus.self, nickDriveJSON)?.isDisconnected == false && decode(DiskDriveStatus.self, nickDriveJSON)?.keepsWhenDisconnected == false, "a drive from an older server is connected, and isn't kept")
check(decode(DiskDriveStatus.self, nickDriveJSON.replacingOccurrences(of: #""tracked":true,"#, with: #""tracked":true,"stormyIfDisconnected":true,"disconnected":true,"#))
      .map { $0.isDisconnected && $0.keepsWhenDisconnected } == true, "a drive that is unplugged says so")
check(judge(look(nil, [drive(nil)]), after: cloudy.memory).memory.zones["Drive · 1000"] == .cloudy, "alerts: a drive whose use can't be read keeps its last zone")
var noDiskAlerts = AlertSettings(); noDiskAlerts.diskThreshold = false
check(judge(look(nil, [drive(.stormy)]), after: disksBase.memory, noDiskAlerts).events.isEmpty, "alerts: the disk alert can be switched off")

let working = judge(look([svc("web", .online)]), after: nil)
let gone = judge(look(reach: .unreachable("The server didn't answer in time.")), after: working.memory)
check(gone.events.count == 1 && gone.events[0].message == "Can't reach the server. The server didn't answer in time.", "alerts: a server that stops answering is announced")
check(judge(look(reach: .unreachable("x")), after: gone.memory).events.isEmpty, "alerts: and only once while it stays away")
check(gone.memory.services["web"] == .online, "alerts: what was known about its services is kept while it is away")
let wentDownWhileAway = judge(look([svc("web", .offline)]), after: gone.memory)
check(wentDownWhileAway.events.map(\.key) == ["service-web"], "alerts: a service that went down while the server was away is announced when it is back")
check(judge(look(reach: .unreachable("x")), after: judge(look([svc("web", .online)]), after: gone.memory).memory).events.count == 1, "alerts: a server that comes back and goes away again is announced again")
check(judge(look(reach: .unreachable("x")), after: nil).events.isEmpty, "alerts: a server that was never reached says nothing")
let blip = judge(look(reach: .unreachable("x")), after: working.memory, failuresNeeded: 3)
let blip2 = judge(look(reach: .unreachable("x")), after: blip.memory, failuresNeeded: 3)
let blip3 = judge(look(reach: .unreachable("x")), after: blip2.memory, failuresNeeded: 3)
check(blip.events.isEmpty && blip2.events.isEmpty && blip3.events.count == 1, "alerts: while the app is open, a few failed looks in a row are needed")
check(judge(look([svc("web", .online)]), after: blip2.memory, failuresNeeded: 3).memory.failures == 0, "alerts: a look that works forgets the failures")
check(judge(look(reach: .signInRequired), after: working.memory).events.first?.message == "The server needs you to sign in again.", "alerts: a refused login is announced")
check(judge(look(reach: .certificate), after: working.memory).events.first?.message == "The server's certificate needs your approval.", "alerts: a certificate that needs approval is announced")
var noConnectionAlerts = AlertSettings(); noConnectionAlerts.unreachable = false
check(judge(look(reach: .unreachable("x")), after: working.memory, noConnectionAlerts).events.isEmpty, "alerts: the connection alert can be switched off")

check(decode(AlertSettings.self, #"{"serviceDown":false}"#) == { var s = AlertSettings(); s.serviceDown = false; return s }(), "alerts: a saved setting is read, and ones it lacks take their usual value")
check(AlertSettings().serviceDown && AlertSettings().diskThreshold && !AlertSettings().unreachable, "alerts: not being able to connect is off until it is asked for")
check(judge(look(reach: .unreachable("x")), after: working.memory, AlertSettings()).events.isEmpty, "alerts: so a server going away says nothing by default")
check(AlertSettings().anyOn && { var s = AlertSettings(); s.serviceDown = false; s.diskThreshold = false; s.unreachable = false; return !s.anyOn }(), "alerts: knows when every alert is off")
let remembered = decode(AlertMemory.self, encoded(stormy.memory))
check(remembered == stormy.memory, "alerts: what is remembered survives being saved")

// MARK: - A real server

guard let fixture = ProcessInfo.processInfo.environment["IOS_TEST_SERVER"] else {
    print(failures == 0 ? "\nAll logic tests passed. (Set up by ios/test.sh: the tests against a real server were skipped.)" : "\n\(failures) FAILED")
    exit(failures == 0 ? 0 : 1)
}

struct Fixture: Decodable { var port: Int; var fingerprint: String; var username: String; var password: String }
let server = try! JSONDecoder().decode(Fixture.self, from: Data(fixture.utf8))
let base = URL(string: "https://127.0.0.1:\(server.port)")!

func connect(pin: String? = server.fingerprint, password: String = server.password) -> ServerClient {
    ServerClient(baseURL: base, pinnedFingerprint: pin, credentials: { Credentials(username: server.username, password: password) })
}

func failure<T>(_ work: () async throws -> T) async -> ServerError? {
    do { _ = try await work(); return nil } catch { return error as? ServerError }
}

// the certificate
if case .certificate(let issue)? = await failure({ try await connect(pin: nil).signIn() }) {
    check(issue.fingerprint == server.fingerprint && issue.replaced == nil, "server: an unknown self-signed certificate is refused, with its fingerprint")
} else { check(false, "server: an unknown self-signed certificate is refused, with its fingerprint") }
if case .certificate(let issue)? = await failure({ try await connect(pin: "AA" + String(repeating: "00", count: 31)).signIn() }) {
    check(issue.fingerprint == server.fingerprint && issue.replaced != nil, "server: a certificate other than the pinned one is refused, and says what was trusted")
} else { check(false, "server: a certificate other than the pinned one is refused") }

// signing in
let client = connect()
let login1 = try? await client.signIn()
check(login1?.username == server.username && login1?.features == Features(killScope: .any, canEdit: true, updates: true), "server: signs in with the pinned certificate, and learns what it may do")
if case .wrongLogin(let message)? = await failure({ try await connect(password: "not the password").signIn() }) {
    check(message.contains("Invalid"), "server: a wrong password is reported as one")
} else { check(false, "server: a wrong password is reported as one") }
let lazy = connect()
let lazyApps = try? await lazy.apps()
check(lazyApps?.apps.isEmpty == false, "server: a request signs in by itself when it has to")

// reading
let apps = try? await client.apps()
check(apps?.pollSeconds == 5 && apps?.apps.map(\.id) == ["always-on", "idle-port", "observe-only"], "server: lists the services, and says how often to ask again")
check(apps?.apps.first?.status == .online && apps?.apps[1].status == .offline && apps?.apps[1].canStart == true, "server: statuses, and what can be started")
check(apps?.apps[2].observeOnly == true, "server: a service can be observe only")
let config = try? await client.config()
check(config?.apps.count == 3 && config?.polling == .standard && config?.canEdit == true, "server: the stored services and poll rates")
let myProcesses = (try? await client.processes(all: false)) ?? []
check(!myProcesses.isEmpty && myProcesses.allSatisfy(\.mine), "server: lists my processes")
check(myProcesses.contains { $0.monitoredBy.contains("always-on") }, "server: says which processes a service watches")
let everyProcess = (try? await client.processes(all: true)) ?? []
check(everyProcess.count >= myProcesses.count && everyProcess.contains { !$0.mine && !$0.killable }, "server: lists every process, and won't let another user's be quit")
let disks = (try? await client.disks()) ?? []
check(!disks.isEmpty && disks.allSatisfy { !$0.key.isEmpty }, "server: lists the drives")

// service icons and symbols
check(apps?.apps.allSatisfy { $0.symbol == nil && !$0.hasAppIcon } == true, "server: a service that is no Mac app and has no symbol shows nothing")
var iconAnswer = "failed"
do { iconAnswer = try await client.appIcon("always-on") == nil ? "none" : "some" } catch {}
check(iconAnswer == "none", "server: a service with no icon has none to fetch")
let symbolled = StoredApp(id: "symbolled", name: "Symbolled", symbol: "database", check: StoredCheck(type: .port, port: 3))
_ = try? await client.save(symbolled)
let symbolledBack = (try? await client.apps())?.apps.first { $0.id == "symbolled" }
let symbolledStored = (try? await client.config())?.apps.first { $0.id == "symbolled" }
check(symbolledBack?.symbol == "database" && symbolledStored?.symbol == "database", "server: a service's symbol is saved")
let symbolledStatus = (try? await client.dashboard())?.status.services.first { $0.id == "symbolled" }
check(symbolledStatus?.symbol == "database" && symbolledStatus?.hasAppIcon == false, "server: and comes with the status")
try? await client.delete(appID: "symbolled")

// the dashboard tab
let dashboardNow = try? await client.dashboard()
check(dashboardNow?.system.cores ?? 0 > 0 && dashboardNow?.system.memory.totalBytes ?? 0 > 0 && dashboardNow?.system.cpu.usedPercent ?? -1 >= 0, "server: says how the machine is doing")
check(dashboardNow?.pollSeconds == 5 && dashboardNow?.update?.currentVersion == "1.0.0", "server: the dashboard says how often to ask again, and what version it is")
check(dashboardNow?.status.services.map(\.id) == ["always-on", "idle-port"] && dashboardNow?.status.observeOnly == 1, "server: only the services that count are in the status")
check(dashboardNow?.status.health == .warning && dashboardNow?.status.headline == "1 online · 1 offline", "server: the status is the worst of what counts")

// updates
check(apps?.update?.currentVersion == "1.0.0" && apps?.update?.available == nil, "server: says what version it is, and has not looked for a newer one yet")
let looked = try? await client.checkForUpdates()
check(looked?.available?.version == "99.0.0" && looked?.canInstall == true && looked?.checkedAt != nil, "server: checking finds the newer version")
check(looked?.available?.releaseNotesUrl == "https://github.com/example/server-monitor/releases/tag/v99.0.0", "server: and where its release notes are")
let afterCheck = try? await client.apps()
check(afterCheck?.update?.available?.version == "99.0.0", "server: the next refresh carries what the check found")
if case .http(let status, let message)? = await failure({ try await client.installUpdate(version: "98.0.0") }) {
    check(status == 409 && message.contains("99.0.0"), "server: refuses to install a version other than the one offered")
} else { check(false, "server: refuses to install a version other than the one offered") }
let installing = try? await client.installUpdate(version: "99.0.0")
check(installing?.installing?.version == "99.0.0" && installing?.canInstall == false, "server: installing starts, and says so")
let afterInstall = try? await client.apps()
check(afterInstall?.update?.installing?.version == "99.0.0", "server: a refresh shows the install under way")
if case .http(let status, _)? = await failure({ try await client.installUpdate(version: "99.0.0") }) { check(status == 409, "server: a second install is refused") } else { check(false, "server: a second install is refused") }

// changing services
let sleeper = StoredApp(id: "sleeper", name: "Sleeper", description: "From the tests", check: StoredCheck(type: .port, port: 1), process: Matcher(pattern: "sleep 4242"),
                        start: "sleep 4242", startGraceSeconds: 0, observeOnly: false)
let saved = try? await client.save(sleeper)
check(saved?.id == "sleeper" && saved?.process == Matcher(pattern: "sleep 4242"), "server: saves a new service")
var bad = sleeper
bad.check = StoredCheck(type: .port, port: 70000)
if case .http(let status, let message)? = await failure({ try await client.save(bad) }) {
    check(status == 400 && message.contains("port"), "server: says what is wrong with a service it won't save")
} else { check(false, "server: says what is wrong with a service it won't save") }
try? await client.start("sleeper")
var started: AppStatus?
for _ in 0..<20 {
    started = (try? await client.apps())?.apps.first { $0.id == "sleeper" }
    if started?.processes.isEmpty == false { break }
    try? await Task.sleep(for: .milliseconds(250))
}
check(started?.processes.isEmpty == false && started?.status == .unresponsive && started?.canQuit == true, "server: a started service shows its process, and can be quit")
if let pid = started?.processes.first {
    let died: Void? = try? await client.quitProcess(pid: pid.pid, started: "not when it started", force: false)
    check(died == nil, "server: refuses to quit a process whose start time doesn't match (a reused pid)")
}
try? await client.quit("sleeper", force: false)
var stopped = false
for _ in 0..<20 {
    let now = (try? await client.apps())?.apps.first { $0.id == "sleeper" }
    if now?.processes.isEmpty == true { stopped = true; break }
    try? await Task.sleep(for: .milliseconds(250))
}
check(stopped, "server: quits a service")
try? await client.delete(appID: "sleeper")
let afterDelete = try? await client.config()
check(afterDelete?.apps.contains { $0.id == "sleeper" } == false, "server: deletes a service")
if case .http(let status, _)? = await failure({ try await client.delete(appID: "sleeper") }) { check(status == 404, "server: deleting what isn't there is a 404") } else { check(false, "server: deleting what isn't there is a 404") }

// settings
let polled = try? await client.set(polling: Polling(servicesInAppSeconds: 7, servicesIdleSeconds: 9, disksSeconds: 600))
let afterPolling = try? await client.apps()
check(polled == Polling(servicesInAppSeconds: 7, servicesIdleSeconds: 9, disksSeconds: 600) && afterPolling?.pollSeconds == 7, "server: poll rates change at once")
if case .http(let status, _)? = await failure({ try await client.set(polling: Polling(servicesInAppSeconds: 0, servicesIdleSeconds: 9, disksSeconds: 600)) }) { check(status == 400, "server: refuses a poll rate of zero") } else { check(false, "server: refuses a poll rate of zero") }
_ = try? await client.set(polling: .standard)

// drives
if let first = disks.first {
    try? await client.setDisk(key: first.key, limits: DiskLimits(cloudy: .percent(50), stormy: .bytes(first.sizeBytes / 10 * 9)), tracked: true)
    let changed = (try? await client.disks())?.first { $0.key == first.key }
    check(changed?.customLimits == true && changed?.tracked == true && changed?.limits.cloudy == .percent(50), "server: a drive's limits and tracking are saved")
    if case .http(let status, let message)? = await failure({ try await client.setDisk(key: first.key, limits: DiskLimits(cloudy: .percent(90), stormy: .percent(80)), tracked: false) }) {
        check(status == 400 && message.contains("stormy"), "server: refuses limits in the wrong order")
    } else { check(false, "server: refuses limits in the wrong order") }
    try? await client.setDisk(key: first.key, limits: nil, tracked: false, nickname: "tst")
    let named = (try? await client.disks())?.first { $0.key == first.key }
    check(named?.label == "tst" && named?.customNickname == true, "server: a drive's nickname is saved")
    try? await client.setDisk(key: first.key, limits: nil, tracked: false, symbol: "usb")
    let symbolled = (try? await client.disks())?.first { $0.key == first.key }
    check(symbolled?.symbol == "usb" && symbolled?.symbolChoice.id == "usb" && symbolled?.autoSymbol != nil, "server: a drive's symbol is saved, and it says which one goes with what it is")
    if case .http(let status, _)? = await failure({ try await client.setDisk(key: first.key, limits: nil, tracked: false, symbol: "nonsense") }) {
        check(status == 400, "server: refuses a symbol it doesn't have")
    } else { check(false, "server: refuses a symbol it doesn't have") }
    try? await client.setDisk(key: first.key, limits: nil, tracked: true, stormyIfDisconnected: true)
    let kept = (try? await client.disks())?.first { $0.key == first.key }
    check(kept?.keepsWhenDisconnected == true && kept?.isDisconnected == false, "server: a drive can be set to be stormy when disconnected")
    try? await client.setDisk(key: first.key, limits: nil, tracked: false, stormyIfDisconnected: false)
    let reset = (try? await client.disks())?.first { $0.key == first.key }
    check(reset?.customLimits == false && reset?.tracked == false && reset?.limits == .standard && reset?.symbol == nil, "server: a drive goes back to the defaults")
    let again = try? await client.refreshDisk(first.id)
    check(again?.id == first.id, "server: refreshes one drive")
    if case .http(let status, _)? = await failure({ try await client.refreshDisk("disk99999") }) { check(status == 404, "server: a drive that isn't there is a 404") } else { check(false, "server: a drive that isn't there is a 404") }
    if case .http(let status, _)? = await failure({ try await client.setMounted("disk99999s1", mount: true) }) { check(status == 404, "server: a volume that isn't listed is a 404 and is left alone") } else { check(false, "server: a volume that isn't listed is a 404 and is left alone") }
    let allAgain = try? await client.refreshDisks()
    check(allAgain?.count == disks.count, "server: refreshes every drive")
}

// the login
let other = connect()
_ = try? await other.signIn()
var change = LoginChangeDraft(username: server.username, current: "wrong", password: "a-different-long-password", confirm: "a-different-long-password")
if case .http(_, let message)? = await failure({ try await client.changeLogin(change) }) {
    check(message == "The current password is incorrect.", "server: a wrong current password is refused with the account page's words")
} else { check(false, "server: a wrong current password is refused with the account page's words") }
change.current = server.password
let loginChanged: Void? = try? await client.changeLogin(change)
check(loginChanged != nil, "server: changes the login")
let stillIn = try? await client.apps()
check(stillIn?.apps.isEmpty == false, "server: the device that changed the login stays signed in")
if case .wrongLogin? = await failure({ try await other.apps() }) {
    check(true, "server: another device is signed out, and its saved password is no longer good")
} else { check(false, "server: another device is signed out, and its saved password is no longer good") }
let newLogin = try? await connect(password: "a-different-long-password").signIn()
check(newLogin?.username == server.username, "server: the new password works")

await client.signOut()
let signedIn = await client.isSignedIn
check(signedIn == false, "server: signs out")

print(failures == 0 ? "\nAll tests passed." : "\n\(failures) FAILED")
exit(failures == 0 ? 0 : 1)
