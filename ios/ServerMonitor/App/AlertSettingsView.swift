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
                } footer: {
                    Text("Services set to “dashboard only” and drives that aren't tracked are left out. A disk threshold is a drive going from sunny to cloudy, or cloudy to stormy. A server can't be connected to when it stops answering, or needs you to sign in again or approve its certificate.")
                    + Text("\n\nTurn on “A server can't be connected to” only if you have set the server up to be reached remotely (such as over a VPN like Tailscale). Otherwise, every time you leave its network, it looks like it went away.")
                }

                permissionSection

                Section {
                    if alerts.backgroundRefresh != .available {
                        Label("Background App Refresh is off, so the app can only look while it's open. Turn it on in Settings → General → Background App Refresh.",
                              systemImage: "exclamationmark.triangle")
                            .foregroundStyle(Color.starting)
                        Button("Open Settings") { openSettings() }
                    }
                } footer: {
                    Text("There is no push service: the app looks at your servers itself, whenever iOS wakes it, usually every 15 minutes to a few hours. It looks less often when you rarely open the app or Low Power Mode is on, and not at all after you force-quit it, so an alert can arrive late. Servers on your home network can only be reached from there.")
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
            } footer: {
                Text("iOS asks once. Nothing can be shown until you allow it.")
            }
        default:
            EmptyView()
        }
    }

    private func openSettings() {
        if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
    }
}
