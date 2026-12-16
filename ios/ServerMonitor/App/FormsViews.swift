import SwiftUI

/// A drive's limits: where it turns cloudy and stormy, and whether the server counts it in its status.
struct LimitsView: View {
    let model: ServerModel
    let drive: DiskDriveStatus
    @Environment(\.dismiss) private var dismiss
    @State private var draft: LimitsDraft
    @State private var error: String?
    @State private var saving = false

    init(model: ServerModel, drive: DiskDriveStatus) {
        self.model = model
        self.drive = drive
        _draft = State(initialValue: LimitsDraft(drive: drive))
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text(drive.usedBytes.map { "\(Format.bytes($0)) used of \(Format.bytes(drive.sizeBytes)). \(drive.customLimits ? "" : "These are the defaults.")" }
                         ?? "\(Format.bytes(drive.sizeBytes)) drive. \(drive.customLimits ? "" : "These are the defaults.")")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                Section {
                    TextField("Nickname", text: $draft.nickname, prompt: Text(Format.defaultNickname(drive.name))).literalInput()
                } footer: {
                    Text("The nickname is shown on the drive's card and on the Dashboard tab. Left blank, it is the first letter of each word of the name (or the first 3 letters, if the name is one word).")
                }
                level("☁️ Cloudy from", $draft.cloudy)
                level("⛈️ Stormy from", $draft.stormy)
                Section {
                    EmptyView()
                } footer: {
                    Text("Below the cloudy level the drive is ☀️ sunny. Each level is either a share of the drive or an amount of used space (GB and TB are 1000-based, as Finder counts them).")
                }
                Section {
                    Toggle("Count this drive in the server's status", isOn: $draft.tracked)
                } footer: {
                    Text("On: the drive is listed in the Mac's menu bar menu with its zone, and its zone is part of the colour of its icon and of this server's dot in the list (cloudy turns it orange, stormy red). The server only knows what its disk list last read, which it remembers for an hour unless you refresh the drive.")
                }
                if let error { Section { FormError(message: error) } }
                if drive.customLimits {
                    Section { Button("Use the Defaults") { Task { await save(reset: true) } } }
                }
            }
            .navigationTitle("Drive settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if saving { ProgressView() } else { Button("Save") { Task { await save(reset: false) } } }
                }
            }
            .disabled(saving)
        }
    }

    private func level(_ title: String, _ level: Binding<LevelDraft>) -> some View {
        Section(title) {
            HStack {
                TextField("Level", text: level.value).keyboardType(.decimalPad)
                Picker("Unit", selection: level.unit) {
                    ForEach(LevelDraft.Unit.allCases, id: \.self) { Text($0.label).tag($0) }
                }
                .labelsHidden()
            }
        }
    }

    private func save(reset: Bool) async {
        error = nil
        saving = true
        defer { saving = false }
        do {
            let limits = reset ? nil : try draft.build(driveBytes: drive.sizeBytes)
            try await model.saveDisk(drive, limits: limits, tracked: draft.tracked, nickname: try draft.buildNickname())
            dismiss()
        } catch {
            self.error = error.localizedDescription
        }
    }
}

/// How often the dashboard and the Mac's menu bar ask for fresh statuses.
struct PollingView: View {
    let model: ServerModel
    @Environment(\.dismiss) private var dismiss
    @State private var draft: PollingDraft
    @State private var error: String?
    @State private var saving = false

    init(model: ServerModel) {
        self.model = model
        _draft = State(initialValue: PollingDraft(model.polling))
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Dashboard", text: $draft.dashboardSeconds).keyboardType(.numberPad)
                } header: {
                    Text("Dashboard (seconds)")
                } footer: {
                    Text("How often a dashboard refreshes while it's open, here included. Services that don't count toward the status are only checked at this rate, and only then.")
                }
                Section {
                    TextField("Menu bar", text: $draft.menuBarSeconds).keyboardType(.numberPad)
                } header: {
                    Text("Menu bar (seconds)")
                } footer: {
                    Text("How often the Mac's menu bar app checks the services that count toward its status. It does this the whole time the app is running, so a lower number means more background work.")
                }
                if let error { Section { FormError(message: error) } }
            }
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if saving { ProgressView() } else { Button("Save") { Task { await save() } } }
                }
            }
            .disabled(saving)
        }
    }

    private func save() async {
        error = nil
        saving = true
        defer { saving = false }
        do {
            try await model.savePolling(try draft.build())
            dismiss()
        } catch {
            self.error = error.localizedDescription
        }
    }
}

/// Changes the one login the server has (the web page's Account page). Every other device is signed out.
struct AccountView: View {
    let model: ServerModel
    @Environment(ServerStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var draft = LoginChangeDraft()
    @State private var error: String?
    @State private var saving = false
    @State private var done = false

    var body: some View {
        NavigationStack {
            Form {
                if done {
                    Section {
                        Label("Login changed", systemImage: "checkmark.circle.fill").foregroundStyle(Color.online)
                    } footer: {
                        Text("Your new password is active, and saved on this device. Other devices have been signed out.")
                    }
                } else {
                    Section {
                        TextField("Username", text: $draft.username).textContentType(.username).literalInput()
                        SecureField("Current password", text: $draft.current).textContentType(.password)
                    } footer: {
                        Text("Changing the login signs out every other device.")
                    }
                    Section("New password") {
                        SecureField("New password (12 characters or more)", text: $draft.password).textContentType(.newPassword)
                        SecureField("Repeat new password", text: $draft.confirm).textContentType(.newPassword)
                    }
                    if let error { Section { FormError(message: error) } }
                }
            }
            .navigationTitle("Change Login")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(done ? "Done" : "Cancel") { dismiss() } }
                if !done {
                    ToolbarItem(placement: .confirmationAction) {
                        if saving { ProgressView() } else { Button("Change") { Task { await save() } } }
                    }
                }
            }
            .disabled(saving)
            .onAppear { draft.username = model.profile.username }
        }
    }

    private func save() async {
        error = nil
        saving = true
        defer { saving = false }
        do {
            let profile = try await model.changeLogin(draft)
            store.update(profile, password: nil)
            done = true
        } catch {
            self.error = error.localizedDescription
        }
    }
}
