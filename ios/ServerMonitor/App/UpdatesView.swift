import SwiftUI

/// The version this server is running, whether there is a newer one, and the buttons to look again and to install it.
/// Installing replaces the Server Monitor app on the Mac the server runs on, and restarts it.
struct UpdatesView: View {
    let model: ServerModel
    @Environment(\.dismiss) private var dismiss
    @State private var confirming = false

    var body: some View {
        NavigationStack {
            Form {
                if let update = model.update {
                    versionSection(update)
                    actionsSection(update)
                    outcomeSection(update)
                } else {
                    Section {
                        Text(model.canCheckForUpdates ? "Not checked yet." : "This server doesn't look for updates. It may be an older version of Server Monitor, or not running inside the Mac app.")
                            .foregroundStyle(.secondary)
                    }
                    if model.canCheckForUpdates { Section { checkButton } }
                }
            }
            .navigationTitle("Updates")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
            .confirmationDialog(
                "Install \(model.update?.available?.version ?? "the update")?",
                isPresented: $confirming,
                titleVisibility: .visible
            ) {
                Button("Install and Restart") { Task { await model.installUpdate() } }
            } message: {
                Text("\(model.profile.displayName) downloads and checks the new version, then restarts. It is unavailable for a few moments. The services it monitors are not touched.")
            }
        }
    }

    private var checking: Bool { model.busy.contains("update-check") }
    private var installing: Bool { model.installingVersion != nil || model.update?.installing != nil || model.busy.contains("update-install") }

    private func versionSection(_ update: UpdateStatus) -> some View {
        Section {
            LabeledContent("Installed", value: update.currentVersion)
            if let installing = update.installing {
                HStack(spacing: 10) {
                    ProgressView()
                    Text("Installing \(installing.version)…")
                }
            } else if let available = update.available {
                LabeledContent("Available", value: available.version)
                if let url = UpdateStatus.link(available.releaseNotesUrl) { Link("Release Notes", destination: url) }
            } else if update.checking || checking {
                HStack(spacing: 10) { ProgressView(); Text("Checking…") }
            } else if let checkedAt = update.checkedAt {
                Label("Up to date", systemImage: "checkmark.circle").foregroundStyle(Color.online)
                LabeledContent("Last checked", value: Date(timeIntervalSince1970: checkedAt / 1000).formatted(date: .abbreviated, time: .shortened))
            } else {
                Text("Not checked yet.").foregroundStyle(.secondary)
            }
        } header: {
            Text(model.profile.displayName)
        } footer: {
            if update.installing != nil || model.installingVersion != nil {
                Text("The new version is downloaded and checked first. Then Server Monitor quits and starts again on that Mac, so this server is unreachable for a few moments. This screen follows it until it's back.")
            } else if update.available != nil {
                Text(update.canInstall
                     ? "Installing checks the download against the checksum and signature published with the release, replaces the app and starts it again. Settings and logins are kept, and the old version is moved to the Trash once the new one is running."
                     : (update.installBlocked ?? ""))
            }
        }
    }

    @ViewBuilder
    private func actionsSection(_ update: UpdateStatus) -> some View {
        Section {
            if let available = update.available, update.canInstall, !installing {
                Button("Install \(available.version) and Restart") { confirming = true }
                    .bold()
            }
            checkButton
            if let url = UpdateStatus.link(update.releasesUrl) { Link("All Releases", destination: url) }
        }
    }

    private var checkButton: some View {
        Button {
            Task { await model.checkForUpdates() }
        } label: {
            HStack {
                Text("Check for Updates")
                if checking { Spacer(); ProgressView() }
            }
        }
        .disabled(checking || installing)
    }

    @ViewBuilder
    private func outcomeSection(_ update: UpdateStatus) -> some View {
        let outcome = model.installOutcome
        let finished: String? = { if case .finished(let version) = outcome { return version } else { return nil } }()
        let failure: String? = { if case .failed(let message) = outcome { return message } else { return nil } }()
        if finished != nil || failure != nil || update.error != nil || model.updateProblem != nil {
            Section {
                if let finished { Label("Updated to \(finished)", systemImage: "checkmark.circle.fill").foregroundStyle(Color.online) }
                FormError(message: failure)
                FormError(message: model.updateProblem)
                FormError(message: update.installing == nil && failure == nil ? update.error : nil)
            }
        }
    }
}
