import SwiftUI

/// Adds a server, or changes one. Saving signs in to it first, so a wrong address or password is found here, and a
/// certificate nobody vouches for is shown to the person before it's trusted.
struct ServerEditorView: View {
    let target: ServerEditorTarget
    @Environment(ServerStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    @State private var name = ""
    @State private var address = ""
    @State private var username = ""
    @State private var password = ""
    @State private var pinned: String?
    @State private var checking = false
    @State private var error: String?
    @State private var certificate: CertificateIssue?
    @FocusState private var focus: Field?

    private enum Field { case name, address, username, password }

    private var existing: ServerProfile? {
        if case .existing(let profile) = target { return profile }
        return nil
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Name (optional)", text: $name)
                        .focused($focus, equals: .name)
                        .submitLabel(.next)
                        .onSubmit { focus = .address }
                    TextField("Address", text: $address, prompt: Text("mac-mini.local or 192.168.1.20:8443"))
                        .focused($focus, equals: .address)
                        .keyboardType(.URL)
                        .textContentType(.URL)
                        .literalInput()
                        .submitLabel(.next)
                        .onSubmit { focus = .username }
                } footer: {
                    Text("The port is 8443 unless you set another with server.port. The connection is always HTTPS.")
                }

                Section {
                    TextField("Username", text: $username)
                        .focused($focus, equals: .username)
                        .textContentType(.username)
                        .literalInput()
                        .submitLabel(.next)
                        .onSubmit { focus = .password }
                    SecureField(existing == nil ? "Password" : "Password (leave blank to keep it)", text: $password)
                        .focused($focus, equals: .password)
                        .textContentType(.password)
                        .submitLabel(.go)
                        .onSubmit { Task { await save() } }
                } header: {
                    Text("Login")
                } footer: {
                    Text("The password is kept in this device's Keychain, and only sent to this server.")
                }

                if let certificate {
                    CertificateSection(issue: certificate, address: address, trust: {
                        pinned = certificate.fingerprint
                        self.certificate = nil
                        Task { await save() }
                    }, cancel: {
                        self.certificate = nil
                    })
                }

                if let error {
                    Section { FormError(message: error) }
                }

                if let pinned, certificate == nil {
                    Section {
                        LabeledContent("Trusted certificate") {
                            Text(Fingerprint.display(pinned)).font(.caption2.monospaced()).multilineTextAlignment(.trailing)
                        }
                        Button("Forget This Certificate", role: .destructive) { self.pinned = nil }
                    } footer: {
                        Text("The server will be asked to prove itself with a certificate this device already trusts, or you'll be asked about it again.")
                    }
                }
            }
            .navigationTitle(existing == nil ? "Add Server" : "Edit Server")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if checking {
                        ProgressView()
                    } else {
                        Button(existing == nil ? "Add" : "Save") { Task { await save() } }
                            .disabled(!canSave)
                    }
                }
            }
            .interactiveDismissDisabled(checking)
            .disabled(checking)
            .onAppear(perform: load)
        }
    }

    private var canSave: Bool {
        !address.trimmingCharacters(in: .whitespaces).isEmpty && !username.trimmingCharacters(in: .whitespaces).isEmpty
            && (existing != nil || !password.isEmpty)
    }

    private func load() {
        guard let existing else { focus = .address; return }
        name = existing.name
        address = existing.address
        username = existing.username
        pinned = existing.pinnedFingerprint
    }

    private func save() async {
        guard canSave, !checking else { return }
        error = nil
        let url: URL
        do { url = try ServerAddress.parse(address) } catch {
            self.error = error.localizedDescription
            return
        }
        let username = username.trimmingCharacters(in: .whitespaces)
        let id = existing?.id ?? UUID()
        // A different address is a different server, so a certificate trusted for the old one doesn't carry over.
        let pin = existing.map { $0.url == url ? pinned : nil } ?? pinned
        let typed = password.isEmpty ? nil : password
        guard let secret = typed ?? Keychain.password(for: id) else {
            error = "Enter the password."
            return
        }

        checking = true
        defer { checking = false }
        let client = ServerClient(baseURL: url, pinnedFingerprint: pin, credentials: { Credentials(username: username, password: secret) })
        defer { Task { await client.close() } }
        do {
            try await client.signIn()
        } catch ServerError.certificate(let issue) {
            certificate = issue
            return
        } catch {
            self.error = error.localizedDescription
            return
        }

        let profile = ServerProfile(id: id, name: name.trimmingCharacters(in: .whitespaces), url: url, username: username, pinnedFingerprint: pin)
        if existing == nil { store.add(profile, password: secret) } else { store.update(profile, password: typed) }
        dismiss()
    }
}

/// The question a certificate nobody vouches for raises: is this the one on your Mac?
struct CertificateSection: View {
    let issue: CertificateIssue
    let address: String
    let trust: () -> Void
    let cancel: (() -> Void)?

    var body: some View {
        Section {
            VStack(alignment: .leading, spacing: 10) {
                Label(issue.replaced == nil ? "This server's certificate isn't trusted yet" : "This server's certificate has changed",
                      systemImage: issue.replaced == nil ? "lock.trianglebadge.exclamationmark" : "exclamationmark.triangle.fill")
                    .font(.headline)
                    .foregroundStyle(issue.replaced == nil ? Color.starting : Color.offline)
                Text(issue.replaced == nil
                     ? "Server Monitor makes its own certificate, which no authority vouches for. Check that this fingerprint is the one your Mac shows, and only then trust it."
                     : "You trusted a different certificate for this server. That is expected if it was reset or its data folder was deleted, and a warning sign if it wasn't.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                Text("SHA-256 fingerprint").font(.caption).foregroundStyle(.secondary)
                Text(Fingerprint.display(issue.fingerprint)).font(.caption.monospaced()).textSelection(.enabled)
                if let old = issue.replaced {
                    Text("Trusted before").font(.caption).foregroundStyle(.secondary)
                    Text(Fingerprint.display(old)).font(.caption.monospaced()).foregroundStyle(.secondary)
                }
                Text("On the Mac, Terminal shows it with: openssl x509 -noout -fingerprint -sha256 -in \"$HOME/Library/Application Support/Server Monitor/data/tls/cert.pem\"")
                    .font(.caption2).foregroundStyle(.tertiary).textSelection(.enabled)
            }
            .padding(.vertical, 4)
            Button("Trust This Certificate", action: trust)
            if let cancel { Button("Don't Trust It", role: .cancel, action: cancel) }
        }
    }
}
