import SwiftUI

private struct ProcessQuitRequest: Identifiable {
    let process: ProcessRow
    let force: Bool
    var id: String { "\(process.id)-\(force)" }
}

struct ProcessesView: View {
    @Bindable var model: ServerModel
    @Binding var sheet: DetailSheet?
    @Environment(\.scenePhase) private var scenePhase
    @State private var filter = ""
    @State private var sort = ProcessSort.cpu
    @State private var expanded: Set<String> = []
    @State private var quitting: ProcessQuitRequest?

    /// The web page shows at most this many; the filter is for finding the rest.
    private let limit = 300

    var body: some View {
        let matches = model.sortedProcesses(filter: filter, sort: sort)
        let shown = Array(matches.prefix(limit))
        VStack(spacing: 0) {
            ConnectionNotices(model: model)
            if !model.hasLoadedProcesses {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                List {
                    Section {
                        ForEach(shown) { process in
                            ProcessRowView(model: model, process: process, expanded: expanded.contains(process.id),
                                           toggle: { toggle(process.id) },
                                           monitor: { monitor(process) },
                                           quit: { force in quitting = ProcessQuitRequest(process: process, force: force) })
                        }
                    } header: {
                        Text("\(matches.count) process\(matches.count == 1 ? "" : "es")" + (matches.count > shown.count ? " (showing \(shown.count); use the search)" : ""))
                            .textCase(nil)
                    }
                }
                .listStyle(.plain)
                .refreshable { await model.refreshProcesses() }
            }
        }
        .searchable(text: $filter, placement: .navigationBarDrawer(displayMode: .automatic), prompt: "Name, pid, port or command")
        .textInputAutocapitalization(.never)
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                Menu {
                    Toggle("Only mine", isOn: Binding(get: { !model.showAllProcesses }, set: { model.showAllProcesses = !$0 }))
                    Picker("Sort by", selection: $sort) {
                        ForEach(ProcessSort.allCases) { Text($0.title).tag($0) }
                    }
                } label: {
                    Label("Filter and sort", systemImage: "line.3.horizontal.decrease.circle")
                }
            }
        }
        .onChange(of: model.showAllProcesses) { Task { await model.refreshProcesses() } }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            await model.poll(.processes)
        }
        .confirmationDialog(
            quitting.map { "\($0.force ? "Force quit" : "Quit") \($0.process.name) (pid \($0.process.pid))?" } ?? "",
            isPresented: Binding(get: { quitting != nil }, set: { if !$0 { quitting = nil } }),
            titleVisibility: .visible,
            presenting: quitting
        ) { request in
            Button(request.force ? "Force Quit (SIGKILL)" : "Quit (SIGTERM)", role: .destructive) {
                Task { await model.quit(request.process, force: request.force) }
            }
        } message: { request in
            Text(request.force ? "It is killed immediately and cannot save its work." : "Asks it to quit.")
        }
    }

    private func toggle(_ id: String) {
        if expanded.contains(id) { expanded.remove(id) } else { expanded.insert(id) }
    }

    /// Opens the service editor, filled in from the running process.
    private func monitor(_ process: ProcessRow) {
        let draft = Format.monitoringDraft(for: process, taken: model.takenIDs)
        sheet = .service(ServiceEditorTarget(
            original: nil,
            draft: ServiceDraft(app: draft, isNew: true),
            hint: "Filled in from the running process. Check the start command before saving. For programs started with arguments it is only a guess."
        ))
    }
}

struct ProcessRowView: View {
    let model: ServerModel
    let process: ProcessRow
    let expanded: Bool
    let toggle: () -> Void
    let monitor: () -> Void
    let quit: (Bool) -> Void

    private var busy: Bool { model.busy.contains("pid-\(process.pid)") }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Text(process.name).font(.headline).lineLimit(1)
                ForEach(process.monitoredBy, id: \.self) { Badge("monitored: \($0)", color: .accentColor) }
                Spacer(minLength: 0)
                Text("\(String(format: "%.1f", process.cpu))%").font(.subheadline.monospacedDigit()).foregroundStyle(.secondary)
            }
            Text(process.command).font(.caption).foregroundStyle(.secondary).lineLimit(expanded ? nil : 2)
            Text(summary).font(.caption.monospacedDigit()).foregroundStyle(process.flags.isEmpty ? Color.secondary : Color.offline)
            if expanded {
                if let reason = process.protectedReason {
                    Label(reason, systemImage: "lock.fill").font(.caption).foregroundStyle(.secondary)
                } else if !process.mine {
                    Label("Another user's process. It can be looked at, not quit.", systemImage: "lock.fill").font(.caption).foregroundStyle(.secondary)
                }
                HStack(spacing: 10) {
                    if model.canEdit && process.mine { Button("Monitor", action: monitor).buttonStyle(.bordered) }
                    if process.killable {
                        Button("Quit") { quit(false) }.buttonStyle(.bordered).disabled(busy)
                        Button("Force Quit") { quit(true) }.buttonStyle(.borderedProminent).tint(.offline).disabled(busy)
                    }
                    if busy { ProgressView() }
                }
                .controlSize(.small)
                .padding(.top, 2)
            }
        }
        .padding(.vertical, 3)
        .contentShape(Rectangle())
        .onTapGesture(perform: toggle)
        .animation(.default, value: expanded)
    }

    private var summary: String {
        var parts = ["pid \(process.pid)", Format.state(flags: process.flags, stat: process.stat), Format.memory(kb: process.rssKb), "up \(Format.uptime(process.etime))"]
        if !process.ports.isEmpty { parts.append("port\(process.ports.count == 1 ? "" : "s") \(process.ports.map(String.init).joined(separator: ", "))") }
        return parts.joined(separator: " · ")
    }
}
