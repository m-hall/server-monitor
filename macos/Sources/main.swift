import AppKit

// Command-line helpers used by macos/reset.sh. They print and exit before any UI or server starts.
if CommandLine.arguments.contains("--login-item-status") {
    print(LoginItem.statusName)
    exit(0)
}
if CommandLine.arguments.contains("--unregister-login-item") {
    let before = LoginItem.statusName
    do { try LoginItem.setEnabled(false) } catch {
        print("could not turn off Open at Login: \(error.localizedDescription)")
        exit(1)
    }
    print("\(before) -> \(LoginItem.statusName)")
    exit(0)
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.run()
