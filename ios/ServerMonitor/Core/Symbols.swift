import Foundation

// The symbols a service or a drive can be given: the Swift side of public/symbols.ts. The web page draws them as outlines;
// here each is the SF Symbol that looks most like it. The ids and labels have to be the same as there (a test checks them),
// because the id is what is saved in config.json and what the server sends back.

struct SymbolChoice: Equatable, Identifiable, Sendable {
    let id: String
    let label: String        // what a screen reader says, and what the picker calls it
    let systemName: String   // the SF Symbol drawn for it
}

enum Symbols {
    /// For a service's card, when it has no app icon or its icon looks too much like another's.
    static let service: [SymbolChoice] = [
        SymbolChoice(id: "server", label: "Server", systemName: "server.rack"),
        SymbolChoice(id: "database", label: "Database", systemName: "cylinder"),
        SymbolChoice(id: "globe", label: "Web", systemName: "globe"),
        SymbolChoice(id: "cloud", label: "Cloud", systemName: "cloud"),
        SymbolChoice(id: "media", label: "Video", systemName: "play.rectangle"),
        SymbolChoice(id: "music", label: "Music", systemName: "music.note"),
        SymbolChoice(id: "photo", label: "Photos", systemName: "camera"),
        SymbolChoice(id: "download", label: "Downloads", systemName: "arrow.down.to.line"),
        SymbolChoice(id: "terminal", label: "Terminal", systemName: "terminal"),
        SymbolChoice(id: "code", label: "Code", systemName: "chevron.left.forwardslash.chevron.right"),
        SymbolChoice(id: "shield", label: "Security", systemName: "shield"),
        SymbolChoice(id: "key", label: "Passwords", systemName: "key"),
        SymbolChoice(id: "mail", label: "Mail", systemName: "envelope"),
        SymbolChoice(id: "chat", label: "Chat", systemName: "bubble.left"),
        SymbolChoice(id: "calendar", label: "Calendar", systemName: "calendar"),
        SymbolChoice(id: "clock", label: "Schedule", systemName: "clock"),
        SymbolChoice(id: "home", label: "Home", systemName: "house"),
        SymbolChoice(id: "chip", label: "Processor", systemName: "cpu"),
        SymbolChoice(id: "wifi", label: "Network", systemName: "wifi"),
        SymbolChoice(id: "folder", label: "Files", systemName: "folder"),
        SymbolChoice(id: "game", label: "Games", systemName: "gamecontroller"),
        SymbolChoice(id: "bolt", label: "Power", systemName: "bolt"),
        SymbolChoice(id: "bell", label: "Alerts", systemName: "bell"),
        SymbolChoice(id: "heart", label: "Favourite", systemName: "heart"),
        SymbolChoice(id: "star", label: "Star", systemName: "star"),
        SymbolChoice(id: "box", label: "Package", systemName: "shippingbox"),
        SymbolChoice(id: "printer", label: "Printing", systemName: "printer"),
        SymbolChoice(id: "cart", label: "Shop", systemName: "cart"),
        SymbolChoice(id: "sync", label: "Backup and sync", systemName: "arrow.triangle.2.circlepath"),
        SymbolChoice(id: "bulb", label: "Smart home", systemName: "lightbulb"),
        SymbolChoice(id: "book", label: "Books", systemName: "book"),
        SymbolChoice(id: "notes", label: "Notes", systemName: "note.text"),
    ]

    /// For a drive's card. Which one a drive gets when none is chosen is worked out by the server (`autoSymbol`).
    static let disk: [SymbolChoice] = [
        SymbolChoice(id: "disk", label: "Hard disk", systemName: "internaldrive"),
        SymbolChoice(id: "ssd", label: "SSD", systemName: "memorychip"),
        SymbolChoice(id: "external", label: "External drive", systemName: "externaldrive"),
        SymbolChoice(id: "usb", label: "USB stick", systemName: "mediastick"),
        SymbolChoice(id: "disc", label: "CD / DVD", systemName: "opticaldisc"),
        SymbolChoice(id: "raid", label: "RAID set", systemName: "square.stack.3d.up"),
    ]

    /// The service symbol with this id; nil for none, or one a newer server knows and this app doesn't.
    static func forService(_ id: String?) -> SymbolChoice? {
        guard let id, !id.isEmpty else { return nil }
        return service.first { $0.id == id }
    }

    /// The drive symbol with this id, or the usual hard disk.
    static func forDisk(_ id: String?) -> SymbolChoice {
        disk.first { $0.id == id } ?? disk[0]
    }
}
