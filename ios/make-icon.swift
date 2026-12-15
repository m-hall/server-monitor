// Draws the iOS app icon: the server-rack glyph from macos/artwork/tile.svg, white on the tile's dark blue. iOS wants a
// 1024x1024 square with no rounded corners or margin (it rounds the corners itself), so unlike the Mac icon the tile
// fills the whole canvas. The numbers are the ones in macos/make-icon.swift and tile.svg.
//
//   swift ios/make-icon.swift ios/ServerMonitor/Assets.xcassets/AppIcon.appiconset/AppIcon.png
//
// The result is committed, so building the app doesn't need this.
import AppKit

let tileColor = NSColor(srgbRed: 0x2b / 255, green: 0x2d / 255, blue: 0x42 / 255, alpha: 1)

/// The glyph in its own 18x18 coordinates (y pointing down, as in the SVG): three rack units, each with an LED and a
/// vent slot cut out of it.
func glyph(transform: (CGFloat, CGFloat) -> NSPoint, scale: CGFloat) -> NSBezierPath {
    let path = NSBezierPath()
    path.windingRule = .evenOdd
    func rect(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat, radius: CGFloat = 0) {
        let origin = transform(x, y + h)
        let frame = NSRect(x: origin.x, y: origin.y, width: w * scale, height: h * scale)
        path.append(radius > 0 ? NSBezierPath(roundedRect: frame, xRadius: radius * scale, yRadius: radius * scale) : NSBezierPath(rect: frame))
    }
    for unit in 0..<3 {
        let top = 1 + 6 * CGFloat(unit)
        rect(1, top, 16, 4, radius: 1.5)
        let led = transform(3, top + 3)
        path.append(NSBezierPath(ovalIn: NSRect(x: led.x, y: led.y, width: 2 * scale, height: 2 * scale)))
        rect(8, top + 1.5, 6, 1)
    }
    return path
}

let px = 1024
// Drawn with an alpha channel (as the Mac icon is), then written without one: the App Store refuses an icon that has one.
let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8, samplesPerPixel: 4,
                           hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
let unit = CGFloat(px) / 32 // tile.svg is 32 units wide
tileColor.setFill()
NSRect(x: 0, y: 0, width: px, height: px).fill()
let scale = unit * 4 / 3 // tile.svg: translate(4 4) scale(1.3333)
NSColor.white.setFill()
glyph(transform: { x, y in NSPoint(x: 4 * unit + x * scale, y: CGFloat(px) - 4 * unit - y * scale) }, scale: scale).fill()
NSGraphicsContext.restoreGraphicsState()

guard CommandLine.arguments.count == 2 else {
    FileHandle.standardError.write(Data("usage: make-icon.swift <out.png>\n".utf8))
    exit(2)
}
let opaque = CGContext(data: nil, width: px, height: px, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                       bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
opaque.draw(rep.cgImage!, in: CGRect(x: 0, y: 0, width: px, height: px))
let out = NSBitmapImageRep(cgImage: opaque.makeImage()!)
try! out.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
