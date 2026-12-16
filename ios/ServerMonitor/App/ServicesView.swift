import SwiftUI

/// A quit the person has been asked to confirm.
private struct QuitRequest: Identifiable {
    let app: AppStatus
    let force: Bool
    var id: String { "\(app.id)-\(force)" }
}

struct ServicesView: View {
    let model: ServerModel
    @Binding var sheet: DetailSheet?
    @Environment(\.scenePhase) private var scenePhase
    @State private var expanded: Set<String> = []
    @State private var quitting: QuitRequest?

    var body: some View {
        VStack(spacing: 0) {
            ConnectionNotices(model: model)
            if !model.hasLoadedServices {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if model.apps.isEmpty {
                ContentUnavailableView {
                    Label("No services yet", systemImage: "square.stack.3d.up.slash")
                } description: {
                    Text(model.canEdit
                         ? "Add one, or pick a running program on the Processes tab and tap Monitor."
                         : "This server has none, and it doesn't allow adding them from here.")
                } actions: {
                    if model.canEdit { Button("Add a Service") { add() }.buttonStyle(.borderedProminent) }
                }
            } else {
                List(model.apps) { app in
                    ServiceRow(model: model, app: app, expanded: expanded.contains(app.id),
                               toggle: { toggle(app.id) },
                               quit: { force in quitting = QuitRequest(app: app, force: force) },
                               edit: { edit(app) })
                }
                .listStyle(.insetGrouped)
                .refreshable { await model.refreshServices() }
            }
        }
        .toolbar {
            if model.canEdit {
                ToolbarItem(placement: .topBarLeading) { Button("Add Service", systemImage: "plus", action: add) }
            }
        }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            await model.poll(.services)
        }
        .confirmationDialog(
            quitting.map { $0.force ? "Force quit \"\($0.app.name)\"?" : "Quit \"\($0.app.name)\"?" } ?? "",
            isPresented: Binding(get: { quitting != nil }, set: { if !$0 { quitting = nil } }),
            titleVisibility: .visible,
            presenting: quitting
        ) { request in
            Button(request.force ? "Force Quit (SIGKILL)" : "Quit (SIGTERM)", role: .destructive) {
                Task { await model.quit(request.app, force: request.force) }
            }
        } message: { request in
            Text(request.force
                 ? "Every process of this service is killed immediately and cannot save its work."
                 : "Asks every process of this service to quit.")
        }
    }

    private func toggle(_ id: String) {
        if expanded.contains(id) { expanded.remove(id) } else { expanded.insert(id) }
    }

    private func add() {
        sheet = .service(ServiceEditorTarget(original: nil, draft: ServiceDraft(), hint: nil))
    }

    private func edit(_ app: AppStatus) {
        guard let stored = model.storedApps[app.id] else { return }
        sheet = .service(ServiceEditorTarget(original: stored, draft: ServiceDraft(app: stored), hint: nil))
    }
}

struct ServiceRow: View {
    let model: ServerModel
    let app: AppStatus
    let expanded: Bool
    let toggle: () -> Void
    let quit: (Bool) -> Void
    let edit: () -> Void

