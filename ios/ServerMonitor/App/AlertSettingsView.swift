import SwiftUI

/// Which things the app notifies about, and whether iOS will let it.
struct AlertSettingsView: View {
    @Environment(AlertCenter.self) private var alerts
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        @Bindable var alerts = alerts
        NavigationStack {
            Form {
                Section {
                    Toggle("A service goes offline", isOn: $alerts.settings.serviceDown)
                    Toggle("A disk reaches a new threshold", isOn: $alerts.settings.diskThreshold)
                    Toggle("A server can't be connected to", isOn: $alerts.settings.unreachable)
                } header: {
                    Text("Notify me when")
                }

                permissionSection

                if alerts.backgroundRefresh != .available {
                    Section {
                        Label("Background App Refresh is off, so the app can only look while it's open. Turn it on in Settings → General → Background App Refresh.",
                              systemImage: "exclamationmark.triangle")
                            .foregroundStyle(Color.starting)
                        Button("Open Settings") { openSettings() }
                    }
                }
            }
            .navigationTitle("Notifications")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            // Looks again on coming back from the Settings app.
            .task(id: scenePhase) { if scenePhase == .active { await alerts.refreshPermission() } }
        }
    }

    @ViewBuilder
    private var permissionSection: some View {
        switch alerts.permission {
        case .denied:
            Section {
                Label("Notifications are turned off for this app.", systemImage: "bell.slash").foregroundStyle(Color.starting)
                Button("Open Settings") { openSettings() }
            }
        case .notDetermined:
            Section {
                Button("Allow Notifications") { Task { await alerts.requestPermission() } }
            }
        default:
            EmptyView()
        }
    }

    private func openSettings() {
        if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
    }
}
