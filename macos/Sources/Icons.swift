import AppKit

enum Icons {
    /// The menu bar line drawing (macos/Resources/menubar-*.png, each with an @2x), in black or white.
    private static func glyph(white: Bool) -> NSImage? {
        NSImage(named: white ? "menubar-white" : "menubar-black")
    }

    /// The menu bar icon, adapting to light/dark menu bars, with a small status dot when there's something to report.
    static func statusIcon(dot: NSColor?) -> NSImage {
        guard let black = glyph(white: false), let white = glyph(white: true) else {
            // not running from the app bundle (or the images are missing): fall back to a system symbol
            return fallbackIcon(dot: dot)
        }
        guard let dot else {
            // a template image: macOS tints it to suit the menu bar, so only the black one is needed
            let image = black.copy() as! NSImage
            image.isTemplate = true
            return image
        }
        // same footprint as the plain icon, plus room on the right for the dot, so the drawing never changes size
        let canvas = NSSize(width: black.size.width + 5, height: max(18, black.size.height))
        let image = NSImage(size: canvas, flipped: false) { rect in
            // the colour is chosen inside the handler so it follows the current (light/dark) appearance
            let dark = NSAppearance.currentDrawing().bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            let art = dark ? white : black
            art.draw(in: NSRect(x: 0, y: (rect.height - art.size.height) / 2, width: art.size.width, height: art.size.height))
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
