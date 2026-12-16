import SwiftUI

// The colours the web dashboard uses (public/style.css), so a service looks the same on every screen it's seen on.
extension Color {
    init(light: UInt32, dark: UInt32) {
        self.init(uiColor: UIColor { traits in
            let hex = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(red: CGFloat((hex >> 16) & 0xff) / 255, green: CGFloat((hex >> 8) & 0xff) / 255, blue: CGFloat(hex & 0xff) / 255, alpha: 1)
        })
    }

    static let online = Color(light: 0x1a9b52, dark: 0x3ecf7d)
    static let offline = Color(light: 0xd92d20, dark: 0xff6b5e)
    static let starting = Color(light: 0xd98a00, dark: 0xf5b83d)
}

extension ServiceStatus {
    var color: Color {
        switch self {
        case .online: return .online
        case .offline: return .offline
        case .starting, .unresponsive: return .starting
        case .unknown: return .secondary
        }
    }
}

extension Health {
    var color: Color {
        switch self {
        case .ok: return .online
        case .warning: return .starting
        case .problem: return .offline
        case .none, .unknown: return .secondary
        }
    }

    var label: String {
        switch self {
        case .ok: return "Everything is fine"
        case .warning: return "Needs a look"
        case .problem: return "Has a problem"
        case .none: return "Nothing to report"
        case .unknown: return "Status unknown"
        }
    }
}

extension SpaceZone {
    var color: Color {
        switch self {
        case .sunny: return .online
        case .cloudy: return .starting
        case .stormy: return .offline
        }
    }

    var title: String {
        switch self {
        case .sunny: return "☀️ Sunny"
        case .cloudy: return "☁️ Cloudy"
        case .stormy: return "⛈️ Stormy"
        }
    }
}

struct StatusDot: View {
    var color: Color
    var pulsing = false
    @State private var dim = false

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: 12, height: 12)
            .opacity(pulsing && dim ? 0.3 : 1)
            .animation(pulsing ? .easeInOut(duration: 1).repeatForever(autoreverses: true) : .default, value: dim)
            .onAppear { if pulsing { dim = true } }
            .accessibilityHidden(true)
    }
}

struct Badge: View {
    var text: String
    var color: Color = .secondary

    init(_ text: String, color: Color = .secondary) {
        self.text = text
        self.color = color
    }

    var body: some View {
        Text(text)
            .font(.caption2)
            .foregroundStyle(color)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(Capsule().fill(color.opacity(0.12)))
            .overlay(Capsule().stroke(color.opacity(0.35), lineWidth: 0.5))
    }
}

/// How full a drive is: the three zones as one bar, with a marker where the drive is now.
struct ZoneBar: View {
    var drive: DiskDriveStatus

    var body: some View {
        GeometryReader { geometry in
            let size = Double(drive.sizeBytes)
            let clamp = { (bytes: Double) in size > 0 ? min(1, max(0, bytes / size)) : 0 }
            let cloudy = clamp(drive.cloudyFromBytes)
            let stormy = clamp(drive.stormyFromBytes)
            let used = clamp(Double(drive.usedBytes ?? 0))
            let width = geometry.size.width
            ZStack(alignment: .leading) {
                HStack(spacing: 0) {
                    Rectangle().fill(Color.online.opacity(0.4)).frame(width: width * cloudy)
                    Rectangle().fill(Color.starting.opacity(0.4)).frame(width: width * max(0, stormy - cloudy))
                    Rectangle().fill(Color.offline.opacity(0.4)).frame(width: width * max(0, 1 - stormy))
                }
                .clipShape(RoundedRectangle(cornerRadius: 5))
                .frame(height: 10)
                RoundedRectangle(cornerRadius: 2)
                    .fill(Color.primary)
                    .frame(width: 4, height: 16)
                    .offset(x: min(max(0, width * used - 2), width - 4))
            }
            .frame(maxHeight: .infinity)
        }
        .frame(height: 18)
        .accessibilityElement()
        .accessibilityLabel("Space used")
        .accessibilityValue(drive.usedBytes.map { "\(Format.used($0, of: drive.sizeBytes)), \(drive.zone?.rawValue ?? "")" } ?? "not known")
    }
}

/// A message from the last action that went wrong, with a way to dismiss it.
struct BannerView: View {
    var message: String
    var onDismiss: (() -> Void)?

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(Color.offline)
            Text(message).font(.footnote).frame(maxWidth: .infinity, alignment: .leading)
            if let onDismiss {
                Button(action: onDismiss) { Image(systemName: "xmark").font(.footnote.weight(.semibold)) }
                    .buttonStyle(.borderless)
                    .accessibilityLabel("Dismiss")
            }
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 10).fill(Color.offline.opacity(0.12)))
        .padding(.horizontal)
        .padding(.top, 6)
    }
}

/// Text that shows an error under a form, and nothing when there isn't one.
struct FormError: View {
    var message: String?
    var body: some View {
        if let message {
            Text(message).font(.footnote).foregroundStyle(Color.offline).accessibilityAddTraits(.isStaticText)
        }
    }
}

/// A form section that folds away behind its title. The footer is only shown while it's open.
struct CollapsibleSection<Content: View, Footer: View>: View {
    let title: String
    @State private var expanded: Bool
    @ViewBuilder let content: () -> Content
    @ViewBuilder let footer: () -> Footer

    init(_ title: String, expanded: Bool, @ViewBuilder content: @escaping () -> Content, @ViewBuilder footer: @escaping () -> Footer) {
        self.title = title
        _expanded = State(initialValue: expanded)
        self.content = content
        self.footer = footer
    }

    var body: some View {
        Section {
            DisclosureGroup(title, isExpanded: $expanded, content: content)
        } footer: {
            if expanded { footer() }
        }
    }
}

extension CollapsibleSection where Footer == EmptyView {
    init(_ title: String, expanded: Bool, @ViewBuilder content: @escaping () -> Content) {
        self.init(title, expanded: expanded, content: content) { EmptyView() }
    }
}

extension View {
    /// The kind of text field a command or an id wants: no capital letters, no corrections.
    func literalInput() -> some View {
        textInputAutocapitalization(.never).autocorrectionDisabled()
    }
}

/// The dropdown at the right of a service's or drive's editor: whether it counts toward the server's status (Tracked) or
/// is only looked at (Observe only).
struct TrackingMenu: View {
    @Binding var tracked: Bool

    var body: some View {
        Picker("Status", selection: $tracked) {
            Text("Tracked").tag(true)
            Text("Observe only").tag(false)
        }
        .pickerStyle(.menu)
        .accessibilityLabel("Status")
    }
}
