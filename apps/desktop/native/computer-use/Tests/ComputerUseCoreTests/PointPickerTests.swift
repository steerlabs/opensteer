import ApplicationServices
import CoreGraphics
import Foundation
import XCTest

@testable import ComputerUseCore

final class PointPickerTests: XCTestCase {
  func testReverseDragClipsAndRejectsSlivers() {
    let bounds = CGRect(x: 0, y: 0, width: 200, height: 100)
    XCTAssertEqual(
      PointGeometry.region(from: CGPoint(x: 190, y: 90), to: CGPoint(x: -2, y: 20), in: bounds),
      CGRect(x: 0, y: 20, width: 190, height: 70))
    XCTAssertNil(PointGeometry.region(from: .zero, to: CGPoint(x: 1, y: 50), in: bounds))
  }

  func testOnlyInteriorPixelsOnScaledScreen() {
    let bounds = CGRect(x: -200, y: 100, width: 200, height: 100)
    XCTAssertEqual(
      PointGeometry.pixels(
        CGRect(x: -220, y: 115.2, width: 30.2, height: 40.5),
        in: bounds, size: CGSize(width: 400, height: 150)),
      CGRect(x: 0, y: 23, width: 20, height: 60))
    XCTAssertNil(PointGeometry.pixels(.zero, in: bounds, size: bounds.size))
  }

  func testShouldSuggestTargetRejectsContainersOversizedAndUnsnappedTallText() {
    let window = CGRect(x: 100, y: 100, width: 1_000, height: 800)  // area = 800_000

    for role in ["AXWebArea", "AXScrollArea", "AXSplitGroup", "AXWindow", "AXSheet"] {
      XCTAssertFalse(
        PointGeometry.shouldSuggestTarget(
          frame: CGRect(x: 120, y: 120, width: 200, height: 100),
          role: role,
          windowFrame: window,
          isTextLine: false),
        "Container role \(role) must be rejected")
    }

    // Equal to window frame -> rejected
    XCTAssertFalse(
      PointGeometry.shouldSuggestTarget(
        frame: window, role: "AXGroup", windowFrame: window, isTextLine: false))

    // Tiny sliver (< 4pt) -> rejected
    XCTAssertFalse(
      PointGeometry.shouldSuggestTarget(
        frame: CGRect(x: 120, y: 120, width: 3, height: 24),
        role: "AXButton",
        windowFrame: window,
        isTextLine: false))

    // Area > 35% of window (300_000 / 800_000 = 37.5%) -> rejected
    XCTAssertFalse(
      PointGeometry.shouldSuggestTarget(
        frame: CGRect(x: 120, y: 120, width: 600, height: 500),
        role: "AXGroup",
        windowFrame: window,
        isTextLine: false))

    // Area <= 35% of window (240_000 / 800_000 = 30%) -> accepted for normal control
    XCTAssertTrue(
      PointGeometry.shouldSuggestTarget(
        frame: CGRect(x: 120, y: 120, width: 600, height: 400),
        role: "AXImage",
        windowFrame: window,
        isTextLine: false))

    // Normal button -> accepted
    XCTAssertTrue(
      PointGeometry.shouldSuggestTarget(
        frame: CGRect(x: 140, y: 140, width: 96, height: 32),
        role: "AXButton",
        windowFrame: window,
        isTextLine: false))

    // Text roles taller than 84pt without line snapping -> rejected
    for role in ["AXTextArea", "AXTextField", "AXStaticText"] {
      XCTAssertFalse(
        PointGeometry.shouldSuggestTarget(
          frame: CGRect(x: 150, y: 150, width: 320, height: 85),
          role: role,
          windowFrame: window,
          isTextLine: false),
        "Tall unsnapped \(role) must be rejected")
    }

    // Short text element (<= 84pt) without line snapping -> accepted
    XCTAssertTrue(
      PointGeometry.shouldSuggestTarget(
        frame: CGRect(x: 150, y: 150, width: 240, height: 28),
        role: "AXTextField",
        windowFrame: window,
        isTextLine: false))

    // Snapped text line inside a text role -> accepted
    XCTAssertTrue(
      PointGeometry.shouldSuggestTarget(
        frame: CGRect(x: 150, y: 150, width: 420, height: 20),
        role: "AXTextArea",
        windowFrame: window,
        isTextLine: true))
  }

