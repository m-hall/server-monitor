import SwiftUI

/// Which server the editor is open for: a new one, or one that exists.
enum ServerEditorTarget: Identifiable {
    case new
    case existing(ServerProfile)

    var id: String {
        switch self {
        case .new: return "new"
        case .existing(let profile): return profile.id.uuidString
        }
    }
}

struct ServerListView: View {
    @Environment(ServerStore.self) private var store
    @Environment(AlertCenter.self) private var alerts
    @Environment(\.scenePhase) private var scenePhase
    @State private var path: [UUID] = []
    @State private var editing: ServerEditorTarget?
    @State private var deleting: ServerProfile?
    @State private var showingAlerts = false

    var body: some View {
        NavigationStack(path: $path) {
            Group {
                if store.servers.isEmpty {
                    ContentUnavailableView {
                        Label("No servers yet", systemImage: "server.rack")
                    } description: {
                        Text("Add the Mac or Macs you run Server Monitor on. You can watch as many as you like from here.")
                    } actions: {
                        Button("Add a Server") { editing = .new }.buttonStyle(.borderedProminent)
                    }
                } else {
                    List {
                        ForEach(store.servers) { profile in
                            if let model = store.model(for: profile.id) {
                                NavigationLink(value: profile.id) { ServerRow(model: model) }
                                    .swipeActions(edge: .trailing) {
                                        Button("Delete", systemImage: "trash", role: .destructive) { deleting = profile }
                                        Button("Edit", systemImage: "pencil") { editing = .existing(profile) }.tint(.accentColor)
                                    }
                                    .contextMenu {
                                        Button("Edit", systemImage: "pencil") { editing = .existing(profile) }
                                        Button("Delete", systemImage: "trash", role: .destructive) { deleting = profile }
                                    }
                            }
                        }
                        .onMove { store.move(from: $0, to: $1) }
                    }
                }
            }
            .navigationTitle("Servers")
            .toolbar {
                ToolbarItemGroup(placement: .topBarLeading) {
                    if !store.servers.isEmpty { EditButton() }
                    Button("Notifications", systemImage: alerts.settings.anyOn ? "bell" : "bell.slash") { showingAlerts = true }
                }
                if !store.servers.isEmpty {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Add Server", systemImage: "plus") { editing = .new }
                    }
                }
            }
            .navigationDestination(for: UUID.self) { id in
                if let model = store.model(for: id) { ServerDetailView(model: model) }
            }
            .sheet(item: $editing) { target in
                ServerEditorView(target: target)
            }
            .sheet(isPresented: $showingAlerts) { AlertSettingsView() }
            // Asks to send notifications once there are servers to watch, and asks iOS for its next background look.
            .task(id: store.servers.isEmpty) { await alerts.prepare(hasServers: !store.servers.isEmpty) }
            .onChange(of: scenePhase) { _, phase in if phase == .background { alerts.scheduleRefresh() } }
            .confirmationDialog(
                "Remove \(deleting?.displayName ?? "this server")?",
                isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
                titleVisibility: .visible,
                presenting: deleting
            ) { profile in
                Button("Remove Server", role: .destructive) { store.remove(profile.id) }
            } message: { _ in
                Text("It only disappears from this app, along with its saved password. The server itself isn't touched.")
            }
        }
    }
}

struct ServerRow: View {
    let model: ServerModel
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        HStack(spacing: 14) {
            StatusDot(color: dotColor, pulsing: model.connection == .connecting)
            VStack(alignment: .leading, spacing: 2) {
                Text(model.profile.displayName).font(.headline)
                Text(model.headline).font(.subheadline).foregroundStyle(model.needsAttention ? Color.starting : .secondary)
                if let update = model.updateHeadline {
                    Label(update, systemImage: "arrow.down.circle").font(.caption).foregroundStyle(Color.accentColor)
                }
                Text(model.profile.address).font(.caption).foregroundStyle(.tertiary)
            }
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
        // Looks at the server for as long as this list is on screen and the app is in front.
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            await model.pollSummary()
        }
    }

    private var dotColor: Color {
        switch model.connection {
        case .unreachable: return .offline
        case .signInRequired, .certificate: return .starting
        case .idle, .connecting, .online: return model.health.color
        }
    }
}