    private var busy: Bool { model.busy.contains(app.id) }
    private var canStart: Bool { app.status == .offline && app.canStart }
    private var canQuitUnresponsive: Bool { app.status == .unresponsive && app.canQuit && model.canQuitServices }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 12) {
                StatusDot(color: app.status.color, pulsing: app.status == .starting).padding(.top, 5)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(app.name).font(.headline)
                        if app.observeOnly { Badge("observe only") }
                    }
                    if !app.description.isEmpty { Text(app.description).font(.subheadline).foregroundStyle(.secondary) }
                    Text(app.detail).font(.subheadline).foregroundStyle(.secondary)
                    if let last = app.lastStart, last.failed { Text(last.message).font(.subheadline).foregroundStyle(Color.offline) }
                }
                Spacer(minLength: 8)
                VStack(alignment: .trailing, spacing: 6) {
                    Text(app.status.rawValue.uppercased()).font(.caption2.weight(.medium)).tracking(0.6).foregroundStyle(.secondary)
                    Image(systemName: "chevron.right")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(.tertiary)
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                }
            }
            .contentShape(Rectangle())
            .onTapGesture(perform: toggle)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isButton)
            .accessibilityHint(expanded ? "Hides the details" : "Shows the details")

            // The nickname sits at the bottom left, opposite the buttons.
            HStack(spacing: 10) {
                Text(app.label)
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .accessibilityLabel("Nickname \(app.label)")
                Spacer()
                if canStart {
                    Button("Start") { Task { await model.start(app) } }
                        .buttonStyle(.borderedProminent)
                        .disabled(busy)
                }
                if canQuitUnresponsive {
                    Button("Quit") { quit(false) }.buttonStyle(.bordered).disabled(busy)
                    Button("Force Quit") { quit(true) }.buttonStyle(.borderedProminent).tint(.offline).disabled(busy)
                }
                if busy { ProgressView() }
            }
            .controlSize(.small)

            if expanded { details }
        }
        .padding(.vertical, 4)
        .animation(.default, value: expanded)
    }

    @ViewBuilder
    private var details: some View {
        Divider()
        if app.processes.isEmpty {
            Text("No running process is associated with this service.").font(.footnote).foregroundStyle(.secondary)
        }
        ForEach(app.processes, id: \.pid) { p in
            Text("pid \(p.pid) · \(Format.state(flags: p.flags, stat: p.stat)) · \(String(format: "%.1f", p.cpu))% CPU · \(Format.memory(kb: p.rssKb)) · up \(Format.uptime(p.etime))")
                .font(.caption.monospaced())
                .foregroundStyle(p.flags.isEmpty ? Color.primary : Color.offline)
        }
        HStack(spacing: 10) {
            if app.canQuit && model.canQuitServices && app.status != .unresponsive {
                Button("Quit") { quit(false) }.buttonStyle(.bordered).disabled(busy)
                Button("Force Quit") { quit(true) }.buttonStyle(.borderedProminent).tint(.offline).disabled(busy)
            }
            Spacer()
            if model.canEdit && model.storedApps[app.id] != nil { Button("Edit", action: edit).buttonStyle(.bordered) }
        }
        .controlSize(.small)
    }
}

// MARK: - Editor

struct ServiceEditorTarget: Identifiable {
    let id = UUID()
    let original: StoredApp?
    var draft: ServiceDraft
    let hint: String?
}

struct ServiceEditorView: View {
    let model: ServerModel
    let target: ServiceEditorTarget
    @Environment(\.dismiss) private var dismiss
    @State private var draft = ServiceDraft()
    @State private var error: String?
    @State private var saving = false
    @State private var confirmingDelete = false

