// Draws every icon from one piece of artwork (macos/artwork/profile.png), so the app icon, the browser favicon and
// the menu bar glyph can't drift apart.
//
//   swift make-icon.swift --app <out.png>         1024x1024 app icon (rounded tile on the macOS icon grid)
//   swift make-icon.swift --web <directory>       favicon.ico, favicon-32.png, apple-touch-icon.png
//   swift make-icon.swift --menubar <directory>   menubar-black.png and menubar-white.png, each with an @2x
//
// The artwork has a pink background, a black outline round every shape and a cat in the top right corner. The icons
// use the picture as it is, minus the cat (a stray speck at 16 pixels), which is painted over with the background.
// The menu bar needs a single colour, so it gets a line drawing of the unicorn and rider instead (just the outlines,
// on a transparent background).
import AppKit

// MARK: artwork

let artworkURL = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("artwork/profile.png")

struct Pixels {
    let width: Int
    let height: Int
    var rgba: [UInt8] // opaque 8-bit sRGB, 4 bytes a pixel
}

func loadArtwork() -> Pixels {
    guard let source = CGImageSourceCreateWithURL(artworkURL as CFURL, nil),
          let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
        fputs("can't read \(artworkURL.path)\n", stderr); exit(1)
    }
    let (w, h) = (image.width, image.height)
    var rgba = [UInt8](repeating: 0, count: w * h * 4)
    let context = CGContext(data: &rgba, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
                            space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    context.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
    return Pixels(width: w, height: h, rgba: rgba)
}

