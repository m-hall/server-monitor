import AppKit

enum Icons {
    /// The menu bar image (macos/Resources/serverTemplate.png and @2x). The "Template" in the name makes macOS treat
    /// it as a template image: only its shape counts, and it's coloured to suit the menu bar.
    private static func glyph() -> NSImage? {
        NSImage(named: "serverTemplate")
    }

    /// The menu bar icon, adapting to light/dark menu bars, with a small status dot when there's something to report.
    static func statusIcon(dot: NSColor?) -> NSImage {
        guard let glyph = glyph() else {
            // not running from the app bundle (or the image is missing): fall back to a system symbol
            return fallbackIcon(dot: dot)
        }
        guard let dot else {
            let image = glyph.copy() as! NSImage
            image.isTemplate = true
            return image
        }
        // same footprint as the plain icon, plus room on the right for the dot, so the glyph never changes size
        let canvas = NSSize(width: glyph.size.width + 5, height: max(18, glyph.size.height))
        let image = NSImage(size: canvas, flipped: false) { rect in
            // a coloured (non-template) image has to do its own tinting: draw the glyph, then colour just its pixels.
            // The colour is resolved inside the handler so it follows the current (light/dark) appearance.
            let area = NSRect(x: 0, y: (rect.height - glyph.size.height) / 2, width: glyph.size.width, height: glyph.size.height)
            glyph.draw(in: area)
            NSColor.labelColor.set()
            area.fill(using: .sourceAtop)
            dot.setFill()
            NSBezierPath(ovalIn: NSRect(x: rect.width - 8, y: 1, width: 7, height: 7)).fill()
            return true
        }
        image.isTemplate = false
        return image
    }

    /// The server-rack symbol, for when the line drawing isn't available.
    private static func fallbackIcon(dot: NSColor?) -> NSImage {
        let sizeConfig = NSImage.SymbolConfiguration(pointSize: 15, weight: .regular)
        let symbol = NSImage(systemSymbolName: "server.rack", accessibilityDescription: "Server Monitor")
        guard let base = symbol?.withSymbolConfiguration(sizeConfig) else { return NSImage(size: NSSize(width: 18, height: 18)) }
        guard let dot else {
            base.isTemplate = true
            return base
        }
        let canvas = NSSize(width: base.size.width + 5, height: max(18, base.size.height))
        let image = NSImage(size: canvas, flipped: false) { rect in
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
