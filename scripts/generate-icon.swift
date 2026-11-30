#!/usr/bin/env swift
import AppKit
import CoreGraphics
import Foundation

guard CommandLine.arguments.count >= 2 else {
    fputs("Usage: generate-icon.swift <output-png-1024>\n", stderr)
    exit(1)
}

let outputPath = CommandLine.arguments[1]
let canvasSize: CGFloat = 1024

// Map 256x256 design-space coordinates (224x224 squircle) onto 1024x1024 (824x824 squircle).
let designScale: CGFloat = 824.0 / 224.0
let designCenter: CGFloat = 128.0
let canvasCenter: CGFloat = canvasSize / 2.0

func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
    CGPoint(
        x: canvasCenter + (x - designCenter) * designScale,
        y: canvasCenter + (y - designCenter) * designScale
    )
}

func sz(_ v: CGFloat) -> CGFloat {
    v * designScale
}

func makeRoundedRectPath(_ rect: CGRect, radius: CGFloat) -> CGPath {
    CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil)
}

func makeDesignRect(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat) -> CGRect {
    let origin = pt(x, y)
    return CGRect(x: origin.x, y: origin.y, width: sz(w), height: sz(h))
}

func makeFourPointSparkle(center: CGPoint, outerRadius: CGFloat, innerRadius: CGFloat) -> CGPath {
    let path = CGMutablePath()
    let tips: [CGPoint] = [
        CGPoint(x: center.x, y: center.y - outerRadius),
        CGPoint(x: center.x + outerRadius, y: center.y),
        CGPoint(x: center.x, y: center.y + outerRadius),
        CGPoint(x: center.x - outerRadius, y: center.y)
    ]
    let controls: [CGPoint] = [
        CGPoint(x: center.x + innerRadius, y: center.y - innerRadius),
        CGPoint(x: center.x + innerRadius, y: center.y + innerRadius),
        CGPoint(x: center.x - innerRadius, y: center.y + innerRadius),
        CGPoint(x: center.x - innerRadius, y: center.y - innerRadius)
    ]

    path.move(to: tips[0])
    for i in 0..<4 {
        path.addQuadCurve(to: tips[(i + 1) % 4], control: controls[i])
    }
    path.closeSubpath()
    return path
}

func makeColor(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat, _ a: CGFloat = 1.0, space: CGColorSpace) -> CGColor {
    CGColor(colorSpace: space, components: [r / 255.0, g / 255.0, b / 255.0, a])
        ?? CGColor(red: r / 255.0, green: g / 255.0, blue: b / 255.0, alpha: a)
}

func fillPathWithLinearGradient(
    ctx: CGContext,
    path: CGPath,
    colors: [CGColor],
    locations: [CGFloat],
    start: CGPoint,
    end: CGPoint,
    space: CGColorSpace
) {
    ctx.saveGState()
    ctx.addPath(path)
    ctx.clip()
    if let grad = CGGradient(colorsSpace: space, colors: colors as CFArray, locations: locations) {
        ctx.drawLinearGradient(
            grad,
            start: start,
            end: end,
            options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
        )
    }
    ctx.restoreGState()
}

let colorSpace = CGColorSpace(name: CGColorSpace.displayP3) ?? CGColorSpaceCreateDeviceRGB()
guard let ctx = CGContext(
    data: nil,
    width: Int(canvasSize),
    height: Int(canvasSize),
    bitsPerComponent: 8,
    bytesPerRow: 0,
    space: colorSpace,
    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
) else {
    fputs("Failed to create CGContext\n", stderr)
    exit(1)
}

ctx.setAllowsAntialiasing(true)
ctx.setShouldAntialias(true)
ctx.interpolationQuality = .high

// Use top-left origin so SVG design coordinates map 1:1 without Y-axis inversion.
ctx.translateBy(x: 0, y: canvasSize)
ctx.scaleBy(x: 1, y: -1)

// macOS Big Sur / Sequoia icon proportions: 824x824 centered inside 1024x1024, corner radius ~186px.
let iconInset: CGFloat = 100
let iconRect = CGRect(
    x: iconInset,
    y: iconInset,
    width: canvasSize - iconInset * 2,
    height: canvasSize - iconInset * 2
)
let cornerRadius: CGFloat = 186
let squircle = makeRoundedRectPath(iconRect, radius: cornerRadius)

