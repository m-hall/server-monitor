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

/// A card whose border is the colour of the status it shows (as on the web dashboard), pulsing while that is "starting".
/// The colour says it for the eye; whoever shows a card says the same in words for VoiceOver.
struct StatusCardModifier: ViewModifier {
    var color: Color
    var pulsing: Bool
    var padding: EdgeInsets
    @State private var dim = false

    func body(content: Content) -> some View {
        content
            .padding(padding)
            .background(RoundedRectangle(cornerRadius: 12).fill(Color(.secondarySystemGroupedBackground)))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(color, lineWidth: 2).opacity(pulsing && dim ? 0.25 : 1))
            .animation(pulsing ? .easeInOut(duration: 1).repeatForever(autoreverses: true) : .default, value: dim)
            .onChange(of: pulsing, initial: true) { _, pulsing in dim = pulsing }
    }
}

extension View {
    func statusCard(_ color: Color, pulsing: Bool = false, padding: EdgeInsets = EdgeInsets(top: 12, leading: 14, bottom: 12, trailing: 14)) -> some View {
        modifier(StatusCardModifier(color: color, pulsing: pulsing, padding: padding))
    }

    /// A small box of words that opens over this view when `isPresented`, as a speech bubble even on a phone: what the web
    /// page shows in a tooltip.
    func infoPopover<Content: View>(isPresented: Binding<Bool>, @ViewBuilder content: @escaping () -> Content) -> some View {
        popover(isPresented: isPresented) {
            content()
                .padding()
                .frame(maxWidth: 300, alignment: .leading)
                .presentationCompactAdaptation(.popover)
        }
    }
}

// MARK: - Symbols and icons

/// A symbol drawn at the size of an app icon.
struct SymbolGlyph: View {
    var choice: SymbolChoice
    var size: CGFloat = 28

    var body: some View {
        Image(systemName: choice.systemName)
            .font(.system(size: size * 0.72, weight: .regular))
            .foregroundStyle(.secondary)
            .frame(width: size, height: size)
            .accessibilityLabel(choice.label)
    }
}

/// The icon of the Mac app a service is, fetched from the server once and kept. Its place is held while it comes, so that
/// nothing jumps (and so there is a view for the fetch to hang from: SwiftUI never runs a task on an empty one).
struct AppIconImage: View {
    let model: ServerModel
    let id: String
    var size: CGFloat = 28

    var body: some View {
        ZStack {
            Color.clear
            if let image = model.appIcons[id] {
                Image(uiImage: image).resizable().scaledToFit().accessibilityHidden(true)
            }
        }
        .frame(width: size, height: size)
        .task(id: id) { await model.loadAppIcon(id) }
    }
}

/// What shows beside a service: the symbol chosen for it, else the icon of the app it is, else nothing.
struct ServiceIcon: View {
    let model: ServerModel
    let id: String
    let symbol: String?
    let hasAppIcon: Bool
    var size: CGFloat = 28

    var body: some View {
        if let choice = Symbols.forService(symbol) {
            SymbolGlyph(choice: choice, size: size)
        } else if hasAppIcon {
            AppIconImage(model: model, id: id, size: size)
        }
    }
}

/// A button that shows only an icon, named for VoiceOver and the long-press of a pointer.
struct IconButton: View {
    var systemName: String
    var label: String
    var tint: Color? = nil
    var prominent = false
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: systemName).font(.footnote.weight(.semibold)).frame(width: 18, height: 18)
        }
        .buttonStyle(.bordered)
        .modifier(ProminentIf(prominent))
        .tint(tint)
        .controlSize(.small)
        .accessibilityLabel(label)
    }
}

private struct ProminentIf: ViewModifier {
    var prominent: Bool
    init(_ prominent: Bool) { self.prominent = prominent }

    @ViewBuilder
    func body(content: Content) -> some View {
        if prominent { content.buttonStyle(.borderedProminent) } else { content }
    }
}

/// A form section for choosing a symbol. It stays folded away until asked for, and says what is chosen on its first line.
/// "Automatic" is on a line of its own above the symbols, and shows what it would give, so that it can be told from them.
struct SymbolPickerSection<Automatic: View>: View {
    let choices: [SymbolChoice]
    /// The id of the symbol chosen, or blank for Automatic.
    @Binding var selection: String
    /// What Automatic comes to, in a few words.
    let automaticNote: String
    let hint: String
    /// A drawing of what Automatic would give, if there is one.
    @ViewBuilder let automaticIcon: () -> Automatic
    @State private var expanded = false

    private var chosen: SymbolChoice? { choices.first { $0.id == selection } }

