import Foundation
import Observation

/// The servers this app knows, kept in a file in Application Support, and one `ServerModel` for each.
@MainActor @Observable
final class ServerStore {
    private(set) var servers: [ServerProfile] = []
    @ObservationIgnored private var models: [UUID: ServerModel] = [:]
    @ObservationIgnored private let file: URL

    init(file: URL = ServerStore.defaultFile) {
        self.file = file
        if let data = try? Data(contentsOf: file), let saved = try? JSONDecoder().decode([ServerProfile].self, from: data) {
            servers = saved
        }
    }

    nonisolated static var defaultFile: URL {
        let folder = URL.applicationSupportDirectory
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        return folder.appendingPathComponent("servers.json")
    }

    private func save() {
        if let data = try? JSONEncoder().encode(servers) { try? data.write(to: file, options: [.atomic, .completeFileProtection]) }
    }

    func model(for id: UUID) -> ServerModel? {
        if let model = models[id] { return model }
        guard let profile = servers.first(where: { $0.id == id }) else { return nil }
        let model = ServerModel(profile: profile)
        models[id] = model
        return model
    }

    func add(_ profile: ServerProfile, password: String) {
        Keychain.setPassword(password, for: profile.id)
        servers.append(profile)
        save()
    }

    /// Saves changes to a server. A blank `password` keeps the one that's saved.
    func update(_ profile: ServerProfile, password: String?) {
        guard let index = servers.firstIndex(where: { $0.id == profile.id }) else { return }
        let old = servers[index]
        servers[index] = profile
        if let password, !password.isEmpty { Keychain.setPassword(password, for: profile.id) }
        if old.url != profile.url {
            models[profile.id]?.close() // a different address is a different server: start again
            models[profile.id] = nil
        } else {
            models[profile.id]?.apply(profile)
            if password?.isEmpty == false { models[profile.id]?.credentialsChanged() }
        }
        save()
    }

    func remove(_ id: UUID) {
        models[id]?.close()
        models[id] = nil
        Keychain.deletePassword(for: id)
        servers.removeAll { $0.id == id }
        save()
    }

    func move(from: IndexSet, to: Int) {
        servers.move(fromOffsets: from, toOffset: to)
        save()
    }
}
