import AppKit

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

// login validation
check(Summary.validateLogin(username: "mia", password: "long-enough-pw", confirmation: "long-enough-pw") == nil, "valid login accepted")
check(Summary.validateLogin(username: "  ", password: "long-enough-pw", confirmation: "long-enough-pw") != nil, "blank username rejected")
check(Summary.validateLogin(username: "mia", password: "short", confirmation: "short") != nil, "short password rejected")
check(Summary.validateLogin(username: "mia", password: "long-enough-pw", confirmation: "long-enough-px") != nil, "mismatch rejected")
check(Summary.validateLogin(username: "mia", password: "long-enough\npw", confirmation: "long-enough\npw") != nil, "newline in password rejected")
check(Summary.validateLogin(username: "mi\na", password: "long-enough-pw", confirmation: "long-enough-pw") != nil, "newline in username rejected")

// decoding what the control socket really sends
let json = #"{"version":"1.0.0","port":8443,"selfSigned":true,"apps":[{"id":"a","name":"A","status":"online","detail":"1 process","canStart":false}]}"#
let decoded = try? JSONDecoder().decode(StatusResponse.self, from: Data(json.utf8))
check(decoded?.apps.first?.name == "A" && decoded?.port == 8443, "decodes control socket status JSON")

// main menu: without an Edit menu, paste/copy/cut/select-all silently fail in a menu-bar-only app's dialogs
let edit = MainMenu.make().items.compactMap(\.submenu).first { $0.title == "Edit" }
func binding(_ key: String, shift: Bool = false) -> String? {
    edit?.items.first { $0.keyEquivalent == key && $0.keyEquivalentModifierMask == (shift ? [.command, .shift] : .command) }
        .map { NSStringFromSelector($0.action!) }
}
check(edit != nil, "main menu has an Edit menu")
check(binding("v") == "paste:", "Cmd+V is wired to paste:")
check(binding("c") == "copy:", "Cmd+C is wired to copy:")
check(binding("x") == "cut:", "Cmd+X is wired to cut:")
check(binding("a") == "selectAll:", "Cmd+A is wired to selectAll:")
check(binding("z") == "undo:", "Cmd+Z is wired to undo:")
check(binding("z", shift: true) == "redo:", "Cmd+Shift+Z is wired to redo:")
check(edit?.items.allSatisfy { $0.isSeparatorItem || $0.target == nil } == true, "Edit items target the first responder (so they act on whichever field is focused)")

print(failures == 0 ? "\nall Swift model tests passed" : "\n\(failures) FAILED")
exit(failures == 0 ? 0 : 1)
