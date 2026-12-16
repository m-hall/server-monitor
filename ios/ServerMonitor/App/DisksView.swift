import SwiftUI

struct DisksView: View {
    let model: ServerModel
    @Binding var sheet: DetailSheet?
    @Environment(\.scenePhase) private var scenePhase
    @State private var showSystem = false

    var body: some View {
        VStack(spacing: 0) {
            ConnectionNotices(model: model)
            if !model.hasLoadedDisks {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                List {
                    Section {
                        Toggle("Show system volumes", isOn: $showSystem)
                    } footer: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(count)
                            if let refresh = model.disksRefresh { RefreshSchedule(refresh: refresh) }
                        }
                    }
                    ForEach(model.disks) { drive in
                        DiskSection(model: model, drive: drive, showSystem: showSystem) { sheet = .limits(drive) }
                    }
                }
                .listStyle(.insetGrouped)
                .refreshable { await model.refreshDisks() }
            }
        }
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                Button("Refresh All", systemImage: "arrow.clockwise") { Task { await model.refreshAllDisks() } }
                    .disabled(model.busy.contains("all-disks"))
            }
        }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            await model.poll(.disks)
        }
    }

    private var count: String {
        let volumes = model.disks.flatMap(\.volumes)
        let mounted = volumes.filter(\.mounted).count
        if model.disks.isEmpty { return "No disks found." }
        return "\(model.disks.count) disk\(model.disks.count == 1 ? "" : "s"), \(mounted) of \(volumes.count) volumes mounted. The server reads its disks once an hour; refresh to see a change now."
    }
}

/// When the whole list was last read, how often that happens, and the time to the next one, counted down every second.
private struct RefreshSchedule: View {
    let refresh: DisksRefresh

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let left = refresh.next.timeIntervalSince(context.date)
            Text("Last full refresh \(refresh.at.formatted(date: .omitted, time: .standard)). Every \(Format.refreshEvery(seconds: refresh.every)), when the list is next asked for; "
                 + (left > 0 ? "next in \(Format.countdown(seconds: left))." : "due on the next request."))
        }
    }
}

struct DiskSection: View {
    let model: ServerModel
    let drive: DiskDriveStatus
    let showSystem: Bool
    let limits: () -> Void

    private var busy: Bool { model.busy.contains(drive.id) }

    var body: some View {
        let volumes = drive.volumes.filter { showSystem || !$0.system }
        let hidden = drive.volumes.count - volumes.count
        Section {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 6) {
                    Text(drive.label)
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .accessibilityLabel("Nickname \(drive.label)")
                    Text(drive.name).font(.headline)
                    Spacer(minLength: 0)
                }
                FlowBadges(drive: drive)
                Text("\(drive.id) · \(Format.bytes(drive.sizeBytes)) · checked \(Date(timeIntervalSince1970: drive.checkedAt / 1000).formatted(date: .omitted, time: .shortened))")
                    .font(.caption).foregroundStyle(.secondary)
                space
                HStack(spacing: 10) {
                    if model.canEdit { Button("Limits", action: limits).buttonStyle(.bordered) }
                    Button { Task { await model.refreshDisk(drive) } } label: { Text("Refresh") }
                        .buttonStyle(.bordered)
                        .disabled(busy)
                    if busy { ProgressView() }
                }
                .controlSize(.small)
            }
            .padding(.vertical, 4)

            if volumes.isEmpty {
                Text(hidden > 0 ? "Only system volumes (\(hidden) hidden)." : "No volumes on this disk.").font(.footnote).foregroundStyle(.secondary)
            }
            ForEach(volumes) { volume in
                VolumeRow(volume: volume, busy: model.busy.contains(volume.id)) { mount in
                    Task { await model.setMounted(volume, of: drive, mount: mount) }
                }
            }
            if hidden > 0 && !volumes.isEmpty {
                Text("\(hidden) system volume\(hidden == 1 ? "" : "s") hidden.").font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    @ViewBuilder
    private var space: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let zone = drive.zone { Badge(zone.title, color: zone.color).font(.footnote.weight(.semibold)) }
            if let used = drive.usedBytes, drive.sizeBytes > 0 {
                Text(Format.used(used, of: drive.sizeBytes)).font(.subheadline)
                Text("cloudy from \(Format.bytes(drive.cloudyFromBytes)) (\(Format.percent(drive.cloudyFromBytes, of: Double(drive.sizeBytes)))), stormy from \(Format.bytes(drive.stormyFromBytes)) (\(Format.percent(drive.stormyFromBytes, of: Double(drive.sizeBytes))))\(drive.customLimits ? "" : " · default limits")")
                    .font(.caption).foregroundStyle(.secondary)
                ZoneBar(drive: drive)
                if drive.usedUnknown > 0 {
                    Text("Leaves out \(drive.usedUnknown) volume\(drive.usedUnknown == 1 ? "" : "s") that \(drive.usedUnknown == 1 ? "is" : "are") not mounted, so \(drive.usedUnknown == 1 ? "its" : "their") use is not known.")
                        .font(.caption).foregroundStyle(.secondary)
                }
            } else {
                Text("How much of this drive is used is not known.").font(.subheadline).foregroundStyle(.secondary)
            }
        }
    }
}

/// "internal · SSD · Apple Fabric · tracked" under a drive's name.
struct FlowBadges: View {
    let drive: DiskDriveStatus

    var body: some View {
        let labels = [drive.internal ? "internal" : "external", drive.solidState.map { $0 ? "SSD" : "hard drive" }, drive.protocol].compactMap { $0 }.filter { !$0.isEmpty }
        HStack(spacing: 6) {
            ForEach(labels, id: \.self) { Badge($0) }
            if drive.tracked { Badge("tracked", color: .accentColor) }
        }
    }
}

struct VolumeRow: View {
    let volume: DiskVolume
    let busy: Bool
    let setMounted: (Bool) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(volume.name).font(.subheadline.weight(.medium))
                Text(volume.kind).font(.caption).foregroundStyle(.secondary)
                Spacer()
                Text(volume.mounted ? "Mounted" : "Not mounted")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(volume.mounted ? Color.online : .secondary)
            }
            if let mount = volume.mountPoint { Text(mount).font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle) }
            if let used = volume.usedBytes, volume.sizeBytes > 0 {
                ProgressView(value: Double(min(used, volume.sizeBytes)), total: Double(volume.sizeBytes))
                    .tint(Double(used) / Double(volume.sizeBytes) > 0.9 ? Color.offline : Double(used) / Double(volume.sizeBytes) > 0.75 ? Color.starting : Color.online)
            }
            HStack(spacing: 14) {
                stat("Used", volume.usedBytes)
                stat("Free", volume.freeBytes)
                stat("Size", volume.sizeBytes > 0 ? volume.sizeBytes : nil)
                if volume.shared { Text("shared").font(.caption2).foregroundStyle(.tertiary) }
            }
            if !volume.mounted || volume.unmountable {
                HStack(spacing: 10) {
                    Button(volume.mounted ? "Unmount" : "Mount") { setMounted(!volume.mounted) }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(busy)
                    if busy { ProgressView() }
                }
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }

    private func stat(_ label: String, _ bytes: Int64?) -> some View {
        Text("\(label) \(bytes.map(Format.bytes) ?? "—")").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
    }
}