  func testBadgePlacementHandlesBelowInsideAndSmallTopLeftFallback() {
    let bounds = CGRect(x: 0, y: 0, width: 1_000, height: 600)
    let badgeSize = CGSize(width: 84, height: 20)

    // Room below: 8pt below selection, right-aligned
    let normal = PointGeometry.badgeFrame(
      for: CGRect(x: 200, y: 100, width: 200, height: 120),
      badgeSize: badgeSize,
      in: bounds)
    XCTAssertEqual(normal, CGRect(x: 316, y: 228, width: 84, height: 20))

    // No room below, box >= 60x24: falls inside bottom-right
    let nearBottom = PointGeometry.badgeFrame(
      for: CGRect(x: 200, y: 500, width: 180, height: 90),
      badgeSize: badgeSize,
      in: bounds)
    XCTAssertEqual(nearBottom, CGRect(x: 290, y: 564, width: 84, height: 20))

    // No room below, box < 60x24: falls to top-left above box
    let tinyNearBottom = PointGeometry.badgeFrame(
      for: CGRect(x: 200, y: 576, width: 40, height: 18),
      badgeSize: badgeSize,
      in: bounds)
    XCTAssertEqual(tinyNearBottom, CGRect(x: 200, y: 548, width: 84, height: 20))
  }

  func testHUDPlacementAvoidsPointerWithHysteresisAndLocksForSelectedTextChip() {
    let visible = CGRect(x: 0, y: 38, width: 1_512, height: 874)  // clears 38pt notch & 70pt dock
    let hudWidth: CGFloat = 280

    // Starts at top below menu bar + hudInset (38 + 16 = 54)
    let initial = PointGeometry.hudPlacement(
      visibleRect: visible, hudWidth: hudWidth,
      pointer: CGPoint(x: 756, y: 500), target: nil,
      currentlyAtBottom: false, lockPosition: false)
    XCTAssertFalse(initial.atBottom)
    XCTAssertEqual(initial.origin.y, 54)

    // Pointer enters top hudAvoid (88pt) -> slides to bottom (38 + 874 - 16 - 32 = 864)
    let dodged = PointGeometry.hudPlacement(
      visibleRect: visible, hudWidth: hudWidth,
      pointer: CGPoint(x: 756, y: 120), target: nil,
      currentlyAtBottom: false, lockPosition: false)
    XCTAssertTrue(dodged.atBottom)
    XCTAssertEqual(dodged.origin.y, 864)

    // Pointer moves back to middle -> hysteresis holds HUD at bottom (no jitter)
    let held = PointGeometry.hudPlacement(
      visibleRect: visible, hudWidth: hudWidth,
      pointer: CGPoint(x: 756, y: 500), target: nil,
      currentlyAtBottom: true, lockPosition: false)
    XCTAssertTrue(held.atBottom)
    XCTAssertEqual(held.origin.y, 864)

    // Pointer enters bottom hudAvoid -> returns cleanly to top
    let returned = PointGeometry.hudPlacement(
      visibleRect: visible, hudWidth: hudWidth,
      pointer: CGPoint(x: 756, y: 840), target: nil,
      currentlyAtBottom: true, lockPosition: false)
    XCTAssertFalse(returned.atBottom)
    XCTAssertEqual(returned.origin.y, 54)

    // Locked position (clickable selected-text chip): never flees from pointer
    let locked = PointGeometry.hudPlacement(
      visibleRect: visible, hudWidth: hudWidth,
      pointer: CGPoint(x: 756, y: 70), target: nil,
      currentlyAtBottom: false, lockPosition: true)
    XCTAssertFalse(locked.atBottom)
    XCTAssertEqual(locked.origin.y, 54)
  }

