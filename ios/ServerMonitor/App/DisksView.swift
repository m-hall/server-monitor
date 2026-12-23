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
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 12) {
                        Card {
                            VStack(alignment: .leading, spacing: 8) {
                                Toggle("Show system volumes", isOn: $showSystem)
                                HStack(alignment: .firstTextBaseline, spacing: 8) {
                                    Text(count).font(.footnote).foregroundStyle(.secondary)
                                    Spacer(minLength: 0)
                                    if let refresh = model.disksRefresh { RefreshedLabel(refresh: refresh) }
                                }
                            }
                        }
                        ForEach(model.disks) { drive in
                            DiskCard(model: model, drive: drive, showSystem: showSystem) { sheet = .limits(drive) }
                        }
                    }
                    .padding()
                }
                .background(Color(.systemGroupedBackground))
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
        return "\(model.disks.count) disk\(model.disks.count == 1 ? "" : "s"), \(mounted) of \(volumes.count) volumes mounted"
    }
}

/// When the whole list was last read. Tap it for how often that happens and the time to the next one, counted down.
private struct RefreshedLabel: View {
    let refresh: DisksRefresh
    @State private var showing = false

    var body: some View {
        Button { showing = true } label: {
            Text("Refreshed \(refresh.at.formatted(date: .omitted, time: .standard))").font(.footnote)
        }
        .buttonStyle(.borderless)
        .accessibilityHint("Says how often the list is read again")
        .infoPopover(isPresented: $showing) {
            TimelineView(.periodic(from: .now, by: 1)) { context in
                let left = refresh.next.timeIntervalSince(context.date)
                VStack(alignment: .leading, spacing: 6) {
                    Text("The whole list is read again every \(Format.refreshEvery(seconds: refresh.every)), when it is next asked for.")
                    Text(left > 0 ? "Next refresh in \(Format.countdown(seconds: left))" : "Next refresh: due, on the next request")
                        .foregroundStyle(.secondary)
                }
                .font(.subheadline)
            }
        }
    }
}

/// A drive as a card whose border is the colour of its zone: its symbol and name, the space it uses, and its volumes. A
/// drive with a nickname of its own is shown by it, and its real name goes small in the card's bottom right corner, before
/// the drive's id.
struct DiskCard: View {
    let model: ServerModel
    let drive: DiskDriveStatus
    let showSystem: Bool
    let limits: () -> Void

    private var busy: Bool { model.busy.contains(drive.id) }
    private var checked: String { Date(timeIntervalSince1970: drive.checkedAt / 1000).formatted(date: .omitted, time: .standard) }
    private var checkedAt: String { Date(timeIntervalSince1970: drive.checkedAt / 1000).formatted(date: .abbreviated, time: .standard) }

    var body: some View {
        let volumes = drive.volumes.filter { showSystem || !$0.system }
        let hidden = drive.volumes.count - volumes.count
        VStack(alignment: .leading, spacing: 10) {
            header
            FlowBadges(drive: drive)
            if drive.isDisconnected {
                Text("Disconnected. This is what was read from it at \(checkedAt); \(drive.keepsWhenDisconnected ? "it counts as stormy until it is plugged in again." : "its zone is the one it was last read in.")")
                    .font(.footnote).foregroundStyle(Color.offline)
            }
            space
            ForEach(volumes) { volume in
                Divider()
                VolumeRow(volume: volume, disconnected: drive.isDisconnected, busy: model.busy.contains(volume.id)) { mount in
                    Task { await model.setMounted(volume, of: drive, mount: mount) }
                }
            }
            foot(note: volumes.isEmpty
                 ? (hidden > 0 ? "Only system volumes (\(hidden) hidden)." : "No volumes on this disk.")
                 : hidden > 0 ? "\(hidden) system volume\(hidden == 1 ? "" : "s") hidden." : "")
        }
        .statusCard(drive.zone?.color ?? .secondary, padding: EdgeInsets(top: 15, leading: 15, bottom: 15, trailing: 15))
    }

    private var header: some View {
        HStack(alignment: .center, spacing: 10) {
            SymbolGlyph(choice: drive.symbolChoice)
            HStack(spacing: 6) {
                if !drive.hasCustomNickname {
                    Text(drive.label)
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .accessibilityLabel("Nickname \(drive.label)")
                }
                Text(drive.hasCustomNickname ? drive.label : drive.name).font(.headline)
            }
            Spacer(minLength: 8)
            Text(Format.bytes(drive.sizeBytes)).font(.subheadline).foregroundStyle(.secondary)
            if model.canEdit { IconButton(systemName: "pencil", label: "Edit", action: limits) }
            if busy {
                ProgressView().frame(width: 30, height: 28)
            } else {
                IconButton(systemName: "arrow.clockwise", label: "Refresh") { Task { await model.refreshDisk(drive) } }
                    .accessibilityHint("Reads this disk again. Checked \(checked).")
                    .contextMenu { Text("Checked \(checked)") }
            }
        }
    }

    /// The line at the card's foot: a note about the volumes on the left, and on the right a nicknamed drive's own name and,
    /// last, the drive's id.
    private func foot(note: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            if !note.isEmpty { Text(note).font(.footnote).foregroundStyle(.secondary) }
            Spacer(minLength: 0)
            Text([drive.hasCustomNickname ? drive.name : "", drive.id].filter { !$0.isEmpty }.joined(separator: " · "))
                .font(.footnote).foregroundStyle(.secondary)
                .multilineTextAlignment(.trailing)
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
            if let raid = drive.raid {
                Badge(["RAID", raid.level?.lowercased()].compactMap { $0 }.joined(separator: " "))
                    .accessibilityLabel("A RAID set made of \(raid.members) disk\(raid.members == 1 ? "" : "s"), shown as one drive")
                if let status = raid.status, status != "Online" { Badge(status) }
            }
            if drive.isDisconnected { Badge("disconnected", color: .offline) }
            if drive.tracked { Badge("tracked", color: .accentColor) }
        }
    }
}

struct VolumeRow: View {
    let volume: DiskVolume
    /// Its drive is unplugged: what is shown is a memory, and there is nothing to mount.
    var disconnected = false
    let busy: Bool
    let setMounted: (Bool) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(volume.name).font(.subheadline.weight(.medium))
                Text(volume.kind).font(.caption).foregroundStyle(.secondary)
                Spacer()
                Text(disconnected ? "Disconnected" : volume.mounted ? "Mounted" : "Not mounted")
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
            if !disconnected && (!volume.mounted || volume.unmountable) {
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
