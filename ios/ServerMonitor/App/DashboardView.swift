import SwiftUI

/// The first tab: how the Mac is doing (CPU, memory, network, load, uptime), and everything that counts toward its status.
struct DashboardView: View {
    let model: ServerModel
    @Environment(\.scenePhase) private var scenePhase
    /// Whether the tab opens with the status summary. A choice for this device, made in Settings.
    @AppStorage(DashboardPreferences.showSummaryKey) private var showSummary = true

    var body: some View {
        VStack(spacing: 0) {
            ConnectionNotices(model: model)
            if let dashboard = model.dashboard {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        if showSummary { StatusHero(status: dashboard.status) }
                        CountedTiles(model: model, status: dashboard.status)
                        SectionTitle(text: "This Mac", detail: [dashboard.system.hostname, dashboard.system.system, dashboard.system.chip]
                            .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · "))
                        LazyVGrid(columns: [GridItem(.adaptive(minimum: 280), spacing: 12, alignment: .top)], spacing: 12) {
                            CPUTile(system: dashboard.system, history: model.history)
                            MemoryTile(memory: dashboard.system.memory)
                            if let network = dashboard.system.network {
                                NetworkTile(network: network, history: model.history)
                            }
                            LoadTile(system: dashboard.system)
                            UptimeTile(system: dashboard.system)
                        }
                    }
                    .padding()
                }
                .background(Color(.systemGroupedBackground))
                .refreshable { await model.refreshDashboard() }
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            await model.poll(.dashboard)
        }
    }
}

private struct SectionTitle: View {
    var text: String
    var detail: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(text).font(.headline)
            if let detail, !detail.isEmpty { Text(detail).font(.footnote).foregroundStyle(.secondary) }
        }
        .padding(.top, 8)
        .accessibilityAddTraits(.isHeader)
    }
}

/// A card on the grouped background, which is what every tile and list here sits on.
struct Card<Content: View>: View {
    @ViewBuilder var content: Content

    var body: some View {
        content
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding()
            .background(RoundedRectangle(cornerRadius: 12).fill(Color(.secondarySystemGroupedBackground)))
    }
}

private struct StatusHero: View {
    let status: StatusSummary

    var body: some View {
        Card {
            HStack(spacing: 14) {
                Circle().fill(status.health.color).frame(width: 20, height: 20).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(status.health.label).font(.title2.weight(.semibold))
                    Text(status.headline).font(.subheadline).foregroundStyle(.secondary)
                }
            }
            .accessibilityElement(children: .combine)
        }
    }
}

// MARK: - Tiles

private struct StatTile<Content: View>: View {
    var label: String
    var value: String?
    var detail: String?
    @ViewBuilder var content: Content

    var body: some View {
        Card {
            VStack(alignment: .leading, spacing: 6) {
                Text(label).font(.subheadline).foregroundStyle(.secondary)
                if let value { Text(value).font(.system(.largeTitle, design: .default, weight: .semibold)).monospacedDigit() }
                if let detail { Text(detail).font(.footnote).foregroundStyle(.secondary) }
                content
            }
        }
    }
}

/// A bar that fills as the amount nears its limit: orange from three quarters, red from nine tenths.
private struct GaugeBar: View {
    var fraction: Double
    var label: String

    var body: some View {
        let f = min(1, max(0, fraction))
        ProgressView(value: f)
            .tint(f >= 0.9 ? Color.offline : f >= 0.75 ? Color.starting : Color.accentColor)
            .accessibilityLabel(label)
            .accessibilityValue(Format.share(f * 100))
    }
}

/// A line of the last readings, newest at the right edge; `maximum` is what the top of the graph stands for.
private struct Sparkline: View {
    var lines: [(values: [Double], color: Color)]
    var maximum: Double
    var label: String

    var body: some View {
        Canvas { context, size in
            var base = Path()
            base.move(to: CGPoint(x: 0, y: size.height - 0.5))
            base.addLine(to: CGPoint(x: size.width, y: size.height - 0.5))
            context.stroke(base, with: .color(.secondary.opacity(0.3)), lineWidth: 1)
            let step = size.width / CGFloat(DashboardHistory.length - 1)
            for line in lines where line.values.count >= 2 {
                let left = size.width - CGFloat(line.values.count - 1) * step
                var path = Path()
                for (i, value) in line.values.enumerated() {
                    let point = CGPoint(x: left + CGFloat(i) * step, y: size.height - 3 - CGFloat(min(1, value / maximum)) * (size.height - 6))
                    if i == 0 { path.move(to: point) } else { path.addLine(to: point) }
                }
                context.stroke(path, with: .color(line.color), style: StrokeStyle(lineWidth: 2, lineCap: .round, lineJoin: .round))
            }
        }
        .frame(height: 32)
        .accessibilityElement()
        .accessibilityLabel(label)
    }
}

private struct CPUTile: View {
    let system: SystemStats
    let history: DashboardHistory

