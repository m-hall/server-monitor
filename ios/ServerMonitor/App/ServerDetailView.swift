import SwiftUI

/// What can be open over a server's dashboard.
enum DetailSheet: Identifiable {
    case service(ServiceEditorTarget)
    case limits(DiskDriveStatus)
    case settings
    case account
    case updates
    case server

    var id: String {
        switch self {
        case .service(let target): return "service-\(target.id)"
        case .limits(let drive): return "limits-\(drive.id)"
        case .settings: return "settings"
        case .account: return "account"
        case .updates: return "updates"
        case .server: return "server"
        }
    }
}

struct ServerDetailView: View {
    let model: ServerModel
    @Environment(ServerStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var tab: DashboardTab
    @State private var sheet: DetailSheet?
    @State private var signingOut = false

    init(model: ServerModel) {
        self.model = model
        _tab = State(initialValue: model.dashboardUnavailable ? .services : .dashboard)
    }

    /// A server from before the Dashboard tab existed has none to show.
    private var tabs: [DashboardTab] {
        DashboardTab.allCases.filter { $0 != .dashboard || !model.dashboardUnavailable }
    }

    var body: some View {
        content
            .navigationTitle(model.profile.displayName)
            .navigationBarTitleDisplayMode(.inline)
            .onChange(of: model.dashboardUnavailable) { _, unavailable in
                if unavailable && tab == .dashboard { tab = .services }
            }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) { menu }
            }
            .sheet(item: $sheet) { sheet in
                switch sheet {
                case .service(let target): ServiceEditorView(model: model, target: target)
                case .limits(let drive): LimitsView(model: model, drive: drive)
                case .settings: PollingView(model: model)
                case .account: AccountView(model: model)
                case .updates: UpdatesView(model: model)
                case .server:
                    if let profile = store.servers.first(where: { $0.id == model.id }) { ServerEditorView(target: .existing(profile)) }
                }
            }
    }

    @ViewBuilder
    private var content: some View {
        switch model.connection {
        case .signInRequired(let message):
            SignInView(model: model, message: message) { sheet = .server }
        case .certificate(let issue):
            CertificateView(model: model, issue: issue)
        case .unreachable(let message) where !model.hasLoadedServices:
            ContentUnavailableView {
                Label("Can't reach the server", systemImage: "wifi.exclamationmark")
            } description: {
                Text(message)
            } actions: {
                Button("Try Again") { Task { await model.retry() } }.buttonStyle(.borderedProminent)
                Button("Edit Server") { sheet = .server }
            }
        default:
            // Not a TabView: its tabs can't add buttons or a search field to this screen's navigation bar.
            VStack(spacing: 0) {
                Picker("Section", selection: $tab) {
                    ForEach(tabs) { Text($0.title).tag($0) }
                }
                .pickerStyle(.segmented)
                .padding(.horizontal)
                .padding(.vertical, 8)
                switch tab {
                case .dashboard: DashboardView(model: model)
                case .services: ServicesView(model: model, sheet: $sheet)
                case .processes: ProcessesView(model: model, sheet: $sheet)
                case .disks: DisksView(model: model, sheet: $sheet)
                }
            }
        }
    }

    private var menu: some View {
        Menu {
            if model.canEdit { Button("Settings", systemImage: "gearshape") { sheet = .settings } }
            Button("Change Login", systemImage: "key") { sheet = .account }
            if model.canCheckForUpdates {
                Button(model.updateHeadline ?? "Check for Updates", systemImage: model.update?.available == nil ? "arrow.triangle.2.circlepath" : "arrow.down.circle") { sheet = .updates }
            }
            Button("Edit Server", systemImage: "pencil") { sheet = .server }
            Divider()
            Button("Sign Out", systemImage: "rectangle.portrait.and.arrow.right", role: .destructive) {
                Task { await model.signOut() }
            }
        } label: {
            Label("More", systemImage: "ellipsis.circle")
        }
    }
}

/// The dashboard's tabs all show this above their lists when something is wrong.
struct ConnectionNotices: View {
    let model: ServerModel

    var body: some View {
        VStack(spacing: 0) {
            if case .unreachable(let message) = model.connection {
                BannerView(message: "Can't refresh: \(message) Showing what was last seen.", onDismiss: nil)
            }
            if let banner = model.banner {
                BannerView(message: banner) { model.dismissBanner() }
            }
        }
    }
}

struct SignInView: View {
    let model: ServerModel
    let message: String?
    let edit: () -> Void
    @State private var password = ""
    @State private var working = false
    @FocusState private var focused: Bool

    var body: some View {
        Form {
            Section {
                LabeledContent("Server", value: model.profile.address)
                LabeledContent("Username", value: model.profile.username)
                SecureField("Password", text: $password)
                    .textContentType(.password)
                    .focused($focused)
                    .submitLabel(.go)
                    .onSubmit(signIn)
            } header: {
                Text("Sign in to \(model.profile.displayName)")
            } footer: {
                if let message { Text(message).foregroundStyle(Color.offline) }
            }
            Section {
                Button(action: signIn) {
                    if working { ProgressView() } else { Text("Sign In") }
                }
                .disabled(password.isEmpty || working)
                Button("Edit Server", action: edit)
            }
        }
        .onAppear { focused = true }
    }

    private func signIn() {
        guard !password.isEmpty, !working else { return }
        working = true
        Task {
            await model.signIn(password: password)
            working = false
            password = ""
        }
    }
}

/// The server's certificate needs approving (or has changed): the same question as when the server was added.
struct CertificateView: View {
    let model: ServerModel
    let issue: CertificateIssue
    @Environment(ServerStore.self) private var store

    var body: some View {
        Form {
            CertificateSection(issue: issue, address: model.profile.address, trust: {
                store.update(model.trust(issue), password: nil)
                Task { await model.retry() }
            }, cancel: nil)
        }
    }
}
