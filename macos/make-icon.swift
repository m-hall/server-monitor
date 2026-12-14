// Draws the app icon (1024x1024 PNG). Usage: swift make-icon.swift out.png
import AppKit

let outPath = CommandLine.arguments[1]
let px = 1024
let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8, samplesPerPixel: 4,
                           hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)

// macOS icon grid: the squircle fills ~80% of the canvas
let tile = NSRect(x: 100, y: 100, width: 824, height: 824)
let path = NSBezierPath(roundedRect: tile, xRadius: 185, yRadius: 185)
NSGradient(colors: [NSColor(srgbRed: 0.16, green: 0.22, blue: 0.40, alpha: 1), NSColor(srgbRed: 0.05, green: 0.08, blue: 0.17, alpha: 1)])!
    .draw(in: path, angle: -90)

let config = NSImage.SymbolConfiguration(pointSize: 430, weight: .medium)
    .applying(NSImage.SymbolConfiguration(paletteColors: [.white]))
if let symbol = NSImage(systemSymbolName: "server.rack", accessibilityDescription: nil)?.withSymbolConfiguration(config) {
    let s = symbol.size
    symbol.draw(in: NSRect(x: tile.midX - s.width / 2, y: tile.midY - s.height / 2 + 10, width: s.width, height: s.height))
}
// the status dot from the menu bar icon
NSColor.systemGreen.setFill()
NSBezierPath(ovalIn: NSRect(x: 650, y: 215, width: 120, height: 120)).fill()

NSGraphicsContext.restoreGraphicsState()
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: outPath))
