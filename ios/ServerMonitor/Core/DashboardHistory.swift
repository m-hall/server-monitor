import Foundation

/// The last readings of the machine's CPU and network, for the little graphs on the Dashboard tab. The server only
/// says how things are now, so the graphs start empty and fill while the tab is open (the web page does the same).
struct DashboardHistory: Equatable, Sendable {
    static let length = 60

    private(set) var sampledAt: Double = 0
    private(set) var cpu: [Double] = []
    private(set) var netIn: [Double] = []
    private(set) var netOut: [Double] = []

    mutating func add(_ system: SystemStats) {
        // the server hands the same reading to everyone asking within a second
        guard system.sampledAt != sampledAt else { return }
        sampledAt = system.sampledAt
        Self.append(system.cpu.usedPercent, to: &cpu)
        Self.append(system.network?.inBytesPerSecond ?? 0, to: &netIn)
        Self.append(system.network?.outBytesPerSecond ?? 0, to: &netOut)
    }

    private static func append(_ value: Double, to list: inout [Double]) {
        list.append(value)
        if list.count > length { list.removeFirst(list.count - length) }
    }
}