  func testSelectedTextPolicyFailsClosedOnSensitiveAppsAndFieldsButAllowsTerminals() {
    // Password managers & security surfaces refused (including vendor families & mixed case)
    XCTAssertFalse(PointSelectionPolicy.allowsApp(bundleId: "com.apple.Passwords"))
    XCTAssertFalse(PointSelectionPolicy.allowsApp(bundleId: "COM.APPLE.KEYCHAINACCESS"))
    XCTAssertFalse(PointSelectionPolicy.allowsApp(bundleId: "com.1password.1password"))
    XCTAssertFalse(PointSelectionPolicy.allowsApp(bundleId: "com.agilebits.onepassword7-setapp"))
    XCTAssertFalse(PointSelectionPolicy.allowsApp(bundleId: "com.bitwarden.desktop"))
    XCTAssertFalse(PointSelectionPolicy.allowsApp(bundleId: "com.opensteer.passwords"))
    XCTAssertFalse(PointSelectionPolicy.allowsApp(bundleId: "com.apple.SecurityAgent"))
    XCTAssertFalse(
      PointSelectionPolicy.allowsApp(bundleId: "com.apple.LocalAuthentication.UIAgent"))

    // Terminals & normal apps allowed
    XCTAssertTrue(PointSelectionPolicy.allowsApp(bundleId: "com.apple.Terminal"))
    XCTAssertTrue(PointSelectionPolicy.allowsApp(bundleId: "com.googlecode.iterm2"))
    XCTAssertTrue(PointSelectionPolicy.allowsApp(bundleId: "com.mitchellh.ghostty"))
    XCTAssertTrue(PointSelectionPolicy.allowsApp(bundleId: "dev.warp.warp-stable"))
    XCTAssertTrue(PointSelectionPolicy.allowsApp(bundleId: "com.apple.Notes"))
    XCTAssertTrue(PointSelectionPolicy.allowsApp(bundleId: "com.google.Chrome"))
    XCTAssertTrue(PointSelectionPolicy.allowsApp(bundleId: nil))

    // Focused element identity checks fail closed
    XCTAssertFalse(
      PointSelectionPolicy.allowsFocusedElement(
        identityStatus: .cannotComplete, role: "AXTextArea", subrole: nil))
    XCTAssertFalse(
      PointSelectionPolicy.allowsFocusedElement(
        identityStatus: .success, role: nil, subrole: nil))
    XCTAssertFalse(
      PointSelectionPolicy.allowsFocusedElement(
        identityStatus: .success, role: "", subrole: nil))
    XCTAssertFalse(
      PointSelectionPolicy.allowsFocusedElement(
        identityStatus: .success, role: "AXUnknown", subrole: nil))
    XCTAssertFalse(
      PointSelectionPolicy.allowsFocusedElement(
        identityStatus: .success, role: "AXSecureTextField", subrole: nil))
    XCTAssertFalse(
      PointSelectionPolicy.allowsFocusedElement(
        identityStatus: .success, role: "AXTextField", subrole: "AXSecureTextField"))

    // Normal text elements allowed
    XCTAssertTrue(
      PointSelectionPolicy.allowsFocusedElement(
        identityStatus: .success, role: "AXTextArea", subrole: nil))
    XCTAssertTrue(
      PointSelectionPolicy.allowsFocusedElement(
        identityStatus: .success, role: "AXTextField", subrole: "AXSearchField"))
    XCTAssertTrue(
      PointSelectionPolicy.allowsFocusedElement(
        identityStatus: .success, role: "AXStaticText", subrole: nil))
  }