    var body: some View {
        Section {
            DisclosureGroup(isExpanded: $expanded) {
                Button { selection = "" } label: {
                    HStack(spacing: 10) {
                        automaticIcon().foregroundStyle(.secondary)
                        VStack(alignment: .leading, spacing: 1) {
                            Text("Automatic")
                            Text(automaticNote).font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer(minLength: 0)
                        if chosen == nil { Image(systemName: "checkmark").foregroundStyle(Color.accentColor) }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .foregroundStyle(.primary)
                .accessibilityAddTraits(chosen == nil ? .isSelected : [])

                LazyVGrid(columns: [GridItem(.adaptive(minimum: 44), spacing: 8)], spacing: 8) {
                    ForEach(choices) { choice in
                        let selected = choice.id == selection
                        Button { selection = choice.id } label: {
                            Image(systemName: choice.systemName)
                                .font(.title3)
                                .frame(maxWidth: .infinity, minHeight: 44)
                                .background(RoundedRectangle(cornerRadius: 8).strokeBorder(selected ? Color.accentColor : Color.secondary.opacity(0.3), lineWidth: selected ? 2 : 1))
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.borderless)
                        .foregroundStyle(.primary)
                        .accessibilityLabel(choice.label)
                        .accessibilityAddTraits(selected ? .isSelected : [])
                    }
                }
                .padding(.vertical, 4)
            } label: {
                HStack {
                    Text("Symbol")
                    Spacer()
                    HStack(spacing: 6) {
                        if let chosen {
                            Image(systemName: chosen.systemName)
                            Text(chosen.label)
                        } else {
                            automaticIcon()
                            Text("Automatic")
                        }
                    }
                    .foregroundStyle(.secondary)
                    .font(.subheadline)
                }
            }
        } footer: {
            if expanded { Text(hint) }
        }
    }
}

extension SymbolPickerSection where Automatic == EmptyView {
    init(choices: [SymbolChoice], selection: Binding<String>, automaticNote: String, hint: String) {
        self.init(choices: choices, selection: selection, automaticNote: automaticNote, hint: hint) { EmptyView() }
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

/// How full a drive is: the three zones as one bar, with a marker where the drive is now. `compact` is the thinner bar a
/// dashboard tile has.
struct ZoneBar: View {
    var usedBytes: Int64?
    var sizeBytes: Int64
    var cloudyFromBytes: Double
    var stormyFromBytes: Double
    var zone: SpaceZone?
    var compact = false

    /// How tall the thinner bar is, for a tile that keeps room for one it doesn't have.
    static let compactHeight: CGFloat = 14

    init(drive: DiskDriveStatus) {
        self.init(usedBytes: drive.usedBytes, sizeBytes: drive.sizeBytes, cloudyFromBytes: drive.cloudyFromBytes,
                  stormyFromBytes: drive.stormyFromBytes, zone: drive.zone)
    }

    init(usedBytes: Int64?, sizeBytes: Int64, cloudyFromBytes: Double, stormyFromBytes: Double, zone: SpaceZone?, compact: Bool = false) {
        self.usedBytes = usedBytes
        self.sizeBytes = sizeBytes
        self.cloudyFromBytes = cloudyFromBytes
        self.stormyFromBytes = stormyFromBytes
        self.zone = zone
        self.compact = compact
    }

    var body: some View {
        let barHeight: CGFloat = compact ? 6 : 10
        let markerHeight: CGFloat = compact ? Self.compactHeight - 2 : 16
        GeometryReader { geometry in
            let size = Double(sizeBytes)
            let clamp = { (bytes: Double) in size > 0 ? min(1, max(0, bytes / size)) : 0 }
            let cloudy = clamp(cloudyFromBytes)
            let stormy = clamp(stormyFromBytes)
            let used = clamp(Double(usedBytes ?? 0))
            let width = geometry.size.width
            ZStack(alignment: .leading) {
                HStack(spacing: 0) {
                    Rectangle().fill(Color.online.opacity(0.4)).frame(width: width * cloudy)
                    Rectangle().fill(Color.starting.opacity(0.4)).frame(width: width * max(0, stormy - cloudy))
                    Rectangle().fill(Color.offline.opacity(0.4)).frame(width: width * max(0, 1 - stormy))
                }
                .clipShape(RoundedRectangle(cornerRadius: barHeight / 2))
                .frame(height: barHeight)
                RoundedRectangle(cornerRadius: 2)
                    .fill(Color.primary)
                    .frame(width: 4, height: markerHeight)
                    .offset(x: min(max(0, width * used - 2), width - 4))
            }
            .frame(maxHeight: .infinity)
        }
        .frame(height: markerHeight + 2)
        .accessibilityElement()
        .accessibilityLabel("Space used")
        .accessibilityValue(usedBytes.map { "\(Format.used($0, of: sizeBytes)), \(zone?.rawValue ?? "")" } ?? "not known")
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
