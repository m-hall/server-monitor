// Draws every icon from the one glyph the menu bar shows when there's nothing to report (the server rack, no status
// dot), so the app icon, the browser favicon and the menu bar can't drift apart.
//
//   swift make-icon.swift --app <out.png>     1024x1024 app icon (rounded tile on the macOS icon grid)
//   swift make-icon.swift --web <directory>   favicon.ico, favicon-32.png, apple-touch-icon.png
import AppKit

// MARK: drawing

let tileTop = NSColor(srgbRed: 0.16, green: 0.22, blue: 0.40, alpha: 1)
let tileBottom = NSColor(srgbRed: 0.05, green: 0.08, blue: 0.17, alpha: 1)

func bitmap(_ px: Int) -> NSBitmapImageRep {
    NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8, samplesPerPixel: 4,
                     hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
}

/// Draws into a pixel-exact bitmap (1 point = 1 pixel) and returns it.
func render(_ px: Int, _ body: (NSRect) -> Void) -> NSBitmapImageRep {
    let rep = bitmap(px)
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
    body(NSRect(x: 0, y: 0, width: px, height: px))
    NSGraphicsContext.restoreGraphicsState()
    return rep
}

/// The menu bar glyph, `width` pixels wide, centred in `rect`, in white.
func drawGlyph(in rect: NSRect, width: CGFloat, weight: NSFont.Weight) {
    func symbol(pointSize: CGFloat) -> NSImage? {
        let config = NSImage.SymbolConfiguration(pointSize: pointSize, weight: weight)
            .applying(NSImage.SymbolConfiguration(paletteColors: [.white]))
        return NSImage(systemSymbolName: "server.rack", accessibilityDescription: nil)?.withSymbolConfiguration(config)
    }
    // measure at a reference size, then pick the point size that makes the glyph exactly `width` wide
    guard let reference = symbol(pointSize: 100) else { fatalError("the server.rack symbol isn't available") }
    guard let sized = symbol(pointSize: 100 * width / reference.size.width) else { return }
    let s = sized.size
    sized.draw(in: NSRect(x: rect.midX - s.width / 2, y: rect.midY - s.height / 2, width: s.width, height: s.height))
}

func fillTile(_ path: NSBezierPath) {
    NSGradient(colors: [tileTop, tileBottom])!.draw(in: path, angle: -90)
}

func png(_ rep: NSBitmapImageRep) -> Data { rep.representation(using: .png, properties: [:])! }

// MARK: outputs

/// 1024x1024: the squircle fills ~80% of the canvas, per the macOS icon grid.
func appIcon() -> NSBitmapImageRep {
    render(1024) { canvas in
        let tile = canvas.insetBy(dx: 100, dy: 100)
        fillTile(NSBezierPath(roundedRect: tile, xRadius: 185, yRadius: 185))
        drawGlyph(in: tile, width: tile.width * 0.62, weight: .medium)
    }
}

/// Browser tab icon. The smaller it is, the less tile and the more glyph, and the heavier the line, so the rack
/// stays recognisable at the 16 pixels a tab actually shows.
func favicon(_ px: Int) -> NSBitmapImageRep {
    let (inset, glyphShare, weight): (CGFloat, CGFloat, NSFont.Weight) =
        px <= 16 ? (0.0, 0.90, .black) : px <= 32 ? (0.02, 0.76, .heavy) : px <= 48 ? (0.02, 0.70, .bold) : (0.02, 0.66, .semibold)
    return render(px) { canvas in
        let tile = canvas.insetBy(dx: CGFloat(px) * inset, dy: CGFloat(px) * inset)
        let radius = CGFloat(px) * 0.22
        fillTile(NSBezierPath(roundedRect: tile, xRadius: radius, yRadius: radius))
        drawGlyph(in: tile, width: CGFloat(px) * glyphShare, weight: weight)
    }
}

/// iOS adds its own rounded corners to home-screen icons, so this one is a plain full square.
func touchIcon(_ px: Int) -> NSBitmapImageRep {
    render(px) { canvas in
        fillTile(NSBezierPath(rect: canvas))
        drawGlyph(in: canvas, width: CGFloat(px) * 0.58, weight: .semibold)
    }
}

/// An .ico holding PNG-compressed images (supported by every browser from the last decade).
func ico(sizes: [Int]) -> Data {
    let images = sizes.map { png(favicon($0)) }
    var out = Data()
    func le16(_ v: Int) { out.append(contentsOf: [UInt8(v & 0xff), UInt8((v >> 8) & 0xff)]) }
    func le32(_ v: Int) { out.append(contentsOf: [UInt8(v & 0xff), UInt8((v >> 8) & 0xff), UInt8((v >> 16) & 0xff), UInt8((v >> 24) & 0xff)]) }
    le16(0); le16(1); le16(sizes.count) // reserved, type = icon, image count
    var offset = 6 + 16 * sizes.count
    for (size, data) in zip(sizes, images) {
        out.append(UInt8(size >= 256 ? 0 : size)); out.append(UInt8(size >= 256 ? 0 : size)) // width, height
        out.append(0); out.append(0)                                                          // palette, reserved
        le16(1); le16(32)                                                                     // planes, bits per pixel
        le32(data.count); le32(offset)
        offset += data.count
    }
    for data in images { out.append(data) }
    return out
}

// MARK: command line

let args = CommandLine.arguments
func fail(_ message: String) -> Never { FileHandle.standardError.write(Data((message + "\n").utf8)); exit(2) }

if args.count == 3 && args[1] == "--app" {
    try! png(appIcon()).write(to: URL(fileURLWithPath: args[2]))
} else if args.count == 3 && args[1] == "--web" {
    let dir = URL(fileURLWithPath: args[2], isDirectory: true)
    try! FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    try! ico(sizes: [16, 32, 48]).write(to: dir.appendingPathComponent("favicon.ico"))
    try! png(favicon(32)).write(to: dir.appendingPathComponent("favicon-32.png"))
    try! png(touchIcon(180)).write(to: dir.appendingPathComponent("apple-touch-icon.png"))
} else {
    fail("usage: make-icon.swift --app <out.png> | --web <directory>")
}
