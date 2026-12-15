import Foundation
import Security

/// Passwords for the servers, kept in the Keychain (on this device only, and once it has been unlocked since it started, so the app can look at the servers in the
/// background while the phone is locked) under each
/// server's id. Nothing else about a server is secret, so the server list itself is an ordinary file.
enum Keychain {
    private static let service = "local.ServerMonitor.ios.passwords"

    private static let accessible = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly

    /// Passwords saved by earlier versions can only be read while the phone is unlocked, which a background look can't
    /// rely on. Run while it is unlocked (the app is open), this moves them all to the new rule.
    static func allowBackgroundAccess() {
        let everyPassword: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service]
        SecItemUpdate(everyPassword as CFDictionary, [kSecAttrAccessible as String: accessible] as CFDictionary)
    }

    private static func query(_ id: UUID) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: id.uuidString]
    }

    static func password(for id: UUID) -> String? {
        var request = query(id)
        request[kSecReturnData as String] = true
        request[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: AnyObject?
        guard SecItemCopyMatching(request as CFDictionary, &result) == errSecSuccess, let data = result as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    static func setPassword(_ password: String, for id: UUID) {
        let data = Data(password.utf8)
        let update = SecItemUpdate(query(id) as CFDictionary, [kSecValueData as String: data, kSecAttrAccessible as String: accessible] as CFDictionary)
        if update == errSecItemNotFound {
            var add = query(id)
            add[kSecValueData as String] = data
            add[kSecAttrAccessible as String] = accessible
            SecItemAdd(add as CFDictionary, nil)
        }
    }

    static func deletePassword(for id: UUID) {
        SecItemDelete(query(id) as CFDictionary)
    }
}