func cgImage(_ pixels: Pixels) -> CGImage {
    var rgba = pixels.rgba
    let context = CGContext(data: &rgba, width: pixels.width, height: pixels.height, bitsPerComponent: 8, bytesPerRow: pixels.width * 4,
                            space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    return context.makeImage()!
}

func redraw(_ image: CGImage, to px: Int) -> CGImage {
    let context = CGContext(data: nil, width: px, height: px, bitsPerComponent: 8, bytesPerRow: 0,
                            space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    context.interpolationQuality = .high
    context.draw(image, in: CGRect(x: 0, y: 0, width: px, height: px))
    return context.makeImage()!
}

/// Resizes to `px` square. Big reductions go in halves, because one-step scaling skips pixels and looks jagged.
func resized(_ image: CGImage, to px: Int) -> CGImage {
    var current = image
    while current.width > px * 2 { current = redraw(current, to: current.width / 2) }
    return current.width == px ? current : redraw(current, to: px)
}

// MARK: finding the figure

/// Dilates a 0/1 mask by `steps` pixels (a diamond-shaped step, so it's cheap and good enough here).
func grow(_ mask: [UInt8], _ steps: Int, width w: Int, height h: Int) -> [UInt8] {
    var current = mask
    for _ in 0..<steps {
        var next = current
        for y in 0..<h {
            for x in 0..<w {
                let i = y * w + x
                if current[i] != 0 { continue }
                if (x > 0 && current[i - 1] != 0) || (x < w - 1 && current[i + 1] != 0) ||
                    (y > 0 && current[i - w] != 0) || (y < h - 1 && current[i + w] != 0) { next[i] = 1 }
            }
        }
        current = next
    }
    return current
}

func inverted(_ mask: [UInt8]) -> [UInt8] { mask.map { $0 == 0 ? 1 : 0 } }

func shrink(_ mask: [UInt8], _ steps: Int, width w: Int, height h: Int) -> [UInt8] {
    inverted(grow(inverted(mask), steps, width: w, height: h))
}

func luma(_ p: Pixels, _ i: Int) -> Double {
    (0.2126 * Double(p.rgba[i * 4]) + 0.7152 * Double(p.rgba[i * 4 + 1]) + 0.0722 * Double(p.rgba[i * 4 + 2])) / 255
}

struct Figures {
    /// The unicorn and its rider, filled solid (the biggest outlined shape).
    let main: [UInt8]
    /// Outlined shapes that run off the edge of the picture: the cat and rainbow in the corner.
    let strays: [UInt8]
}

/// The background is everything you can reach from the picture's edge without crossing a dark outline. What's left
/// is the outlined shapes. Every shape in this artwork is outlined, so this separates them exactly (including the
/// gaps between the legs), which an automatic subject-cutout doesn't.
func findFigures(_ p: Pixels) -> Figures {
    let (w, h) = (p.width, p.height)
    let background = 0.45 // anything lighter than this counts as background; the outlines are near black
    var isBackground = [Bool](repeating: false, count: w * h)
    var stack: [Int] = []
    func visit(_ i: Int) {
        if !isBackground[i] && luma(p, i) >= background { isBackground[i] = true; stack.append(i) }
    }
    for x in 0..<w { visit(x); visit((h - 1) * w + x) }
    for y in 0..<h { visit(y * w); visit(y * w + w - 1) }
    while let i = stack.popLast() {
        let (x, y) = (i % w, i / w)
        if x > 0 { visit(i - 1) }
        if x < w - 1 { visit(i + 1) }
        if y > 0 { visit(i - w) }
        if y < h - 1 { visit(i + w) }
    }

    var label = [Int](repeating: -1, count: w * h)
    var sizes: [Int] = []
    var touchesEdge: [Bool] = []
    for start in 0..<w * h where !isBackground[start] && label[start] < 0 {
        let id = sizes.count
        sizes.append(0)
        touchesEdge.append(false)
        label[start] = id
        stack = [start]
        while let i = stack.popLast() {
            sizes[id] += 1
            let (x, y) = (i % w, i / w)
            if x == 0 || y == 0 || x == w - 1 || y == h - 1 { touchesEdge[id] = true }
            func join(_ j: Int) { if !isBackground[j] && label[j] < 0 { label[j] = id; stack.append(j) } }
            if x > 0 { join(i - 1) }
            if x < w - 1 { join(i + 1) }
            if y > 0 { join(i - w) }
            if y < h - 1 { join(i + w) }
        }
    }
    guard let biggest = sizes.indices.max(by: { sizes[$0] < sizes[$1] }) else { fatalError("no figure found in the artwork") }
    // small specks are anti-aliasing debris and the floating "CSS" letters; they stay as they are
    let stray = Set(sizes.indices.filter { $0 != biggest && touchesEdge[$0] && sizes[$0] > 200 })
    return Figures(main: label.map { $0 == biggest ? 1 : 0 }, strays: label.map { stray.contains($0) ? 1 : 0 })
}

/// Fills `hole` by smoothly spreading the colours around it inward, which suits a soft bubbly background.
func inpainted(_ p: Pixels, hole: [UInt8]) -> Pixels {
    let (w, h) = (p.width, p.height)
    var channels = (0..<3).map { c in (0..<w * h).map { Float(p.rgba[$0 * 4 + c]) } }
    var unknown = [Bool](repeating: false, count: w * h)
    var queue: [Int] = []
    for i in 0..<w * h where hole[i] != 0 { unknown[i] = true }
    // start from the nearest known colour, so the smoothing below begins close to the answer
    var known = unknown.map { !$0 }
    for i in 0..<w * h where known[i] { queue.append(i) }
    var head = 0
    while head < queue.count {
        let i = queue[head]; head += 1
        let (x, y) = (i % w, i / w)
        for j in [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1] where j >= 0 && !known[j] {
            known[j] = true
            for c in 0..<3 { channels[c][j] = channels[c][i] }
            queue.append(j)
        }
    }
    let todo = (0..<w * h).filter { unknown[$0] }
    for _ in 0..<2500 {
        for i in todo {
            let (x, y) = (i % w, i / w)
            for c in 0..<3 {
                var sum: Float = 0, n: Float = 0
                if x > 0 { sum += channels[c][i - 1]; n += 1 }
                if x < w - 1 { sum += channels[c][i + 1]; n += 1 }
                if y > 0 { sum += channels[c][i - w]; n += 1 }
                if y < h - 1 { sum += channels[c][i + w]; n += 1 }
                channels[c][i] = sum / n
            }
        }
    }
    var out = p
    for i in todo { for c in 0..<3 { out.rgba[i * 4 + c] = UInt8(max(0, min(255, channels[c][i].rounded()))) } }
    return out
}

let source = loadArtwork()
let figures = findFigures(source)

/// The smallest convex shape round the set pixels, as a 0/1 mask.
func convexHull(of mask: [UInt8], width w: Int, height h: Int) -> [UInt8] {
    var points: [(x: Int, y: Int)] = []
    for y in 0..<h { for x in 0..<w where mask[y * w + x] != 0 { points.append((x, y)) } }
    points.sort { $0.x != $1.x ? $0.x < $1.x : $0.y < $1.y }
    func cross(_ o: (x: Int, y: Int), _ a: (x: Int, y: Int), _ b: (x: Int, y: Int)) -> Int {
        (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x)
    }
    var hull: [(x: Int, y: Int)] = []
    for pass in 0..<2 { // lower hull, then upper hull (Andrew's monotone chain)
        let start = hull.count
        for point in (pass == 0 ? points : points.reversed()) {
            while hull.count >= start + 2 && cross(hull[hull.count - 2], hull[hull.count - 1], point) <= 0 { hull.removeLast() }
            hull.append(point)
        }
        hull.removeLast()
    }
    var out = [UInt8](repeating: 0, count: w * h)
    let context = CGContext(data: &out, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w, space: CGColorSpaceCreateDeviceGray(),
                            bitmapInfo: CGImageAlphaInfo.none.rawValue)!
    context.setFillColor(gray: 1, alpha: 1)
    context.beginPath()
    // pixel (x, y) in the buffer's top-down rows is at (x, h - 1 - y) in the context
    for (i, point) in hull.enumerated() {
        let p = CGPoint(x: CGFloat(point.x) + 0.5, y: CGFloat(h - 1 - point.y) + 0.5)
        i == 0 ? context.move(to: p) : context.addLine(to: p)
    }
    context.closePath()
    context.fillPath()
    context.setStrokeColor(gray: 1, alpha: 1)
    context.strokePath()
    return out.map { $0 > 127 ? 1 : 0 }
}

/// The artwork without the cat, as a drawable image.
let art: CGImage = {
    // The cat's grey fur and the rainbow's pale stripes aren't enclosed by outlines, so they look like background to
    // findFigures. Everything inside the hull of the cat and rainbow outlines goes, plus a few pixels more to take
    // the anti-aliased edge. The unicorn is never touched.
    let (w, h) = (source.width, source.height)
    let patch = grow(convexHull(of: figures.strays, width: w, height: h), 6, width: w, height: h)
    let hole = zip(patch, figures.main).map { $0 != 0 && $1 == 0 ? UInt8(1) : 0 }
    return cgImage(inpainted(source, hole: hole))
}()

// MARK: drawing

func bitmap(_ px: Int) -> NSBitmapImageRep {
    NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8, samplesPerPixel: 4,
                     hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
}

/// Draws into a pixel-exact bitmap (1 point = 1 pixel) and returns it.
func render(_ px: Int, _ body: (NSRect) -> Void) -> NSBitmapImageRep {
    let rep = bitmap(px)
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
    NSGraphicsContext.current?.cgContext.interpolationQuality = .high
    body(NSRect(x: 0, y: 0, width: px, height: px))
    NSGraphicsContext.restoreGraphicsState()
    return rep
}

/// Fills `rect` with the artwork, clipped to `shape` (the whole artwork when it's a plain square).
func drawArt(in rect: NSRect, clippedTo shape: NSBezierPath) {
    shape.addClip()
    let px = Int(rect.width.rounded())
    NSGraphicsContext.current!.cgContext.draw(px < art.width ? resized(art, to: px) : art, in: rect)
}

func png(_ rep: NSBitmapImageRep) -> Data { rep.representation(using: .png, properties: [:])! }

// MARK: app icon and favicons

/// 1024x1024: the squircle fills ~80% of the canvas, per the macOS icon grid.
func appIcon() -> NSBitmapImageRep {
    render(1024) { canvas in
        let tile = canvas.insetBy(dx: 100, dy: 100)
        drawArt(in: tile, clippedTo: NSBezierPath(roundedRect: tile, xRadius: 185, yRadius: 185))
    }
}

/// Browser tab icon, the artwork on a rounded tile.
func favicon(_ px: Int) -> NSBitmapImageRep {
    render(px) { canvas in
        let radius = CGFloat(px) * 0.22
        drawArt(in: canvas, clippedTo: NSBezierPath(roundedRect: canvas, xRadius: radius, yRadius: radius))
    }
}

/// iOS adds its own rounded corners to home-screen icons, so this one is a plain full square.
func touchIcon(_ px: Int) -> NSBitmapImageRep {
    render(px) { canvas in drawArt(in: canvas, clippedTo: NSBezierPath(rect: canvas)) }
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

// MARK: menu bar glyph

/// The unicorn and rider's outlines, thickened so they survive at 18 points (the artwork's lines are only ~5 pixels
/// wide on a 576 pixel picture, which would shrink to a faint 0.3 pixel). That thickness closes up fine detail, so the
/// curly hair and the rider's face keep only their outer edge, and the unicorn (white inside) keeps its inner lines too.
func outline() -> [UInt8] {
    let (w, h) = (source.width, source.height)
    let rim = 9           // how far in from the edge of the whole figure counts as its outer edge
    let nearWhite = 8     // how close to a white area a line must be to count as the unicorn's
    let thickness = 7     // each line grows by this many pixels on both sides
    let deep = shrink(figures.main, rim, width: w, height: h)
    let inside = shrink(figures.main, 3, width: w, height: h)
    var white = [UInt8](repeating: 0, count: w * h)
    for i in 0..<w * h where inside[i] != 0 {
        if min(source.rgba[i * 4], source.rgba[i * 4 + 1], source.rgba[i * 4 + 2]) >= 236 { white[i] = 1 }
    }
    let nearWhiteArea = grow(white, nearWhite, width: w, height: h)
    var lines = [UInt8](repeating: 0, count: w * h)
    for i in 0..<w * h where figures.main[i] != 0 && luma(source, i) < 0.30 && (deep[i] == 0 || nearWhiteArea[i] != 0) { lines[i] = 1 }
    let thick = grow(lines, thickness, width: w, height: h)
    return (0..<w * h).map { figures.main[$0] != 0 && thick[$0] != 0 ? 1 : 0 } // never outside the figure
}

let menuBarHeight = 18 // points: the usual height of a menu bar icon's canvas
let menuBarPadding = 1

/// Coverage (0...1) of the outline resampled to a canvas `scale` times the point size, by averaging the source
/// pixels under each output pixel, so edges are properly anti-aliased.
func menuBarCoverage(scale: Int) -> (width: Int, height: Int, coverage: [Float]) {
    let mask = outline()
    let (w, h) = (source.width, source.height)
    var (minX, minY, maxX, maxY) = (w, h, 0, 0)
    for y in 0..<h { for x in 0..<w where mask[y * w + x] != 0 { minX = min(minX, x); maxX = max(maxX, x); minY = min(minY, y); maxY = max(maxY, y) } }
    let (boxW, boxH) = (Double(maxX - minX + 1), Double(maxY - minY + 1))
    // size in points is worked out once, so the 1x and 2x images are exactly the same shape
    let pointScale = Double(menuBarHeight - 2 * menuBarPadding) / boxH
    let pointWidth = Int((boxW * pointScale).rounded(.up)) + 2 * menuBarPadding
    let (outW, outH) = (pointWidth * scale, menuBarHeight * scale)
    let s = Double(menuBarHeight - 2 * menuBarPadding) * Double(scale) / boxH // output pixels per source pixel
    let (offsetX, offsetY) = ((Double(outW) - boxW * s) / 2, (Double(outH) - boxH * s) / 2)
    var out = [Float](repeating: 0, count: outW * outH)
    for oy in 0..<outH {
        for ox in 0..<outW {
            let x0 = (Double(ox) - offsetX) / s + Double(minX), x1 = (Double(ox + 1) - offsetX) / s + Double(minX)
            let y0 = (Double(oy) - offsetY) / s + Double(minY), y1 = (Double(oy + 1) - offsetY) / s + Double(minY)
            var covered = 0.0, total = 0.0
            var sy = Int(y0.rounded(.down))
            while Double(sy) < y1 {
                let weightY = min(Double(sy + 1), y1) - max(Double(sy), y0)
                var sx = Int(x0.rounded(.down))
                while Double(sx) < x1 {
                    let weight = weightY * (min(Double(sx + 1), x1) - max(Double(sx), x0))
                    total += weight
                    if sx >= 0 && sx < w && sy >= 0 && sy < h && mask[sy * w + sx] != 0 { covered += weight }
                    sx += 1
                }
                sy += 1
            }
            out[oy * outW + ox] = Float(covered / total)
        }
    }
    return (outW, outH, out)
}

/// A PNG of the glyph in one colour on a transparent background.
func menuBarPNG(scale: Int, white: Bool) -> Data {
    let (w, h, coverage) = menuBarCoverage(scale: scale)
    var rgba = [UInt8](repeating: 0, count: w * h * 4)
    for (i, c) in coverage.enumerated() {
        let alpha = UInt8((c * 255).rounded())
        // premultiplied: white at coverage c is (c, c, c, c); black is (0, 0, 0, c)
        if white { rgba[i * 4] = alpha; rgba[i * 4 + 1] = alpha; rgba[i * 4 + 2] = alpha }
        rgba[i * 4 + 3] = alpha
    }
    let context = CGContext(data: &rgba, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
                            space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    let rep = NSBitmapImageRep(cgImage: context.makeImage()!)
    rep.size = NSSize(width: w / scale, height: h / scale) // so tools show it at its size in points
    return rep.representation(using: .png, properties: [:])!
}

// MARK: command line

let args = CommandLine.arguments
func fail(_ message: String) -> Never { FileHandle.standardError.write(Data((message + "\n").utf8)); exit(2) }

func directory(_ path: String) -> URL {
    let dir = URL(fileURLWithPath: path, isDirectory: true)
    try! FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir
}

if args.count == 3 && args[1] == "--app" {
    try! png(appIcon()).write(to: URL(fileURLWithPath: args[2]))
} else if args.count == 3 && args[1] == "--web" {
    let dir = directory(args[2])
    try! ico(sizes: [16, 32, 48]).write(to: dir.appendingPathComponent("favicon.ico"))
    try! png(favicon(32)).write(to: dir.appendingPathComponent("favicon-32.png"))
    try! png(touchIcon(180)).write(to: dir.appendingPathComponent("apple-touch-icon.png"))
} else if args.count == 3 && args[1] == "--menubar" {
    let dir = directory(args[2])
    for (name, white) in [("black", false), ("white", true)] {
        try! menuBarPNG(scale: 1, white: white).write(to: dir.appendingPathComponent("menubar-\(name).png"))
        try! menuBarPNG(scale: 2, white: white).write(to: dir.appendingPathComponent("menubar-\(name)@2x.png"))
    }
} else {
    fail("usage: make-icon.swift --app <out.png> | --web <directory> | --menubar <directory>")
}
