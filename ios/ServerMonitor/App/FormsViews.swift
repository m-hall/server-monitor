import SwiftUI

/// A drive's limits: where it turns cloudy and stormy. The menu in the bar sets whether the server counts it in its status.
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
                }
                CollapsibleSection("☁️ Cloudy and ⛈️ stormy levels", expanded: false) {
                    level("☁️ Cloudy from", $draft.cloudy)
                    level("⛈️ Stormy from", $draft.stormy)
                } footer: {
                    Text("Below the cloudy level the drive is ☀️ sunny. Each level is either a share of the drive or an amount of used space (GB and TB are 1000-based, as Finder counts them).")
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
                ToolbarItem(placement: .primaryAction) { TrackingMenu(tracked: $draft.tracked) }
                ToolbarItem(placement: .confirmationAction) {
                    if saving { ProgressView() } else { Button("Save") { Task { await save(reset: false) } } }
                }
            }
            .disabled(saving)
        }
    }

    private func level(_ title: String, _ level: Binding<LevelDraft>) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.footnote).foregroundStyle(.secondary)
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
                CollapsibleSection("Services in app refresh rate", expanded: true) {
                    rate("Services in app", $draft.servicesInApp)
                } footer: {
                    Text("How often services are checked while a dashboard or this app is open (up to an hour). Services that don't count toward the status are only checked at this rate, and only then.")
                }
                CollapsibleSection("Services idle refresh rate", expanded: true) {
                    rate("Services idle", $draft.servicesIdle)
                } footer: {
                    Text("How often the Mac's menu bar app checks the services that count toward its status (up to an hour). It does this the whole time the app is running, so a lower number means more background work.")
                }
                CollapsibleSection("Disks refresh rate", expanded: true) {
                    rate("Disks", $draft.disks)
                } footer: {
                    Text("How long the list of drives is remembered before it is read in full again (up to a day). The refresh buttons on the Disks tab read it any time.")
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

    private func rate(_ title: String, _ rate: Binding<RateDraft>) -> some View {
        HStack {
            TextField(title, text: rate.value).keyboardType(.numberPad)
            Picker("Unit", selection: rate.unit) {
                ForEach(RateDraft.Unit.allCases, id: \.self) { Text($0.label).tag($0) }
            }
            .labelsHidden()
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