    var body: some View {
        NavigationStack {
            Form {
                if let hint = target.hint {
                    Section { Text(hint).font(.footnote).foregroundStyle(.secondary) }
                }
                Section {
                    TextField("Name", text: $draft.name)
                        .onChange(of: draft.name) { draft.nameChanged(taken: model.takenIDs) }
                    TextField("Nickname", text: $draft.nickname, prompt: Text(draft.defaultNickname.isEmpty ? "Nickname (optional)" : draft.defaultNickname))
                        .literalInput()
                    LabeledContent("ID") {
                        TextField("id", text: Binding(get: { draft.id }, set: { draft.id = $0; draft.idEdited = true }))
                            .literalInput()
                            .multilineTextAlignment(.trailing)
                            .disabled(!draft.isNew)
                            .foregroundStyle(draft.isNew ? Color.primary : .secondary)
                    }
                    TextField("Description (optional)", text: $draft.description)
                } footer: {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("The nickname is shown on the service's card and on the Dashboard tab. Left blank, it is the first letter of each word of the name (or the first 3 letters, if the name is one word).")
                        if draft.isNew { Text("The ID is how the server files the service: lowercase letters, digits, - and _. It can't be changed later.") }
                    }
                }

                Section {
                    Picker("Check type", selection: $draft.checkType) {
                        Text("A process is running").tag(StoredCheck.Kind.process)
                        Text("A TCP port accepts connections").tag(StoredCheck.Kind.port)
                        Text("A URL answers").tag(StoredCheck.Kind.http)
                    }
                    switch draft.checkType {
                    case .process:
                        matcherFields(by: $draft.checkMatchBy, value: $draft.checkMatchValue)
                    case .port:
                        TextField("Host (blank: 127.0.0.1)", text: $draft.host).keyboardType(.URL).literalInput()
                        TextField("Port", text: $draft.port).keyboardType(.numberPad)
                    case .http:
                        TextField("URL", text: $draft.url, prompt: Text("http://127.0.0.1:3000/health")).keyboardType(.URL).literalInput()
                        TextField("Expected status (blank: any below 400)", text: $draft.expectStatus).keyboardType(.numberPad)
                        Toggle("Accept a self-signed certificate", isOn: $draft.insecure)
                    }
                } header: {
                    Text("How do we know it's healthy?")
                }

                if draft.checkType != .process {
                    Section {
                        matcherFields(by: $draft.procMatchBy, value: $draft.procMatchValue)
                    } header: {
                        Text("Process to watch (optional)")
                    } footer: {
                        Text("Lets you quit the process when the check fails, and shows its CPU and memory.")
                    }
                }

                Section {
                    TextField("Start command", text: $draft.start, axis: .vertical)
                        .lineLimit(2...6)
                        .font(.body.monospaced())
                        .literalInput()
                    TextField("Working directory (a full path)", text: $draft.cwd).literalInput()
                    LabeledContent("Grace period (seconds)") {
                        TextField("30", text: $draft.startGraceSeconds)
                            .keyboardType(.numberPad)
                            .multilineTextAlignment(.trailing)
                    }
                } header: {
                    Text("Starting it")
                } footer: {
                    Text("The command runs on the server as the user it runs as, in /bin/sh. The grace period is how long a started service has to come up before it is called unresponsive.")
                }

                Section {
                    Toggle("Observe only", isOn: $draft.observeOnly)
                } header: {
                    Text("Status")
                } footer: {
                    Text("Off: checked in the background, listed in the Mac's menu bar menu, and part of the colour of its icon and of this server's dot in the list. On: checked only while a dashboard is open, and left out of those.")
                }

                if let error { Section { FormError(message: error) } }

                if target.original != nil {
                    Section {
                        Button("Delete Service", role: .destructive) { confirmingDelete = true }
                    }
                }
            }
            .navigationTitle(target.original == nil ? "Add Service" : "Edit \(target.original?.name ?? "")")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if saving { ProgressView() } else { Button("Save") { Task { await save() } } }
                }
            }
            .disabled(saving)
            .confirmationDialog("Stop monitoring \"\(target.original?.id ?? "")\"?", isPresented: $confirmingDelete, titleVisibility: .visible) {
                Button("Delete Service", role: .destructive) { Task { await delete() } }
            } message: {
                Text("This only removes it from the list. The program itself is not touched.")
            }
            .onAppear { draft = target.draft }
        }
    }

    @ViewBuilder
    private func matcherFields(by: Binding<ServiceDraft.MatchBy>, value: Binding<String>) -> some View {
        Picker("Match process by", selection: by) {
            Text("Exact name").tag(ServiceDraft.MatchBy.name)
            Text("Command line contains").tag(ServiceDraft.MatchBy.pattern)
        }
        TextField(by.wrappedValue == .name ? "Process name" : "Text in the command line", text: value).literalInput()
    }

    private func save() async {
        error = nil
        saving = true
        defer { saving = false }
        do {
            let app = try draft.build()
            try await model.save(app)
            dismiss()
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func delete() async {
        guard let id = target.original?.id else { return }
        saving = true
        defer { saving = false }
        do {
            try await model.delete(appID: id)
            dismiss()
        } catch {
            self.error = error.localizedDescription
        }
    }
}