  func testSelectedTextNormalizationTrimsAndCapsUTF16WithoutSplittingSurrogatePairs() {
    XCTAssertNil(PointSelectionPolicy.normalizeSelectedText(""))
    XCTAssertNil(PointSelectionPolicy.normalizeSelectedText("   \n\t  "))

    let short = PointSelectionPolicy.normalizeSelectedText("  hello world \n")
    XCTAssertEqual(short?.text, "hello world")
    XCTAssertEqual(short?.trimmed, false)

    // Exactly 8,000 UTF-16 code units (4,000 supplementary-plane emoji) is not trimmed.
    let exactEmoji = String(repeating: "😀", count: 4_000)
    XCTAssertEqual(exactEmoji.utf16.count, 8_000)
    let exactResult = PointSelectionPolicy.normalizeSelectedText(exactEmoji)
    XCTAssertEqual(exactResult?.text, exactEmoji)
    XCTAssertEqual(exactResult?.trimmed, false)

    // 1 ASCII + 4,000 emoji = 8,001 UTF-16 units -> must drop whole final emoji (7,999 units)
    // and never split a UTF-16 surrogate pair.
    let overflowEmoji = "a" + exactEmoji
    XCTAssertEqual(overflowEmoji.utf16.count, 8_001)
    let capped = PointSelectionPolicy.normalizeSelectedText(overflowEmoji)
    XCTAssertEqual(capped?.trimmed, true)
    XCTAssertEqual(capped?.text.utf16.count, 7_999)
    XCTAssertEqual(capped?.text, "a" + String(repeating: "😀", count: 3_999))

    // Multi-scalar grapheme cluster right at a small limit stays intact.
    let flag = "🇺🇸"  // 4 UTF-16 code units
    let smallCap = PointSelectionPolicy.normalizeSelectedText("ab" + flag + "cd", maxUTF16: 5)
    XCTAssertEqual(smallCap?.text, "ab")
    XCTAssertEqual(smallCap?.trimmed, true)

    // Trailing whitespace exposed by truncation is cleaned up.
    let trailingSpaces = "hello     world"
    let cleaned = PointSelectionPolicy.normalizeSelectedText(trailingSpaces, maxUTF16: 8)
    XCTAssertEqual(cleaned?.text, "hello")
    XCTAssertEqual(cleaned?.trimmed, true)
  }

  func testAXCircuitBreakerTripsOnlyAfterTwoConsecutiveSlowCallsPerPID() {
    var breaker = AXCircuitBreaker()
    let slowPID: pid_t = 4242
    let fastPID: pid_t = 4243

    // One slow call does not trip.
    breaker.record(pid: slowPID, timedOut: false, elapsed: 0.090)
    XCTAssertFalse(breaker.isTripped(slowPID))

    // Fast call resets consecutive streak.
    breaker.record(pid: slowPID, timedOut: false, elapsed: 0.015)
    XCTAssertFalse(breaker.isTripped(slowPID))

    // Timeout followed by slow call trips only `slowPID`.
    breaker.record(pid: slowPID, timedOut: true, elapsed: 0.060)
    XCTAssertFalse(breaker.isTripped(slowPID))
    breaker.record(pid: slowPID, timedOut: false, elapsed: 0.095)
    XCTAssertTrue(breaker.isTripped(slowPID))
    XCTAssertFalse(breaker.isTripped(fastPID))
  }

