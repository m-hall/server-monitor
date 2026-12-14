// Draws the 1024x1024 app icon: a rounded tile on the macOS icon grid with the server-rack glyph on it. It's the
// design in macos/artwork/tile.svg (glyph.svg is the glyph alone), redrawn here with the same numbers so the build
// doesn't depend on being able to render SVG.
//
//   swift make-icon.swift <out.png>
//
// The browser favicons (public/) and the menu bar image (macos/Resources/serverTemplate*.png) are committed files
// made from the same design.
import AppKit

let tileColor = NSColor(srgbRed: 0x2b / 255, green: 0x2d / 255, blue: 0x42 / 255, alpha: 1)

/// The glyph in its own 18x18 coordinates (y pointing down, as in the SVG): three rack units, each with an LED and a
/// vent slot cut out of it.
func glyph(transform: (CGFloat, CGFloat) -> NSPoint, scale: CGFloat) -> NSBezierPath {
    let path = NSBezierPath()
    path.windingRule = .evenOdd // the LED and vent sit inside the unit, so they become holes
    func rect(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat, radius: CGFloat = 0) {
        let origin = transform(x, y + h) // the SVG's top edge is y; AppKit's rect origin is the bottom-left corner
        let frame = NSRect(x: origin.x, y: origin.y, width: w * scale, height: h * scale)
        path.append(radius > 0 ? NSBezierPath(roundedRect: frame, xRadius: radius * scale, yRadius: radius * scale) : NSBezierPath(rect: frame))
    }
    for unit in 0..<3 {
        let top = 1 + 6 * CGFloat(unit)
        rect(1, top, 16, 4, radius: 1.5)                      // the unit
        let led = transform(3, top + 3)
        path.append(NSBezierPath(ovalIn: NSRect(x: led.x, y: led.y, width: 2 * scale, height: 2 * scale))) // LED, r=1 at (4, top+2)
        rect(8, top + 1.5, 6, 1)                              // vent slot
    }
    return path
}

func appIcon() -> NSBitmapImageRep {
    let px = 1024
    let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8, samplesPerPixel: 4,
                               hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
    // the tile fills ~80% of the canvas, per the macOS icon grid; tile.svg is 32 units wide
    let tile = NSRect(x: 100, y: 100, width: 824, height: 824)
    let unit = tile.width / 32
    tileColor.setFill()
    NSBezierPath(roundedRect: tile, xRadius: 7 * unit, yRadius: 7 * unit).fill()
    // tile.svg places the glyph with translate(4 4) scale(1.3333), which centres it
    let scale = unit * 4 / 3
    NSColor.white.setFill()
    glyph(transform: { x, y in NSPoint(x: tile.minX + 4 * unit + x * scale, y: tile.maxY - 4 * unit - y * scale) }, scale: scale).fill()
    NSGraphicsContext.restoreGraphicsState()
    return rep
}

guard CommandLine.arguments.count == 2 else {
    FileHandle.standardError.write(Data("usage: make-icon.swift <out.png>\n".utf8))
    exit(2)
}
try! appIcon().representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