// 1. Soft Apple-style daylight outer drop shadow
ctx.saveGState()
ctx.setShadow(
    offset: CGSize(width: 0, height: -20),
    blur: 34,
    color: makeColor(15, 23, 42, 0.22, space: colorSpace)
)
ctx.addPath(squircle)
ctx.setFillColor(makeColor(255, 255, 255, 1.0, space: colorSpace))
ctx.fillPath()
ctx.restoreGState()

// 2. Clipped Porcelain White icon interior
ctx.saveGState()
ctx.addPath(squircle)
ctx.clip()

// 2a. Crisp porcelain-white diagonal daylight gradient
if let baseGrad = CGGradient(
    colorsSpace: colorSpace,
    colors: [
        makeColor(255, 255, 255, 1.0, space: colorSpace),
        makeColor(246, 249, 253, 1.0, space: colorSpace),
        makeColor(231, 239, 248, 1.0, space: colorSpace)
    ] as CFArray,
    locations: [0.0, 0.68, 1.0]
) {
    ctx.drawLinearGradient(
        baseGrad,
        start: CGPoint(x: iconRect.minX + 28, y: iconRect.minY),
        end: CGPoint(x: iconRect.maxX - 28, y: iconRect.maxY),
        options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
    )
}

// 3. Translucent Multiply Layered Motif: Broom + AI Token Blocks + Top-Left 4-Point Sparkle
ctx.saveGState()
ctx.setBlendMode(.multiply)

// 3a. Top-left 4-point sparkle (crisp warm golden-amber -> coral, balances diagonal broom)
let sparkleCenter = pt(80, 82)
let sparklePath = makeFourPointSparkle(
    center: sparkleCenter,
    outerRadius: sz(24.5),
    innerRadius: sz(7.2)
)
fillPathWithLinearGradient(
    ctx: ctx,
    path: sparklePath,
    colors: [
        makeColor(255, 194, 71, 0.92, space: colorSpace),
        makeColor(255, 118, 104, 0.92, space: colorSpace)
    ],
    locations: [0.0, 1.0],
    start: CGPoint(x: sparkleCenter.x - sz(20), y: sparkleCenter.y - sz(20)),
    end: CGPoint(x: sparkleCenter.x + sz(20), y: sparkleCenter.y + sz(20)),
    space: colorSpace
)

// 3b. Translucent Broom rotated +38 deg around design (134, 128)
ctx.saveGState()
let pivot = pt(134, 128)
ctx.translateBy(x: pivot.x, y: pivot.y)
ctx.rotate(by: 38.0 * .pi / 180.0)
ctx.translateBy(x: -pivot.x, y: -pivot.y)

// Handle: Sky Blue -> Iris Violet
let handleRect = makeDesignRect(114, 42, 28, 86)
let handlePath = makeRoundedRectPath(handleRect, radius: sz(14))
fillPathWithLinearGradient(
    ctx: ctx,
    path: handlePath,
    colors: [
        makeColor(88, 191, 255, 0.88, space: colorSpace),
        makeColor(107, 102, 248, 0.88, space: colorSpace)
    ],
    locations: [0.0, 1.0],
    start: pt(128, 42),
    end: pt(128, 128),
    space: colorSpace
)

// Collar: Warm Amber -> Coral (multiply-overlaps handle and brush head)
let collarRect = makeDesignRect(95, 106, 66, 24)
let collarPath = makeRoundedRectPath(collarRect, radius: sz(12))
fillPathWithLinearGradient(
    ctx: ctx,
    path: collarPath,
    colors: [
        makeColor(255, 180, 84, 0.90, space: colorSpace),
        makeColor(255, 109, 112, 0.90, space: colorSpace)
    ],
    locations: [0.0, 1.0],
    start: pt(95, 118),
    end: pt(161, 118),
    space: colorSpace
)