    var body: some View {
        let cpu = system.cpu
        StatTile(label: "CPU", value: Format.share(cpu.usedPercent),
                 detail: "\(Format.share(cpu.userPercent)) programs · \(Format.share(cpu.systemPercent)) system · \(system.cores) cores") {
            GaugeBar(fraction: cpu.usedPercent / 100, label: "CPU in use")
            Sparkline(lines: [(history.cpu, Color.accentColor)], maximum: 100,
                      label: "CPU use over the last \(history.cpu.count) readings: now \(Format.share(cpu.usedPercent)), highest \(Format.share(history.cpu.max() ?? 0))")
        }
    }
}

private struct MemoryTile: View {
    let memory: SystemStats.Memory

    var body: some View {
        StatTile(label: "Memory", value: Format.bytes(memory.usedBytes),
                 detail: "of \(Format.bytes(memory.totalBytes)) (\(Format.percent(Double(memory.usedBytes), of: Double(memory.totalBytes))))") {
            if let app = memory.appBytes, let wired = memory.wiredBytes, let compressed = memory.compressedBytes {
                let parts: [(name: String, bytes: Int64, opacity: Double)] = [("App", app, 1), ("Wired", wired, 0.65), ("Compressed", compressed, 0.35)]
                SegmentedBar(parts: parts.map { (Double($0.bytes), $0.opacity) }, total: Double(memory.totalBytes))
                    .accessibilityLabel("\(Format.bytes(memory.usedBytes)) of \(Format.bytes(memory.totalBytes)) in use: \(parts.map { "\($0.name) \(Format.bytes($0.bytes))" }.joined(separator: ", "))")
                HStack(spacing: 14) {
                    ForEach(parts, id: \.name) { part in
                        HStack(spacing: 5) {
                            RoundedRectangle(cornerRadius: 2).fill(Color.accentColor.opacity(part.opacity)).frame(width: 10, height: 10)
                            Text("\(part.name) \(Format.bytes(part.bytes))").font(.caption).foregroundStyle(.secondary).monospacedDigit()
                        }
                    }
                }
                .accessibilityHidden(true)
                if let cached = memory.cachedBytes {
                    Text("\(Format.bytes(cached)) more is cached files, which are given back when something needs the space.")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            } else {
                GaugeBar(fraction: Double(memory.usedBytes) / Double(max(1, memory.totalBytes)), label: "Memory in use")
            }
            if let used = memory.swapUsedBytes, let total = memory.swapTotalBytes {
                Text("Swap: \(Format.bytes(used)) of \(Format.bytes(total))").font(.footnote).foregroundStyle(.secondary)
            }
        }
    }
}

/// Parts of one whole, side by side with a small gap: each is a share of `total`, and the rest is left empty.
private struct SegmentedBar: View {
    var parts: [(bytes: Double, opacity: Double)]
    var total: Double

    var body: some View {
        GeometryReader { geometry in
            HStack(spacing: 2) {
                ForEach(parts.indices, id: \.self) { i in
                    Rectangle().fill(Color.accentColor.opacity(parts[i].opacity))
                        .frame(width: max(0, geometry.size.width * parts[i].bytes / max(1, total)))
                }
                Spacer(minLength: 0)
            }
            .frame(maxHeight: .infinity)
            .background(Capsule().fill(Color.secondary.opacity(0.15)))
            .clipShape(Capsule())
        }
        .frame(height: 8)
        .accessibilityElement()
    }
}

private struct NetworkTile: View {
    let network: SystemStats.Network
    let history: DashboardHistory

    var body: some View {
        let maximum = max(10_000, history.netIn.max() ?? 0, history.netOut.max() ?? 0)
        StatTile(label: "Network", value: nil, detail: nil) {
            rate("Down", network.inBytesPerSecond)
            rate("Up", network.outBytesPerSecond)
            Sparkline(lines: [(history.netIn, Color.accentColor), (history.netOut, Color.secondary)], maximum: maximum,
                      label: "Network speed over the last \(history.netIn.count) readings: down \(Format.rate(network.inBytesPerSecond)), up \(Format.rate(network.outBytesPerSecond)), busiest \(Format.rate(maximum))")
            Text("Since the Mac started: \(Format.bytes(network.inTotalBytes)) down, \(Format.bytes(network.outTotalBytes)) up")
                .font(.footnote).foregroundStyle(.secondary)
        }
    }

    private func rate(_ name: String, _ bytesPerSecond: Double) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(name).font(.footnote).foregroundStyle(.secondary)
            Spacer()
            Text(Format.rate(bytesPerSecond)).font(.title3.weight(.semibold)).monospacedDigit()
        }
        .accessibilityElement(children: .combine)
    }
}

private struct LoadTile: View {
    let system: SystemStats

    var body: some View {
        let load = system.loadAverage + [0, 0, 0]
        StatTile(label: "Load average", value: String(format: "%.2f", load[0]),
                 detail: "\(String(format: "%.2f", load[1])) over 5 min · \(String(format: "%.2f", load[2])) over 15 min") {
            GaugeBar(fraction: load[0] / Double(max(1, system.cores)), label: "Load against the number of cores")
            Text("\(system.cores) cores: a load of \(system.cores) keeps all of them busy.").font(.footnote).foregroundStyle(.secondary)
        }
    }
}

