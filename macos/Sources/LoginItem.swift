import ServiceManagement

/// "Open at Login" via SMAppService, the supported way to register an app as a login item (macOS 13+).
/// It shows up in System Settings > General > Login Items, where the user can also switch it off.
enum LoginItem {
    static var status: SMAppService.Status { SMAppService.mainApp.status }
    static var isEnabled: Bool { status == .enabled }
    static var needsApproval: Bool { status == .requiresApproval }

    static func setEnabled(_ on: Bool) throws {
        if on {
            if status != .enabled { try SMAppService.mainApp.register() }
        } else if status != .notRegistered {
            try SMAppService.mainApp.unregister()
        }
    }

    /// Human-readable status, for the command-line flags below.
    static var statusName: String {
        switch status {
        case .enabled: return "enabled"
        case .requiresApproval: return "requiresApproval"
        case .notRegistered: return "notRegistered"
        case .notFound: return "notFound"
        @unknown default: return "unknown"
        }
    }

    static func openSettings() { SMAppService.openSystemSettingsLoginItems() }
}
