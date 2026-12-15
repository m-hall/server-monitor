import SwiftUI

@main
struct ServerMonitorApp: App {
    @State private var alerts: AlertCenter
    @State private var store: ServerStore

    init() {
        let alerts = AlertCenter()
        _alerts = State(initialValue: alerts)
        _store = State(initialValue: ServerStore(alerts: alerts))
        Keychain.allowBackgroundAccess()
    }

    var body: some Scene {
        let alerts = alerts, store = store
        WindowGroup {
            ServerListView()
                .environment(store)
                .environment(alerts)
        }
        // iOS wakes the app now and then, when it chooses to, to look at the servers and notify of anything that got worse.
        .backgroundTask(.appRefresh(AlertCenter.refreshTask)) {
            await alerts.lookInBackground(at: store)
        }
    }
}