private struct UptimeTile: View {
    let system: SystemStats

    var body: some View {
        let since = Date().addingTimeInterval(-system.uptimeSeconds)
        StatTile(label: "Uptime", value: Format.duration(seconds: system.uptimeSeconds),
                 detail: "Up since \(since.formatted(date: .abbreviated, time: .shortened))") {
            if let count = system.processCount { Text("\(count) processes running").font(.footnote).foregroundStyle(.secondary) }
        }
    }
}

// MARK: - What counts

/// The services that aren't observe only and the drives that are tracked, each a small tile by its name (a drive by its
/// nickname) with the colour of its status as the border, the worst first. Tap a tile for its whole name and what it says.
private struct CountedTiles: View {
    let model: ServerModel
    let status: StatusSummary

    var body: some View {
        let tiles = Summary.tiles(for: status)
        VStack(alignment: .leading, spacing: 8) {
            if !tiles.isEmpty {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 150), spacing: 8, alignment: .top)], spacing: 8) {
                    ForEach(tiles) { tile in CountedTile(model: model, tile: tile) }
                }
            }
            if tiles.isEmpty {
                note("Nothing yet. Add a service on the Services tab, or track a drive from its Limits on the Disks tab.")
            }
            if let error = status.disksError {
                note("Tracked drives are left out for now: \(error)", color: .offline)
            }
        }
    }

    private func note(_ text: String, color: Color = .secondary) -> some View {
        Text(text).font(.footnote).foregroundStyle(color)
    }
}

private struct CountedTile: View {
    let model: ServerModel
    let tile: StatusTile
    @State private var showing = false

    private var color: Color {
        switch tile.source {
        case .service(let service): return service.status.color
        case .drive(let disk): return disk.zone?.color ?? .secondary
        }
    }

    var body: some View {
        Button { showing = true } label: {
            VStack(spacing: 8) {
                HStack(spacing: 8) {
                    icon
                    Text(tile.label).font(.subheadline).lineLimit(1).truncationMode(.tail)
                    Spacer(minLength: 0)
                }
                .frame(minHeight: 20) // the icon's height, so a tile without one is as tall
                foot
            }
            .foregroundStyle(.primary)
            .statusCard(color, pulsing: pulsing, padding: EdgeInsets(top: 7, leading: 10, bottom: 7, trailing: 10))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(tile.label), \(tile.state)")
        .accessibilityHint("Shows the details")
        .infoPopover(isPresented: $showing) {
            VStack(alignment: .leading, spacing: 4) {
                Text(tile.title).font(.headline)
                Text(tile.detail).font(.subheadline).foregroundStyle(.secondary)
            }
        }
    }

    /// Under the name: a drive's zone bar (once the server has said where the zones start) or a service's ports. Every tile
    /// keeps the same room for it, empty or not, so the tiles are all one size.
    @ViewBuilder
    private var foot: some View {
        switch tile.source {
        case .drive(let disk):
            if disk.isDisconnected {
                Text("disconnected").font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                    .frame(maxWidth: .infinity, minHeight: ZoneBar.compactHeight, alignment: .leading)
            } else if let used = disk.usedBytes, disk.sizeBytes > 0, let cloudy = disk.cloudyFromBytes, let stormy = disk.stormyFromBytes {
                ZoneBar(usedBytes: used, sizeBytes: disk.sizeBytes, cloudyFromBytes: cloudy, stormyFromBytes: stormy, zone: disk.zone, compact: true)
            } else {
                Color.clear.frame(height: ZoneBar.compactHeight)
            }
        case .service(let service):
            if let ports = service.portsLabel {
                Text(ports).font(.caption2).foregroundStyle(.secondary).lineLimit(1).truncationMode(.tail)
                    .frame(maxWidth: .infinity, minHeight: ZoneBar.compactHeight, alignment: .leading)
            } else {
                Color.clear.frame(height: ZoneBar.compactHeight)
            }
        }
    }

    private var pulsing: Bool {
        if case .service(let service) = tile.source { return service.status == .starting }
        return false
    }

    @ViewBuilder
    private var icon: some View {
        switch tile.source {
        case .service(let service):
            ServiceIcon(model: model, id: service.id, symbol: service.symbol, hasAppIcon: service.hasAppIcon, size: 20)
        case .drive(let disk):
            SymbolGlyph(choice: disk.symbolChoice, size: 20)
        }
    }
}

/// Choices about how the app looks on this device, kept in its settings.
enum DashboardPreferences {
    static let showSummaryKey = "showSummary"

    static var showSummary: Bool {
        get { UserDefaults.standard.object(forKey: showSummaryKey) as? Bool ?? true }
        set { UserDefaults.standard.set(newValue, forKey: showSummaryKey) }
    }
}
