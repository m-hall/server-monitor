import AppKit

enum Icons {
    /// The server-rack symbol, adapting to light/dark menu bars, with a small status dot when there's something to report.
    static func statusIcon(dot: NSColor?) -> NSImage {
        let sizeConfig = NSImage.SymbolConfiguration(pointSize: 15, weight: .regular)
        let symbol = NSImage(systemSymbolName: "server.rack", accessibilityDescription: "Server Monitor")
        guard let base = symbol?.withSymbolConfiguration(sizeConfig) else { return NSImage(size: NSSize(width: 18, height: 18)) }
        guard let dot else {
            base.isTemplate = true
            return base
        }
        // same footprint as the plain icon, plus room on the right for the dot, so the symbol never changes size
        let canvas = NSSize(width: base.size.width + 5, height: max(18, base.size.height))
        let image = NSImage(size: canvas, flipped: false) { rect in
            // created inside the handler so the colour is resolved for the current (light/dark) appearance
            // (.applying keeps the point size; a bare palette configuration would reset it and shrink the symbol)
            let colored = sizeConfig.applying(NSImage.SymbolConfiguration(paletteColors: [.labelColor]))
            let tinted = symbol?.withSymbolConfiguration(colored) ?? base
            let size = base.size
            tinted.draw(in: NSRect(x: 0, y: (rect.height - size.height) / 2, width: size.width, height: size.height))
            dot.setFill()
            NSBezierPath(ovalIn: NSRect(x: rect.width - 8, y: 1, width: 7, height: 7)).fill()
            return true
        }
        image.isTemplate = false
        return image
    }

    static func dotImage(_ color: NSColor) -> NSImage {
        let image = NSImage(size: NSSize(width: 10, height: 10), flipped: false) { rect in
            color.setFill()
            NSBezierPath(ovalIn: rect.insetBy(dx: 1, dy: 1)).fill()
            return true
        }
        image.isTemplate = false
        return image
    }
}
