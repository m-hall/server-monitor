import SwiftUI

@main
struct ServerMonitorApp: App {
    @State private var store = ServerStore()

    var body: some Scene {
        WindowGroup {
            ServerListView()
                .environment(store)
        }
    }
}