// Sweeping Bristle Head: Fresh Mint -> Aqua with two crisp transparent bristle notches
let headPath = CGMutablePath()
headPath.move(to: pt(96, 128))
headPath.addCurve(to: pt(110, 118), control1: pt(96, 121), control2: pt(102, 118))
headPath.addLine(to: pt(146, 118))
headPath.addCurve(to: pt(160, 128), control1: pt(154, 118), control2: pt(160, 121))
headPath.addLine(to: pt(176, 174))
headPath.addCurve(to: pt(162, 190), control1: pt(179, 183), control2: pt(172, 190))
headPath.addLine(to: pt(94, 190))
headPath.addCurve(to: pt(80, 174), control1: pt(84, 190), control2: pt(77, 183))
headPath.closeSubpath()

// Render head into a transparency layer so the two bristle notches punch cleanly to alpha=0
// before multiplying onto the porcelain base.
ctx.saveGState()
ctx.beginTransparencyLayer(auxiliaryInfo: nil)
ctx.setBlendMode(.normal)
fillPathWithLinearGradient(
    ctx: ctx,
    path: headPath,
    colors: [
        makeColor(63, 235, 169, 0.90, space: colorSpace),
        makeColor(20, 185, 226, 0.90, space: colorSpace)
    ],
    locations: [0.0, 1.0],
    start: pt(96, 118),
    end: pt(164, 192),
    space: colorSpace
)
// Punch transparent bristle cuts
ctx.setBlendMode(.clear)
ctx.setLineCap(.round)
ctx.setLineWidth(sz(7.5))
ctx.move(to: pt(113, 194))
ctx.addLine(to: pt(117, 165))
ctx.strokePath()
ctx.move(to: pt(143, 194))
ctx.addLine(to: pt(139, 165))
ctx.strokePath()
ctx.endTransparencyLayer()
ctx.restoreGState()

ctx.restoreGState() // End broom rotation

// 3c. Bottom-right colorful AI cache / token blocks swept tidy
func drawRotatedBlock(
    cx: CGFloat,
    cy: CGFloat,
    size: CGFloat,
    radius: CGFloat,
    angleDeg: CGFloat,
    color: CGColor
) {
    ctx.saveGState()
    let center = pt(cx, cy)
    ctx.translateBy(x: center.x, y: center.y)
    ctx.rotate(by: angleDeg * .pi / 180.0)
    let half = sz(size) / 2.0
    let rect = CGRect(x: -half, y: -half, width: sz(size), height: sz(size))
    ctx.addPath(makeRoundedRectPath(rect, radius: sz(radius)))
    ctx.setFillColor(color)
    ctx.fillPath()
    ctx.restoreGState()
}

drawRotatedBlock(
    cx: 162, cy: 176, size: 24, radius: 7.0, angleDeg: 14,
    color: makeColor(125, 116, 250, 0.86, space: colorSpace)
)
drawRotatedBlock(
    cx: 185, cy: 151, size: 18, radius: 5.5, angleDeg: -12,
    color: makeColor(255, 140, 90, 0.88, space: colorSpace)
)
drawRotatedBlock(
    cx: 187, cy: 183, size: 14, radius: 4.5, angleDeg: 24,
    color: makeColor(50, 184, 248, 0.85, space: colorSpace)
)

ctx.restoreGState() // End multiply blend mode

// 4. Subtle crisp inner top highlight + delicate porcelain edge border
ctx.restoreGState() // End squircle clip

ctx.saveGState()
let innerBorderRect = iconRect.insetBy(dx: 2.0, dy: 2.0)
let innerBorderPath = makeRoundedRectPath(innerBorderRect, radius: cornerRadius - 2.0)
ctx.addPath(innerBorderPath)
ctx.setStrokeColor(makeColor(15, 23, 42, 0.075, space: colorSpace))
ctx.setLineWidth(4.0)
ctx.strokePath()
ctx.restoreGState()

guard let image = ctx.makeImage() else {
    fputs("Failed to finalize CGImage\n", stderr)
    exit(1)
}

let rep = NSBitmapImageRep(cgImage: image)
guard let pngData = rep.representation(using: .png, properties: [:]) else {
    fputs("Failed to encode PNG\n", stderr)
    exit(1)
}

do {
    let url = URL(fileURLWithPath: outputPath)
    try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    try pngData.write(to: url)
} catch {
    fputs("Failed to write PNG: \(error)\n", stderr)
    exit(1)
}