  func testCropWireEncodingIsMutuallyExclusiveAndOmitsNilFields() throws {
    let encoder = JSONEncoder()

    let imageCrop = PointPicker.Crop(jpeg: "/9j/2Q==", label: "Notes", bundleId: "com.apple.Notes")
    let imageJSON = try XCTUnwrap(
      try JSONSerialization.jsonObject(with: try encoder.encode(imageCrop)) as? [String: Any])
    XCTAssertEqual(imageJSON["jpeg"] as? String, "/9j/2Q==")
    XCTAssertEqual(imageJSON["label"] as? String, "Notes")
    XCTAssertEqual(imageJSON["bundleId"] as? String, "com.apple.Notes")
    XCTAssertNil(imageJSON["selectedText"])
    XCTAssertNil(imageJSON["trimmed"])

    let textCrop = PointPicker.Crop(
      selectedText: "Highlighted text", trimmed: nil, label: "Terminal",
      bundleId: "com.apple.Terminal")
    let textJSON = try XCTUnwrap(
      try JSONSerialization.jsonObject(with: try encoder.encode(textCrop)) as? [String: Any])
    XCTAssertNil(textJSON["jpeg"])
    XCTAssertEqual(textJSON["selectedText"] as? String, "Highlighted text")
    XCTAssertNil(textJSON["trimmed"])
    XCTAssertEqual(textJSON["label"] as? String, "Terminal")

    let trimmedTextCrop = PointPicker.Crop(
      selectedText: "Long quote", trimmed: true, label: "Notes", bundleId: nil)
    let trimmedJSON = try XCTUnwrap(
      try JSONSerialization.jsonObject(with: try encoder.encode(trimmedTextCrop)) as? [String: Any])
    XCTAssertNil(trimmedJSON["jpeg"])
    XCTAssertEqual(trimmedJSON["selectedText"] as? String, "Long quote")
    XCTAssertEqual(trimmedJSON["trimmed"] as? Bool, true)
    XCTAssertNil(trimmedJSON["bundleId"])
  }

  func testWindowCaptureBoundedJPEGPreCheckMatchesActualBase64LengthAndHonorsBound() throws {
    for rawLength in [0, 1, 2, 3, 4, 5, 6, 7, 15, 16, 17, 100, 101, 102, 449_999, 450_000] {
      let actual = Data(repeating: 0xAB, count: rawLength).base64EncodedString().utf8.count
      XCTAssertEqual(
        WindowCapture.base64ByteCount(forRawBytes: rawLength), actual,
        "Pre-check byte count must match exact RFC 4648 base64 length for \(rawLength) bytes")
    }

    // Generate a high-entropy 256×256 image and verify boundedJPEG shrinks under a tight cap.
    let side = 256
    var pixels = [UInt8](repeating: 0, count: side * side * 4)
    var state: UInt64 = 0x9E37_79B9_7F4A_7C15
    for offset in stride(from: 0, to: pixels.count, by: 4) {
      state ^= state << 13
      state ^= state >> 7
      state ^= state << 17
      pixels[offset] = UInt8(truncatingIfNeeded: state)
      pixels[offset + 1] = UInt8(truncatingIfNeeded: state >> 8)
      pixels[offset + 2] = UInt8(truncatingIfNeeded: state >> 16)
      pixels[offset + 3] = 255
    }
    let provider = try XCTUnwrap(CGDataProvider(data: Data(pixels) as CFData))
    let image = try XCTUnwrap(
      CGImage(
        width: side,
        height: side,
        bitsPerComponent: 8,
        bitsPerPixel: 32,
        bytesPerRow: side * 4,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue),
        provider: provider,
        decode: nil,
        shouldInterpolate: false,
        intent: .defaultIntent))

    let limit = 12_000
    let bounded = try WindowCapture.boundedJPEG(image, maxBase64Bytes: limit)
    XCTAssertLessThanOrEqual(bounded.base64.utf8.count, limit)
    let decoded = try XCTUnwrap(Data(base64Encoded: bounded.base64))
    XCTAssertEqual(
      WindowCapture.base64ByteCount(forRawBytes: decoded.count), bounded.base64.utf8.count)
    XCTAssertLessThan(bounded.image.width, side)
  }

  @MainActor
  func testOverlayStylePointCursorGeometry() {
    let cursor = OverlayStyle.pointCursor
    XCTAssertEqual(cursor.image.size, NSSize(width: 32, height: 32))
    XCTAssertEqual(cursor.hotSpot, NSPoint(x: 16, y: 16))
  }
}
