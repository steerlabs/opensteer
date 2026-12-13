import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import QuartzCore
import ScreenCaptureKit

extension AppPolicy {
  /// Returns the deny category for `bundleIdentifier`, if it appears on the deny list
  /// or within a denied vendor family.
  static func denyCategory(for bundleIdentifier: String) -> DenyCategory? {
    let key = bundleIdentifier.lowercased()
    return denied[key] ?? family(of: key, in: deniedFamilies)
  }
}

enum PointGeometry {
  static let rejectedRoles: Set<String> = [
    "AXWebArea", "AXScrollArea", "AXSplitGroup", "AXWindow", "AXSheet",
  ]
  static let textRoles: Set<String> = [
    "AXTextArea", "AXTextField", "AXStaticText",
  ]
  static let maxWindowAreaRatio: CGFloat = 0.35
  static let maxUnsnappedTextHeight: CGFloat = 84

  static func region(from a: CGPoint, to b: CGPoint, in bounds: CGRect) -> CGRect? {
    let box = CGRect(
      x: min(a.x, b.x), y: min(a.y, b.y),
      width: abs(a.x - b.x), height: abs(a.y - b.y)
    ).intersection(bounds)
    return box.width >= 4 && box.height >= 4 ? box : nil
  }

  // Both the flipped picker and CGImage start at top left. Round inward so
  // adjacent pixels never ride along, including on a scaled external display.
  static func pixels(_ box: CGRect, in bounds: CGRect, size: CGSize) -> CGRect? {
    let clipped = bounds.intersection(box)
    guard !bounds.isEmpty, !clipped.isEmpty else { return nil }
    let x = size.width / bounds.width
    let y = size.height / bounds.height
    let left = ceil((clipped.minX - bounds.minX) * x)
    let top = ceil((clipped.minY - bounds.minY) * y)
    let width = floor((clipped.maxX - bounds.minX) * x) - left
    let height = floor((clipped.maxY - bounds.minY) * y) - top
    guard width > 0, height > 0 else { return nil }
    return CGRect(x: left, y: top, width: width, height: height)
  }

  /// Rejects container roles, full-window rectangles, oversized boxes (> 35% of window area),
  /// and tall text blocks (> 84pt) that did not resolve to an individual text line.
  static func shouldSuggestTarget(
    frame: CGRect,
    role: String?,
    windowFrame: CGRect,
    isTextLine: Bool
  ) -> Bool {
    guard !frame.isNull, !frame.isEmpty, frame.width >= 4, frame.height >= 4 else { return false }
    guard !windowFrame.isNull, !windowFrame.isEmpty, frame != windowFrame else { return false }
    if let role, rejectedRoles.contains(role) { return false }
    let windowArea = windowFrame.width * windowFrame.height
    let frameArea = frame.width * frame.height
    if windowArea > 0, frameArea / windowArea > maxWindowAreaRatio { return false }
    if !isTextLine, let role, textRoles.contains(role), frame.height > maxUnsnappedTextHeight {
      return false
    }
    return true
  }

  /// Places the drag dimensions pill 8pt below the selection right-aligned,
  /// falling inside bottom-right when there is no room below, or top-left when
  /// the selection is smaller than 60×24.
  static func badgeFrame(for selection: CGRect, badgeSize: CGSize, in bounds: CGRect) -> CGRect {
    let margin: CGFloat = 8
    let minX = bounds.minX + margin
    let maxX = max(minX, bounds.maxX - badgeSize.width - margin)
    let minY = bounds.minY + margin
    let maxY = max(minY, bounds.maxY - badgeSize.height - margin)

    let belowY = selection.maxY + 8
    let x: CGFloat
    let y: CGFloat
    if belowY + badgeSize.height <= bounds.maxY - margin {
      x = selection.maxX - badgeSize.width
      y = belowY
    } else if selection.width >= 60 && selection.height >= 24 {
      x = selection.maxX - badgeSize.width - 6
      y = selection.maxY - badgeSize.height - 6
    } else {
      x = selection.minX
      y = selection.minY - badgeSize.height - 8
    }

    return CGRect(
      x: min(max(x, minX), maxX).rounded(),
      y: min(max(y, minY), maxY).rounded(),
      width: badgeSize.width,
      height: badgeSize.height)
  }

  /// Computes the HUD's vertical placement with two-state latch hysteresis so it
  /// clears the pointer and target without jittering.
  static func hudPlacement(
    visibleRect: CGRect,
    hudWidth: CGFloat,
    pointer: CGPoint,
    target: CGRect?,
    currentlyAtBottom: Bool,
    lockPosition: Bool
  ) -> (origin: CGPoint, atBottom: Bool) {
    let topY = visibleRect.minY + OverlayStyle.hudInset
    let bottomY = max(
      topY, visibleRect.maxY - OverlayStyle.hudInset - OverlayStyle.hudHeight)
    let x = (visibleRect.midX - hudWidth / 2).rounded()

    if lockPosition {
      return (CGPoint(x: x, y: (currentlyAtBottom ? bottomY : topY).rounded()), currentlyAtBottom)
    }

    let topRect = CGRect(x: x, y: topY, width: hudWidth, height: OverlayStyle.hudHeight)
    let bottomRect = CGRect(x: x, y: bottomY, width: hudWidth, height: OverlayStyle.hudHeight)

    func isCrowded(_ rect: CGRect) -> Bool {
      if rect.insetBy(dx: -OverlayStyle.hudAvoid, dy: -OverlayStyle.hudAvoid).contains(pointer) {
        return true
      }
      if let target, rect.insetBy(dx: -12, dy: -12).intersects(target) {
        return true
      }
      return false
    }

    let topCrowded = isCrowded(topRect)
    let bottomCrowded = isCrowded(bottomRect)
    let nextAtBottom: Bool
    if !currentlyAtBottom {
      nextAtBottom = topCrowded && !bottomCrowded
    } else {
      nextAtBottom = !(bottomCrowded && !topCrowded)
    }
    return (CGPoint(x: x, y: (nextAtBottom ? bottomY : topY).rounded()), nextAtBottom)
  }
}

/// Fail-closed policy & UTF-16 safe normalization for highlighted text capture.
enum PointSelectionPolicy {
  static let maxSelectedTextUTF16 = 8_000

  /// Refuses password managers and macOS security surfaces while allowing terminals
  /// and normal apps.
  static func allowsApp(bundleId: String?) -> Bool {
    guard let bundleId, !bundleId.isEmpty else { return true }
    switch AppPolicy.denyCategory(for: bundleId) {
    case .passwordManager, .securitySurface:
      return false
    case .terminal, .automation, .opensteer, nil:
      return true
    }
  }

  /// Fails closed if the role/subrole query did not succeed, role is missing or
  /// `AXUnknown`, or the element is a secure text field.
  static func allowsFocusedElement(
    identityStatus: AXError,
    role: String?,
    subrole: String?
  ) -> Bool {
    guard identityStatus == .success else { return false }
    guard let role, !role.isEmpty, role != "AXUnknown" else { return false }
    guard !ActionReceipt.isSecure(role: role, subrole: subrole) else { return false }
    return true
  }

  /// Trims whitespace/newlines and caps to `maxUTF16` UTF-16 code units without
  /// ever splitting surrogate pairs or extended grapheme clusters.
  static func normalizeSelectedText(
    _ raw: String,
    maxUTF16: Int = maxSelectedTextUTF16
  ) -> (text: String, trimmed: Bool)? {
    guard maxUTF16 > 0 else { return nil }
    let trimmedWhitespace = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedWhitespace.isEmpty else { return nil }
    if trimmedWhitespace.utf16.count <= maxUTF16 {
      return (trimmedWhitespace, false)
    }

    var result = ""
    result.reserveCapacity(min(trimmedWhitespace.count, maxUTF16))
    var usedUTF16 = 0
    for character in trimmedWhitespace {
      let units = character.unicodeScalars.reduce(0) { $0 + $1.utf16.count }
      if usedUTF16 + units > maxUTF16 {
        // If even the first extended grapheme cluster exceeds the budget,
        // fall back to scalar boundaries so surrogate pairs stay intact.
        if result.isEmpty {
          for scalar in character.unicodeScalars {
            let scalarUnits = scalar.utf16.count
            guard usedUTF16 + scalarUnits <= maxUTF16 else { break }
            result.unicodeScalars.append(scalar)
            usedUTF16 += scalarUnits
          }
        }
        break
      }
      result.append(character)
      usedUTF16 += units
    }

    let final = result.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !final.isEmpty else { return nil }
    return (final, true)
  }

  static func sourceMetadata(name: String?, bundleId: String?) -> (label: String, bundleId: String?) {
    let trimmedName = (name ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let label = (!trimmedName.isEmpty && trimmedName.utf16.count <= 160) ? trimmedName : "Screen"
    let cleanBundle: String?
    if let bundleId, !bundleId.isEmpty, bundleId.utf16.count <= 255 {
      cleanBundle = bundleId
    } else {
      cleanBundle = nil
    }
    return (label, cleanBundle)
  }
}

/// Per-PID circuit breaker for AX hover lookups during a single pick session.
struct AXCircuitBreaker: Sendable {
  static let slowThreshold: TimeInterval = 0.085
  static let maxConsecutiveSlow = 2

  private var consecutiveSlow: [pid_t: Int] = [:]
  private var tripped: Set<pid_t> = []

  func isTripped(_ pid: pid_t) -> Bool {
    tripped.contains(pid)
  }

  mutating func record(pid: pid_t, timedOut: Bool, elapsed: TimeInterval) {
    if timedOut || elapsed > Self.slowThreshold {
      let count = (consecutiveSlow[pid] ?? 0) + 1
      consecutiveSlow[pid] = count
      if count >= Self.maxConsecutiveSlow {
        tripped.insert(pid)
      }
    } else {
      consecutiveSlow[pid] = 0
    }
  }
}

struct SelectedTextSnapshot: Sendable, Equatable {
  let text: String
  let trimmed: Bool
  let label: String
  let bundleId: String?
  /// Global CoreGraphics bounds of the highlighted range, if available.
  let globalBounds: CGRect?
}

private struct FrontmostAppInfo: Sendable {
  let pid: pid_t
  let name: String?
  let bundleId: String?
}

/// Dedicated serial GCD worker for Accessibility hit-testing and initial
/// highlighted-text capture. Uses a lock-protected 1-slot latest-wins mailbox
/// so at most one AX IPC is in flight system-wide at any instant.
private final class AXHitTestWorker: @unchecked Sendable {
  struct Query: Sendable {
    let generation: UInt64
    let pid: pid_t
    let bundlePath: String?
    let bundleId: String?
    let point: CGPoint
    let windowFrame: CGRect
    let windowID: CGWindowID
    let completion: @MainActor @Sendable (HitResult) -> Void
  }

  struct HitResult: Sendable {
    let generation: UInt64
    let windowID: CGWindowID
    let frame: CGRect?
    let isTextLine: Bool
    let isTextElement: Bool
    let secure: Bool
  }

  private let queue = DispatchQueue(label: "com.opensteer.point-picker.ax", qos: .userInteractive)
  private let lock = NSLock()
  private var generation: UInt64 = 0
  private var pending: Query?
  private var inFlight = false
  private var cancelled = false

  // Accessed exclusively on `queue`.
  private var circuitBreaker = AXCircuitBreaker()
  private var chromiumCache: [pid_t: Bool] = [:]

  func captureSelectedText(
    frontmost: FrontmostAppInfo,
    accessibilityTrusted: Bool,
    completion: @escaping @MainActor @Sendable (SelectedTextSnapshot?) -> Void
  ) {
    queue.async { [weak self] in
      guard let self, !self.isCancelled() else { return }
      let snapshot = Self.readSelectedText(
        frontmost: frontmost, accessibilityTrusted: accessibilityTrusted)
      guard !self.isCancelled() else { return }
      DispatchQueue.main.async {
        MainActor.assumeIsolated { completion(snapshot) }
      }
    }
  }

  @discardableResult
  func submit(
    pid: pid_t,
    bundlePath: String?,
    bundleId: String?,
    point: CGPoint,
    windowFrame: CGRect,
    windowID: CGWindowID,
    completion: @escaping @MainActor @Sendable (HitResult) -> Void
  ) -> UInt64 {
    let shouldDrain: Bool
    let gen: UInt64
    lock.lock()
    if cancelled {
      gen = generation
      lock.unlock()
      return gen
    }
    generation &+= 1
    gen = generation
    pending = Query(
      generation: gen,
      pid: pid,
      bundlePath: bundlePath,
      bundleId: bundleId,
      point: point,
      windowFrame: windowFrame,
      windowID: windowID,
      completion: completion)
    if !inFlight {
      inFlight = true
      shouldDrain = true
    } else {
      shouldDrain = false
    }
    lock.unlock()
    if shouldDrain {
      queue.async { [weak self] in self?.drain() }
    }
    return gen
  }

  func invalidatePending() {
    lock.lock()
    generation &+= 1
    pending = nil
    lock.unlock()
  }

  func cancel() {
    lock.lock()
    cancelled = true
    generation &+= 1
    pending = nil
    lock.unlock()
  }

  private func isCancelled() -> Bool {
    lock.lock()
    let value = cancelled
    lock.unlock()
    return value
  }

  private func isSuperseded(_ gen: UInt64) -> Bool {
    lock.lock()
    let stale = cancelled || generation != gen
    lock.unlock()
    return stale
  }

  private func drain() {
    while true {
      lock.lock()
      if cancelled {
        pending = nil
        inFlight = false
        lock.unlock()
        return
      }
      guard let query = pending else {
        inFlight = false
        lock.unlock()
        return
      }
      pending = nil
      lock.unlock()

      let result = execute(query)
      guard !isSuperseded(query.generation) else { continue }
      let completion = query.completion
      DispatchQueue.main.async {
        MainActor.assumeIsolated { completion(result) }
      }
    }
  }

  private func isChromiumLike(pid: pid_t, bundlePath: String?, bundleId: String?) -> Bool {
    if let cached = chromiumCache[pid] { return cached }
    let detected: Bool
    if let bundlePath, let bundleId {
      detected = ChromiumDetection.isChromiumLike(bundlePath: bundlePath, bundleId: bundleId)
    } else if let bundleId {
      detected = AppPolicy.isBrowser(bundleId)
    } else {
      detected = false
    }
    chromiumCache[pid] = detected
    return detected
  }

  // Geometry-only hover hit test: no titles, values, or text strings are ever read.
  private func execute(_ query: Query) -> HitResult {
    let empty = HitResult(
      generation: query.generation, windowID: query.windowID,
      frame: nil, isTextLine: false, isTextElement: false, secure: false)
    guard query.pid != ProcessInfo.processInfo.processIdentifier,
      !circuitBreaker.isTripped(query.pid)
    else { return empty }

    let chromium = isChromiumLike(
      pid: query.pid, bundlePath: query.bundlePath, bundleId: query.bundleId)
    let timeout: Float = chromium ? 0.06 : 0.08
    let started = CFAbsoluteTimeGetCurrent()
    var timedOut = false

    let app = AXUIElementCreateApplication(query.pid)
    AXUIElementSetMessagingTimeout(app, timeout)

    var hit: AXUIElement?
    let hitStatus = AXUIElementCopyElementAtPosition(
      app, Float(query.point.x), Float(query.point.y), &hit)
    let afterHit = CFAbsoluteTimeGetCurrent() - started
    if hitStatus == .cannotComplete && afterHit >= Double(timeout) * 0.8 {
      timedOut = true
    }
    guard hitStatus == .success, let hit else {
      circuitBreaker.record(pid: query.pid, timedOut: timedOut, elapsed: afterHit)
      return empty
    }

    guard !isSuperseded(query.generation) else { return empty }

    AXUIElementSetMessagingTimeout(hit, timeout)
    var rawValues: CFArray?
    let attrNames: [String] = [
      kAXRoleAttribute,
      kAXSubroleAttribute,
      kAXPositionAttribute,
      kAXSizeAttribute,
    ]
    let batchStatus = AXUIElementCopyMultipleAttributeValues(
      hit, attrNames as CFArray, AXCopyMultipleAttributeOptions(rawValue: 0), &rawValues)
    let afterBatch = CFAbsoluteTimeGetCurrent() - started
    if batchStatus == .cannotComplete && afterBatch >= Double(timeout) * 0.8 {
      timedOut = true
    }
    guard batchStatus == .success, let values = rawValues as? [AnyObject], values.count == 4 else {
      circuitBreaker.record(pid: query.pid, timedOut: timedOut, elapsed: afterBatch)
      return empty
    }

    let role = AXValueReader.string(values[0])
    let subrole = AXValueReader.string(values[1])
    if ActionReceipt.isSecure(role: role, subrole: subrole) {
      circuitBreaker.record(pid: query.pid, timedOut: timedOut, elapsed: afterBatch)
      return HitResult(
        generation: query.generation, windowID: query.windowID,
        frame: nil, isTextLine: false, isTextElement: false, secure: role != nil)
    }

    guard let elementFrame = AXValueReader.frame(position: values[2], size: values[3]),
      !elementFrame.isNull, !elementFrame.isEmpty
    else {
      circuitBreaker.record(pid: query.pid, timedOut: timedOut, elapsed: afterBatch)
      return empty
    }

    let isTextElement = role.map { PointGeometry.textRoles.contains($0) } ?? false
    if isTextElement, !isSuperseded(query.generation), afterBatch < Double(timeout) {
      if let lineRect = snapTextLine(
        element: hit, at: query.point, elementFrame: elementFrame,
        windowFrame: query.windowFrame, generation: query.generation,
        timeout: timeout, started: started, timedOut: &timedOut),
        PointGeometry.shouldSuggestTarget(
          frame: lineRect, role: role, windowFrame: query.windowFrame, isTextLine: true)
      {
        let totalElapsed = CFAbsoluteTimeGetCurrent() - started
        circuitBreaker.record(pid: query.pid, timedOut: timedOut, elapsed: totalElapsed)
        return HitResult(
          generation: query.generation, windowID: query.windowID,
          frame: lineRect, isTextLine: true, isTextElement: true, secure: false)
      }
    }

    let totalElapsed = CFAbsoluteTimeGetCurrent() - started
    circuitBreaker.record(pid: query.pid, timedOut: timedOut, elapsed: totalElapsed)

    guard elementFrame.contains(query.point), query.windowFrame.contains(elementFrame),
      PointGeometry.shouldSuggestTarget(
        frame: elementFrame, role: role, windowFrame: query.windowFrame, isTextLine: false)
    else {
      return empty
    }

    return HitResult(
      generation: query.generation, windowID: query.windowID,
      frame: elementFrame, isTextLine: false, isTextElement: isTextElement, secure: false)
  }

  // Geometry-only parameterized AX chain:
  // AXRangeForPosition -> AXLineForIndex -> AXRangeForLine -> AXBoundsForRange.
  // Never reads AXStringForRange or any text content.
  private func snapTextLine(
    element: AXUIElement,
    at point: CGPoint,
    elementFrame: CGRect,
    windowFrame: CGRect,
    generation: UInt64,
    timeout: Float,
    started: CFAbsoluteTime,
    timedOut: inout Bool
  ) -> CGRect? {
    func copyParameterized(_ attribute: String, parameter: CFTypeRef) -> CFTypeRef? {
      guard !isSuperseded(generation) else { return nil }
      let remaining = Double(timeout) - (CFAbsoluteTimeGetCurrent() - started)
      guard remaining > 0.005 else { return nil }
      var value: CFTypeRef?
      let status = AXUIElementCopyParameterizedAttributeValue(
        element, attribute as CFString, parameter, &value)
      if status == .cannotComplete && (CFAbsoluteTimeGetCurrent() - started) >= Double(timeout) * 0.8
      {
        timedOut = true
      }
      return status == .success ? value : nil
    }

    var mutablePoint = point
    guard let pointParam = AXValueCreate(.cgPoint, &mutablePoint),
      let posRangeValue = copyParameterized(
        kAXRangeForPositionParameterizedAttribute, parameter: pointParam),
      let charRange = Self.axRange(posRangeValue)
    else { return nil }

    let indexNumber = NSNumber(value: charRange.location)
    guard let lineValue = copyParameterized(
      kAXLineForIndexParameterizedAttribute, parameter: indexNumber),
      let lineNumber = lineValue as? NSNumber
    else { return nil }

    guard let lineRangeValue = copyParameterized(
      kAXRangeForLineParameterizedAttribute, parameter: lineNumber),
      var lineRange = Self.axRange(lineRangeValue),
      lineRange.length > 0
    else { return nil }

    guard let rangeParam = AXValueCreate(.cfRange, &lineRange),
      let boundsValue = copyParameterized(
        kAXBoundsForRangeParameterizedAttribute, parameter: rangeParam),
      let rawBounds = Self.axRect(boundsValue),
      !rawBounds.isNull, !rawBounds.isEmpty
    else { return nil }

    let clipped = rawBounds.intersection(elementFrame)
    guard !clipped.isNull, !clipped.isEmpty, clipped.width >= 4, clipped.height >= 4 else {
      return nil
    }

    let padded = clipped
      .insetBy(dx: -OverlayStyle.pointLinePad.width, dy: -OverlayStyle.pointLinePad.height)
      .intersection(windowFrame)
    guard !padded.isNull, !padded.isEmpty, padded.contains(point) else { return nil }
    return padded
  }

  /// Parallel fail-closed highlighted text capture from the frontmost application
  /// captured before the picker panel takes key status.
  private static func readSelectedText(
    frontmost: FrontmostAppInfo,
    accessibilityTrusted: Bool
  ) -> SelectedTextSnapshot? {
    guard accessibilityTrusted,
      frontmost.pid != ProcessInfo.processInfo.processIdentifier,
      PointSelectionPolicy.allowsApp(bundleId: frontmost.bundleId)
    else { return nil }

    let app = AXUIElementCreateApplication(frontmost.pid)
    AXUIElementSetMessagingTimeout(app, 0.08)

    var focusedRaw: CFTypeRef?
    guard AXUIElementCopyAttributeValue(
      app, kAXFocusedUIElementAttribute as CFString, &focusedRaw) == .success,
      let focusedRef = focusedRaw,
      CFGetTypeID(focusedRef) == AXUIElementGetTypeID()
    else { return nil }
    let focused = unsafeBitCast(focusedRef, to: AXUIElement.self)
    AXUIElementSetMessagingTimeout(focused, 0.08)

    // Verify role & subrole BEFORE ever touching kAXSelectedTextAttribute.
    var identityValues: CFArray?
    let identityStatus = AXUIElementCopyMultipleAttributeValues(
      focused,
      [kAXRoleAttribute, kAXSubroleAttribute] as CFArray,
      AXCopyMultipleAttributeOptions(rawValue: 0),
      &identityValues)
    let identity = identityValues as? [AnyObject]
    let role = identity?.count == 2 ? AXValueReader.string(identity?[0]) : nil
    let subrole = identity?.count == 2 ? AXValueReader.string(identity?[1]) : nil
    guard PointSelectionPolicy.allowsFocusedElement(
      identityStatus: identityStatus, role: role, subrole: subrole)
    else { return nil }

    var selectedRaw: CFTypeRef?
    guard AXUIElementCopyAttributeValue(
      focused, kAXSelectedTextAttribute as CFString, &selectedRaw) == .success,
      let rawText = selectedRaw as? String,
      let normalized = PointSelectionPolicy.normalizeSelectedText(rawText)
    else { return nil }

    // Optionally read the highlighted range's screen bounds for gentle pre-highlighting.
    var globalBounds: CGRect?
    var rangeRaw: CFTypeRef?
    if AXUIElementCopyAttributeValue(
      focused, kAXSelectedTextRangeAttribute as CFString, &rangeRaw) == .success,
      var range = axRange(rangeRaw),
      range.length > 0,
      let rangeParam = AXValueCreate(.cfRange, &range)
    {
      var boundsRaw: CFTypeRef?
      if AXUIElementCopyParameterizedAttributeValue(
        focused, kAXBoundsForRangeParameterizedAttribute as CFString, rangeParam, &boundsRaw)
        == .success,
        let rect = axRect(boundsRaw),
        !rect.isNull, !rect.isEmpty, rect.width >= 4, rect.height >= 4
      {
        globalBounds = rect
      }
    }

    let meta = PointSelectionPolicy.sourceMetadata(name: frontmost.name, bundleId: frontmost.bundleId)
    return SelectedTextSnapshot(
      text: normalized.text,
      trimmed: normalized.trimmed,
      label: meta.label,
      bundleId: meta.bundleId,
      globalBounds: globalBounds)
  }

  private static func axRange(_ value: CFTypeRef?) -> CFRange? {
    guard let value, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
    let axValue = unsafeBitCast(value, to: AXValue.self)
    guard AXValueGetType(axValue) == .cfRange else { return nil }
    var range = CFRange(location: 0, length: 0)
    return AXValueGetValue(axValue, .cfRange, &range) ? range : nil
  }

  private static func axRect(_ value: CFTypeRef?) -> CGRect? {
    guard let value, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
    let axValue = unsafeBitCast(value, to: AXValue.self)
    guard AXValueGetType(axValue) == .cgRect else { return nil }
    var rect = CGRect.zero
    return AXValueGetValue(axValue, .cgRect, &rect) ? rect : nil
  }
}

/// Only the explicit, user-initiated picker takes keys, so Escape and the
/// selection gesture never go through to the app in the picture.
@MainActor private final class PickPanel: NSPanel {
  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { false }
  override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect {
    frameRect
  }
}

@MainActor private final class PickPanelDelegate: NSObject, NSWindowDelegate {
  private let onResignKey: @MainActor () -> Void

  init(onResignKey: @escaping @MainActor () -> Void) {
    self.onResignKey = onResignKey
  }

  func windowDidResignKey(_ notification: Notification) {
    onResignKey()
  }
}

// MARK: - HUD Views

@MainActor private final class SelectedTextChipButton: NSView {
  override var isFlipped: Bool { true }
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

  var onSelect: (@MainActor () -> Void)?

  private let textLayer = CATextLayer()
  private let scale: CGFloat
  private var hovered = false
  private var pressed = false
  private var trackingArea: NSTrackingArea?

  private static let titleText = "❝ Use selected text ⏎"
  private static let textColor = OverlayStyle.rgb(0xF1CABE)
  private static let font = NSFont.systemFont(ofSize: 12, weight: .medium)
  static let height: CGFloat = 22
  private static let hPadding: CGFloat = 9

  let intrinsicWidth: CGFloat

  init(scale: CGFloat) {
    self.scale = scale
    let attributed = NSAttributedString(
      string: Self.titleText,
      attributes: [.font: Self.font, .foregroundColor: Self.textColor])
    let textSize = attributed.size()
    self.intrinsicWidth = ceil(textSize.width) + Self.hPadding * 2
    super.init(frame: CGRect(x: 0, y: 0, width: intrinsicWidth, height: Self.height))

    wantsLayer = true
    layer?.cornerRadius = Self.height / 2
    layer?.cornerCurve = .continuous
    layer?.borderWidth = 0.5
    layer?.borderColor = OverlayStyle.ember.withAlphaComponent(0.28).cgColor
    layer?.contentsScale = scale

    textLayer.string = attributed
    textLayer.contentsScale = scale
    textLayer.alignmentMode = .center
    textLayer.truncationMode = .none
    textLayer.isWrapped = false
    textLayer.frame = CGRect(
      x: Self.hPadding,
      y: floor((Self.height - ceil(textSize.height)) / 2),
      width: ceil(textSize.width),
      height: ceil(textSize.height))
    layer?.addSublayer(textLayer)
    updateFill()
  }

  required init?(coder: NSCoder) { nil }

  override func updateTrackingAreas() {
    super.updateTrackingAreas()
    if let trackingArea { removeTrackingArea(trackingArea) }
    let area = NSTrackingArea(
      rect: bounds,
      options: [.mouseEnteredAndExited, .cursorUpdate, .activeAlways, .inVisibleRect],
      owner: self,
      userInfo: nil)
    addTrackingArea(area)
    trackingArea = area
  }

  override func resetCursorRects() {
    addCursorRect(bounds, cursor: .pointingHand)
  }

  override func cursorUpdate(with event: NSEvent) {
    NSCursor.pointingHand.set()
  }

  override func mouseEntered(with event: NSEvent) {
    hovered = true
    updateFill()
    NSCursor.pointingHand.set()
  }

  override func mouseExited(with event: NSEvent) {
    hovered = false
    pressed = false
    updateFill()
    OverlayStyle.pointCursor.set()
  }

  override func mouseDown(with event: NSEvent) {
    pressed = true
    updateFill()
  }

  override func mouseDragged(with event: NSEvent) {
    let point = convert(event.locationInWindow, from: nil)
    let inside = bounds.contains(point)
    if pressed != inside {
      pressed = inside
      updateFill()
    }
  }

  override func mouseUp(with event: NSEvent) {
    let point = convert(event.locationInWindow, from: nil)
    let shouldTrigger = pressed && bounds.contains(point)
    pressed = false
    updateFill()
    if shouldTrigger {
      onSelect?()
    }
  }

  private func updateFill() {
    let alpha: CGFloat = pressed ? 0.30 : hovered ? 0.22 : 0.14
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    layer?.backgroundColor = OverlayStyle.ember.withAlphaComponent(alpha).cgColor
    CATransaction.commit()
  }
}

@MainActor private final class PickerHUDView: NSVisualEffectView {
  enum DisplayState: Equatable {
    case empty
    case target
    case textLine
    case selectedText
    case privateField
  }

  override var isFlipped: Bool { true }

  var onUseSelectedText: (@MainActor () -> Void)? {
    didSet { textChipButton.onSelect = onUseSelectedText }
  }

  private let scale: CGFloat
  private let contentView = NSView()
  private let amberDotLayer = CALayer()
  private let statusTextLayer = CATextLayer()
  private let escPillLayer = CALayer()
  private let escTextLayer = CATextLayer()
  let textChipButton: SelectedTextChipButton

  private(set) var displayState: DisplayState = .empty
  private(set) var fittingWidth: CGFloat = 220

  private static let statusFont = NSFont.systemFont(ofSize: 12.5, weight: .medium)
  private static let secondaryFont = NSFont.systemFont(ofSize: 12, weight: .medium)
  private static let escFont = NSFont.systemFont(ofSize: 10.5, weight: .medium)

  init(scale: CGFloat) {
    self.scale = scale
    self.textChipButton = SelectedTextChipButton(scale: scale)
    super.init(frame: CGRect(x: 0, y: 0, width: 220, height: OverlayStyle.hudHeight))

    material = .hudWindow
    blendingMode = .withinWindow
    state = .active
    appearance = NSAppearance(named: .darkAqua)
    wantsLayer = true
    layer?.cornerRadius = OverlayStyle.hudHeight / 2
    layer?.cornerCurve = .continuous
    layer?.masksToBounds = true
    layer?.contentsScale = scale

    contentView.wantsLayer = true
    contentView.layer?.isGeometryFlipped = true
    contentView.layer?.backgroundColor = OverlayStyle.surface.withAlphaComponent(0.55).cgColor
    contentView.layer?.cornerRadius = OverlayStyle.hudHeight / 2
    contentView.layer?.cornerCurve = .continuous
    contentView.layer?.borderWidth = 0.5
    contentView.layer?.borderColor = NSColor.white.withAlphaComponent(0.18).cgColor
    contentView.layer?.contentsScale = scale
    addSubview(contentView)

    amberDotLayer.backgroundColor = OverlayStyle.amber.cgColor
    amberDotLayer.cornerRadius = 3
    amberDotLayer.isHidden = true
    amberDotLayer.contentsScale = scale
    contentView.layer?.addSublayer(amberDotLayer)

    statusTextLayer.alignmentMode = .left
    statusTextLayer.truncationMode = .none
    statusTextLayer.isWrapped = false
    statusTextLayer.contentsScale = scale
    contentView.layer?.addSublayer(statusTextLayer)

    escPillLayer.backgroundColor = NSColor.white.withAlphaComponent(0.10).cgColor
    escPillLayer.borderWidth = 0.5
    escPillLayer.borderColor = NSColor.white.withAlphaComponent(0.16).cgColor
    escPillLayer.cornerRadius = 8
    escPillLayer.cornerCurve = .continuous
    escPillLayer.contentsScale = scale

    let escAttr = NSAttributedString(
      string: "esc",
      attributes: [
        .font: Self.escFont,
        .foregroundColor: NSColor.white.withAlphaComponent(0.72),
      ])
    let escTextSize = escAttr.size()
    let escPillWidth = ceil(escTextSize.width) + 12
    escPillLayer.bounds = CGRect(x: 0, y: 0, width: escPillWidth, height: 16)
    escTextLayer.string = escAttr
    escTextLayer.alignmentMode = .center
    escTextLayer.truncationMode = .none
    escTextLayer.isWrapped = false
    escTextLayer.contentsScale = scale
    escTextLayer.frame = CGRect(
      x: 6,
      y: floor((16 - ceil(escTextSize.height)) / 2),
      width: ceil(escTextSize.width),
      height: ceil(escTextSize.height))
    escPillLayer.addSublayer(escTextLayer)
    contentView.layer?.addSublayer(escPillLayer)

    textChipButton.isHidden = true
    contentView.addSubview(textChipButton)

    apply(state: .empty, force: true)
  }

  required init?(coder: NSCoder) { nil }

  override func hitTest(_ point: NSPoint) -> NSView? {
    guard !isHidden, alphaValue > 0.01, !textChipButton.isHidden else { return nil }
    let inChip = textChipButton.convert(point, from: superview)
    return textChipButton.bounds.contains(inChip) ? textChipButton : nil
  }

  @discardableResult
  func apply(state next: DisplayState, force: Bool = false) -> Bool {
    guard force || next != displayState else { return false }
    displayState = next

    let text: String
    let font: NSFont
    let color: NSColor
    switch next {
    case .empty:
      text = "Drag to select an area"
      font = Self.statusFont
      color = OverlayStyle.text.withAlphaComponent(0.92)
    case .target:
      text = "Click to select · Drag for an area"
      font = Self.statusFont
      color = OverlayStyle.text.withAlphaComponent(0.92)
    case .textLine:
      text = "Click for this line · Drag for an area"
      font = Self.statusFont
      color = OverlayStyle.text.withAlphaComponent(0.92)
    case .selectedText:
      text = "· or click or drag to pick"
      font = Self.secondaryFont
      color = OverlayStyle.text.withAlphaComponent(0.68)
    case .privateField:
      text = "Private field · Drag for an area"
      font = Self.statusFont
      color = OverlayStyle.text.withAlphaComponent(0.92)
    }

    let attributed = NSAttributedString(
      string: text,
      attributes: [.font: font, .foregroundColor: color])
    let textSize = attributed.size()
    let textW = ceil(textSize.width)
    let textH = ceil(textSize.height)
    let escW = escPillLayer.bounds.width
    let height = OverlayStyle.hudHeight

    CATransaction.begin()
    CATransaction.setDisableActions(true)

    statusTextLayer.string = attributed
    amberDotLayer.isHidden = next != .privateField
    textChipButton.isHidden = next != .selectedText

    var cursorX: CGFloat
    if next == .selectedText {
      cursorX = 5
      textChipButton.frame = CGRect(
        x: cursorX,
        y: (height - SelectedTextChipButton.height) / 2,
        width: textChipButton.intrinsicWidth,
        height: SelectedTextChipButton.height)
      cursorX += textChipButton.intrinsicWidth + 7
    } else if next == .privateField {
      cursorX = 12
      amberDotLayer.frame = CGRect(x: cursorX, y: (height - 6) / 2, width: 6, height: 6)
      cursorX += 6 + 7
    } else {
      cursorX = 12
    }

    statusTextLayer.frame = CGRect(
      x: cursorX,
      y: floor((height - textH) / 2),
      width: textW,
      height: textH)
    cursorX += textW + 9

    escPillLayer.frame = CGRect(
      x: cursorX,
      y: (height - 16) / 2,
      width: escW,
      height: 16)
    cursorX += escW + 8

    fittingWidth = ceil(cursorX)
    frame = CGRect(x: 0, y: 0, width: fittingWidth, height: height)
    contentView.frame = bounds

    CATransaction.commit()
    return true
  }
}

/// Transparent shadow host around `PickerHUDView` so the 32pt frosted capsule
/// can clip with `masksToBounds = true` while its drop shadow remains unclipped.
@MainActor private final class PickerHUDContainerView: NSView {
  override var isFlipped: Bool { true }

  let hudView: PickerHUDView

  init(scale: CGFloat) {
    self.hudView = PickerHUDView(scale: scale)
    super.init(frame: hudView.frame)
    wantsLayer = true
    layer?.masksToBounds = false
    layer?.zPosition = 10
    layer?.shadowColor = NSColor.black.cgColor
    layer?.shadowOpacity = 0.35
    layer?.shadowOffset = CGSize(width: 0, height: -8)
    layer?.shadowRadius = 12
    layer?.contentsScale = scale
    addSubview(hudView)
    updateShadowPath()
  }

  required init?(coder: NSCoder) { nil }

  func syncSize() {
    frame.size = hudView.frame.size
    hudView.frame = bounds
    updateShadowPath()
  }

  private func updateShadowPath() {
    let radius = OverlayStyle.hudHeight / 2
    layer?.shadowPath = CGPath(
      roundedRect: bounds, cornerWidth: radius, cornerHeight: radius, transform: nil)
  }

  override func hitTest(_ point: NSPoint) -> NSView? {
    guard !isHidden, alphaValue > 0.01 else { return nil }
    let local = convert(point, from: superview)
    guard bounds.contains(local) else { return nil }
    return hudView.hitTest(local)
  }
}

// MARK: - PointPicker

@MainActor final class PointPicker: NSView {
  struct Crop: Encodable, Equatable, Sendable {
    let jpeg: String?
    let selectedText: String?
    let trimmed: Bool?
    let label: String
    let bundleId: String?

    init(
      jpeg: String? = nil,
      selectedText: String? = nil,
      trimmed: Bool? = nil,
      label: String,
      bundleId: String?
    ) {
      self.jpeg = jpeg
      self.selectedText = selectedText
      self.trimmed = trimmed
      self.label = label
      self.bundleId = bundleId
    }
  }

  struct Result: Encodable, Equatable, Sendable {
    let crop: Crop?
  }

  private enum Outcome: Sendable {
    case image(CGRect)
    case selectedText(SelectedTextSnapshot)
    case cancelled(animated: Bool)
  }

  private static var picking = false
  private static weak var activePicker: PointPicker?

  /// Immediately dismisses an active picker (e.g. when the desktop IPC connection drops).
  static func cancelActive(error: (any Error)? = nil) {
    guard let picker = activePicker else { return }
    if let error {
      picker.fail(error)
    } else {
      picker.finish(.cancelled(animated: false))
    }
  }

  static func pick(check: @escaping @MainActor () throws -> Void) async throws -> Result {
    try check()
    guard Permissions.current().screenRecording == .granted else {
      throw HelperError(.permissionRequired, "Point requires Screen Recording on this Mac.")
    }
    guard !picking else {
      throw HelperError(.busy, "A Point selection is already in progress.")
    }
    guard
      let screen = NSScreen.screens.first(where: { $0.frame.contains(NSEvent.mouseLocation) })
        ?? NSScreen.main ?? NSScreen.screens.first,
      let id = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")]
        as? CGDirectDisplayID
    else {
      throw HelperError(.failed, "This display is no longer available.")
    }

    picking = true
    defer { picking = false }

    // Capture the frontmost application BEFORE ordering our panel front, and start
    // the fail-closed selected-text AX check in parallel with ScreenCaptureKit so it
    // adds 0ms to picker open latency.
    let frontmostInfo: FrontmostAppInfo? = NSWorkspace.shared.frontmostApplication.map { app in
      FrontmostAppInfo(
        pid: app.processIdentifier,
        name: app.localizedName,
        bundleId: app.bundleIdentifier)
    }
    let axWorker = AXHitTestWorker()
    defer { axWorker.cancel() }

    var earlySelectedText: SelectedTextSnapshot?
    weak var mountedPicker: PointPicker?
    if let frontmostInfo {
      axWorker.captureSelectedText(
        frontmost: frontmostInfo, accessibilityTrusted: AXIsProcessTrusted()
      ) { snapshot in
        guard let snapshot else { return }
        if let mountedPicker {
          mountedPicker.applySelectedText(snapshot)
        } else {
          earlySelectedText = snapshot
        }
      }
    }

    let content: SCShareableContent
    do {
      content = try await SCShareableContent.excludingDesktopWindows(
        true, onScreenWindowsOnly: true)
    } catch {
      if Permissions.current().screenRecording != .granted {
        throw HelperError(.permissionRequired, "Point requires Screen Recording on this Mac.")
      }
      throw HelperError(.failed, "This display could not be captured for Point.")
    }
    guard let display = content.displays.first(where: { $0.displayID == id }) else {
      throw HelperError(.failed, "This display is no longer available.")
    }

    let scale = max(1, screen.backingScaleFactor)
    let filter = SCContentFilter(display: display, excludingWindows: [])
    let config = SCStreamConfiguration()
    config.showsCursor = false
    config.width = Int(screen.frame.width * scale)
    config.height = Int(screen.frame.height * scale)
    try check()

    let frame = try await SCScreenshotManager.captureImage(
      contentFilter: filter, configuration: config)
    try check()

    let visibleRect = CGRect(
      x: screen.visibleFrame.minX - screen.frame.minX,
      y: screen.frame.maxY - screen.visibleFrame.maxY,
      width: screen.visibleFrame.width,
      height: screen.visibleFrame.height)

    let picker = PointPicker(
      frame: CGRect(origin: .zero, size: screen.frame.size),
      backdrop: frame,
      scale: scale,
      usableArea: visibleRect,
      axWorker: axWorker)
    picker.origin = display.frame.origin
    // ScreenCaptureKit enumerates windows but does not promise a z-order.
    let byID = Dictionary(
      content.windows.map { ($0.windowID, $0) }, uniquingKeysWith: { a, _ in a })
    picker.windows = WindowSnapshot.onScreenStacking().compactMap { byID[$0] }
      .filter { $0.isOnScreen && $0.windowLayer >= 0 }

    mountedPicker = picker
    if let earlySelectedText {
      picker.applySelectedText(earlySelectedText)
    }

    let panel = PickPanel(
      contentRect: screen.frame,
      styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered,
      defer: false)
    panel.level = .screenSaver
    panel.collectionBehavior = [
      .moveToActiveSpace, .fullScreenAuxiliary, .stationary, .ignoresCycle,
    ]
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = false
    panel.animationBehavior = .none
    panel.acceptsMouseMovedEvents = true
    panel.isReleasedWhenClosed = false
    panel.hidesOnDeactivate = false
    panel.sharingType = .none
    panel.contentView = picker

    let panelDelegate = PickPanelDelegate { [weak picker] in
      picker?.finish(.cancelled(animated: false))
    }
    panel.delegate = panelDelegate

    let observations = NotificationObservations()
    let workspaceNotifications: [Notification.Name] = [
      NSWorkspace.activeSpaceDidChangeNotification,
      NSWorkspace.sessionDidResignActiveNotification,
      NSWorkspace.screensDidSleepNotification,
      NSWorkspace.willSleepNotification,
    ]
    for name in workspaceNotifications {
      observations.observe(name, on: NSWorkspace.shared.notificationCenter) { [weak picker] _ in
        MainActor.assumeIsolated { picker?.finish(.cancelled(animated: false)) }
      }
    }
    observations.observe(
      NSApplication.didChangeScreenParametersNotification, on: .default
    ) { [weak picker] _ in
      MainActor.assumeIsolated { picker?.finish(.cancelled(animated: false)) }
    }

    activePicker = picker
    OverlayStyle.pointCursor.push()
    defer {
      if activePicker === picker { activePicker = nil }
      picker.cancelHoverWork()
      panel.delegate = nil
      panel.orderOut(nil)
      panel.close()
      NSCursor.pop()
      _ = observations
      _ = panelDelegate
    }

    panel.makeKeyAndOrderFront(nil)
    panel.makeFirstResponder(picker)
    guard panel.isKeyWindow else {
      throw HelperError(.failed, "The selection could not open on this display.")
    }

    let initialPointer = picker.convert(panel.mouseLocationOutsideOfEventStream, from: nil)
    picker.presentOpening(initialPointer: initialPointer)
    picker.aim(initialPointer, immediate: true)

    // Single 60s timeout + lightweight periodic check() watchdog (zero 50ms WindowServer polling).
    let until = ContinuousClock.now + .seconds(60)
    let watchdog = Task { @MainActor [weak picker] in
      while !Task.isCancelled {
        try? await Task.sleep(for: .milliseconds(500))
        guard !Task.isCancelled, let picker else { return }
        do {
          try check()
        } catch {
          picker.fail(error)
          return
        }
        if ContinuousClock.now >= until {
          picker.finish(.cancelled(animated: false))
          return
        }
      }
    }
    defer { watchdog.cancel() }

    let outcome = try await picker.awaitOutcome()
    watchdog.cancel()

    switch outcome {
    case .cancelled(let animated):
      if animated {
        await picker.animateDismiss(panel: panel)
      } else {
        panel.alphaValue = 0
      }
      return Result(crop: nil)

    case .selectedText(let snapshot):
      await picker.animateDismiss(panel: panel)
      try check()
      return Result(
        crop: Crop(
          jpeg: nil,
          selectedText: snapshot.text,
          trimmed: snapshot.trimmed ? true : nil,
          label: snapshot.label,
          bundleId: snapshot.bundleId))

    case .image(let box):
      guard
        let pixels = PointGeometry.pixels(
          box, in: picker.bounds,
          size: CGSize(width: frame.width, height: frame.height)),
        let cropped = frame.cropping(to: pixels)
      else {
        await picker.animateDismiss(panel: panel)
        return Result(crop: nil)
      }
      let source = picker.source(for: box)
      let captureScale = CGFloat(frame.width) / max(picker.bounds.width, 1)
      let target = WindowCapture.targetSize(points: box.size, captureScale: captureScale)

      async let encodedJPEG = Self.encodeCropOnUserInitiatedQueue(
        cropped, targetWidth: target.width, targetHeight: target.height)
      await picker.animateCapture(panel: panel, box: box)
      let jpeg = try await encodedJPEG
      try check()
      return Result(
        crop: Crop(
          jpeg: jpeg,
          selectedText: nil,
          trimmed: nil,
          label: source.name,
          bundleId: source.bundle))
    }
  }

  private nonisolated static func encodeCropOnUserInitiatedQueue(
    _ image: CGImage,
    targetWidth: Int,
    targetHeight: Int
  ) async throws -> String {
    try await withCheckedThrowingContinuation { continuation in
      DispatchQueue.global(qos: .userInitiated).async {
        do {
          let prepared: CGImage
          if image.width > targetWidth || image.height > targetHeight {
            prepared = try WindowCapture.resize(image, width: targetWidth, height: targetHeight)
          } else {
            prepared = image
          }
          let base64 = try WindowCapture.boundedJPEG(prepared).base64
          continuation.resume(returning: base64)
        } catch {
          continuation.resume(throwing: error)
        }
      }
    }
  }

  // MARK: - GPU Layer Tree

  private let rootLayer = CALayer()
  private let backdropLayer = CALayer()
  private let scrimLayer = CAShapeLayer()
  private let selectionHintLayer = CAShapeLayer()
  private let haloLayer = CAShapeLayer()
  private let ringLayer = CAShapeLayer()
  private let flashLayer = CALayer()
  private let flashMaskLayer = CAShapeLayer()
  private let badgeLayer = CALayer()
  private let badgeTextLayer = CATextLayer()
  private let hudContainer: PickerHUDContainerView

  private let scale: CGFloat
  private let framePixelSize: CGSize
  private let usableArea: CGRect
  private let axWorker: AXHitTestWorker
  private let accessibility = AXIsProcessTrusted()

  private var origin = CGPoint.zero
  private var windows: [SCWindow] = []
  private var bundlePathCache: [pid_t: String?] = [:]
  private var trackingArea: NSTrackingArea?

  // Hover / drag / selection state
  private var debounceItem: DispatchWorkItem?
  private var activeGeneration: UInt64 = 0
  private var start: CGPoint?
  private var target: CGRect?
  private var targetWindowID: CGWindowID?
  private var targetIsTextLine = false
  private var targetIsTextElement = false
  private var lastQueriedPoint: CGPoint?
  private var lastQueriedWindowID: CGWindowID?
  private var drag = false
  private var secure = false
  private var pointer = CGPoint.zero
  private var selectedText: SelectedTextSnapshot?
  private var hudAtBottom = false
  private var hudHiddenForDrag = false
  private var badgeVisible = false

  // Event-driven completion state
  private var continuation: CheckedContinuation<Outcome, any Error>?
  private var pendingOutcome: Outcome?
  private var pendingError: (any Error)?
  private var completed = false

  private static let badgeFont = NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .medium)

  private init(
    frame: CGRect,
    backdrop: CGImage,
    scale: CGFloat,
    usableArea: CGRect,
    axWorker: AXHitTestWorker
  ) {
    self.scale = scale
    self.framePixelSize = CGSize(width: backdrop.width, height: backdrop.height)
    self.usableArea = usableArea
    self.axWorker = axWorker
    self.hudContainer = PickerHUDContainerView(scale: scale)
    super.init(frame: frame)

    // Layer-hosting NSView in top-left coordinates; zero CPU draw(_:).
    rootLayer.isGeometryFlipped = true
    rootLayer.frame = bounds
    rootLayer.contentsScale = scale
    rootLayer.masksToBounds = true
    layer = rootLayer
    wantsLayer = true

    backdropLayer.frame = bounds
    backdropLayer.contents = backdrop
    backdropLayer.isOpaque = true
    backdropLayer.contentsGravity = .resize
    backdropLayer.contentsScale = scale
    rootLayer.addSublayer(backdropLayer)

    scrimLayer.frame = bounds
    scrimLayer.fillRule = .evenOdd
    scrimLayer.fillColor = NSColor.black.withAlphaComponent(OverlayStyle.pointScrim).cgColor
    scrimLayer.path = CGPath(rect: bounds, transform: nil)
    scrimLayer.opacity = 0
    scrimLayer.contentsScale = scale
    rootLayer.addSublayer(scrimLayer)

    selectionHintLayer.frame = bounds
    selectionHintLayer.fillColor = OverlayStyle.ember.withAlphaComponent(0.10).cgColor
    selectionHintLayer.strokeColor = OverlayStyle.emberRing.withAlphaComponent(0.55).cgColor
    selectionHintLayer.lineWidth = 1
    selectionHintLayer.opacity = 0
    selectionHintLayer.contentsScale = scale
    rootLayer.addSublayer(selectionHintLayer)

    haloLayer.frame = bounds
    haloLayer.fillColor = nil
    haloLayer.strokeColor = NSColor.black.withAlphaComponent(OverlayStyle.pointHaloOpacity).cgColor
    haloLayer.lineWidth = OverlayStyle.pointHalo
    haloLayer.opacity = 0
    haloLayer.contentsScale = scale
    rootLayer.addSublayer(haloLayer)

    ringLayer.frame = bounds
    ringLayer.fillColor = nil
    ringLayer.strokeColor = OverlayStyle.emberRing.cgColor
    ringLayer.lineWidth = OverlayStyle.pointRing
    ringLayer.opacity = 0
    ringLayer.contentsScale = scale
    rootLayer.addSublayer(ringLayer)

    flashMaskLayer.frame = bounds
    flashMaskLayer.contentsScale = scale
    flashLayer.frame = bounds
    flashLayer.backgroundColor = NSColor.white.cgColor
    flashLayer.opacity = 0
    flashLayer.mask = flashMaskLayer
    flashLayer.contentsScale = scale
    rootLayer.addSublayer(flashLayer)

    badgeLayer.backgroundColor = OverlayStyle.surface.withAlphaComponent(0.86).cgColor
    badgeLayer.borderWidth = 0.5
    badgeLayer.borderColor = NSColor.white.withAlphaComponent(0.14).cgColor
    badgeLayer.cornerRadius = 10
    badgeLayer.cornerCurve = .continuous
    badgeLayer.opacity = 0
    badgeLayer.contentsScale = scale
    badgeTextLayer.alignmentMode = .center
    badgeTextLayer.truncationMode = .none
    badgeTextLayer.isWrapped = false
    badgeTextLayer.contentsScale = scale
    badgeLayer.addSublayer(badgeTextLayer)
    rootLayer.addSublayer(badgeLayer)

    hudContainer.alphaValue = 0
    hudContainer.hudView.onUseSelectedText = { [weak self] in
      guard let self, let snapshot = self.selectedText else { return }
      self.finish(.selectedText(snapshot))
    }
    addSubview(hudContainer)
  }

  required init?(coder: NSCoder) { nil }

  override var isFlipped: Bool { true }
  override var acceptsFirstResponder: Bool { true }
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

  override func updateTrackingAreas() {
    super.updateTrackingAreas()
    if let trackingArea { removeTrackingArea(trackingArea) }
    let area = NSTrackingArea(
      rect: bounds,
      options: [.cursorUpdate, .mouseMoved, .activeAlways, .inVisibleRect],
      owner: self,
      userInfo: nil)
    addTrackingArea(area)
    trackingArea = area
  }

  override func resetCursorRects() {
    addCursorRect(bounds, cursor: OverlayStyle.pointCursor)
  }

  override func cursorUpdate(with event: NSEvent) {
    OverlayStyle.pointCursor.set()
  }

  // MARK: - Event-Driven Outcome

  private func awaitOutcome() async throws -> Outcome {
    if let pendingError { throw pendingError }
    if let pendingOutcome { return pendingOutcome }
    return try await withCheckedThrowingContinuation { cont in
      if let pendingError {
        cont.resume(throwing: pendingError)
      } else if let pendingOutcome {
        cont.resume(returning: pendingOutcome)
      } else {
        continuation = cont
      }
    }
  }

  private func finish(_ outcome: Outcome) {
    guard !completed else { return }
    completed = true
    cancelHoverWork()
    if let cont = continuation {
      continuation = nil
      cont.resume(returning: outcome)
    } else {
      pendingOutcome = outcome
    }
  }

  private func fail(_ error: any Error) {
    guard !completed else { return }
    completed = true
    cancelHoverWork()
    if let cont = continuation {
      continuation = nil
      cont.resume(throwing: error)
    } else {
      pendingError = error
    }
  }

  private func cancelHoverWork() {
    debounceItem?.cancel()
    debounceItem = nil
    axWorker.invalidatePending()
  }

  // MARK: - Input Events

  override func keyDown(with event: NSEvent) {
    guard !completed else { return }
    if event.keyCode == 53 {
      finish(.cancelled(animated: true))
    } else if (event.keyCode == 36 || event.keyCode == 76),
      !drag, start == nil, let snapshot = selectedText
    {
      finish(.selectedText(snapshot))
    }
  }

  override func cancelOperation(_ sender: Any?) {
    finish(.cancelled(animated: true))
  }

  override func rightMouseDown(with event: NSEvent) {
    finish(.cancelled(animated: true))
  }

  override func mouseMoved(with event: NSEvent) {
    guard !completed, start == nil else { return }
    let point = convert(event.locationInWindow, from: nil)
    if hudContainer.hitTest(point) != nil {
      cancelHoverWork()
      if target != nil || secure {
        setHoverTarget(nil, windowID: nil, isTextLine: false, isTextElement: false, secure: false)
      }
      return
    }
    aim(point, immediate: false)
  }

  override func mouseDown(with event: NSEvent) {
    guard !completed else { return }
    cancelHoverWork()
    let point = convert(event.locationInWindow, from: nil)
    start = point
    pointer = point
    if target?.contains(point) != true {
      setHoverTarget(nil, windowID: nil, isTextLine: false, isTextElement: false, secure: false)
    }
  }

  override func mouseDragged(with event: NSEvent) {
    guard !completed, let start else { return }
    pointer = convert(event.locationInWindow, from: nil)
    if drag || hypot(pointer.x - start.x, pointer.y - start.y) > 4 {
      if !drag {
        drag = true
        secure = false
        targetIsTextLine = false
        targetIsTextElement = false
        targetWindowID = nil
        setHUDHiddenForDrag(true)
        setSelectionHintVisible(false)
      }
      let box = PointGeometry.region(from: start, to: pointer, in: bounds)
      target = box
      updateDragSelection(box)
    }
  }

  override func mouseUp(with event: NSEvent) {
    guard !completed, start != nil else { return }
    if let target, !secure {
      finish(.image(target))
    } else {
      start = nil
      drag = false
      hideBadge()
      setHUDHiddenForDrag(false)
      setSelectionHintVisible(selectedText != nil)
      aim(convert(event.locationInWindow, from: nil), immediate: true)
    }
  }

  // MARK: - Selected Text Integration

  private func applySelectedText(_ snapshot: SelectedTextSnapshot) {
    guard !completed else { return }
    selectedText = snapshot

    if let globalBounds = snapshot.globalBounds {
      let local = globalBounds
        .offsetBy(dx: -origin.x, dy: -origin.y)
        .intersection(bounds)
      if !local.isNull, !local.isEmpty, local.width >= 4, local.height >= 4 {
        let path = Self.roundedPath(for: local, radius: 4)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        selectionHintLayer.path = path
        CATransaction.commit()
        if !drag {
          setSelectionHintVisible(true)
        }
      }
    }

    if !drag {
      refreshHUD(animatedPosition: false)
    }
  }

  private func setSelectionHintVisible(_ visible: Bool) {
    guard selectionHintLayer.path != nil else { return }
    let targetOpacity: Float = visible ? 1 : 0
    guard selectionHintLayer.opacity != targetOpacity else { return }
    if OverlayMotion.reduced {
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      selectionHintLayer.opacity = targetOpacity
      CATransaction.commit()
      return
    }
    let fade = CABasicAnimation(keyPath: "opacity")
    fade.fromValue = selectionHintLayer.presentation()?.opacity ?? selectionHintLayer.opacity
    fade.toValue = targetOpacity
    fade.duration = 0.14
    fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
    fade.preferredFrameRateRange = OverlayStyle.pointFrameRate
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    selectionHintLayer.opacity = targetOpacity
    selectionHintLayer.add(fade, forKey: "opacity")
    CATransaction.commit()
  }

  // MARK: - Hover Aiming & AX Dispatch

  private func aim(_ point: CGPoint, immediate: Bool) {
    pointer = point
    let global = CGPoint(x: origin.x + point.x, y: origin.y + point.y)
    let window = windows.first(where: { $0.frame.contains(global) })

    // Zero-flicker rule: keep current target while AX lookup is in flight; clear only
    // when pointer leaves current target or enters a different window.
    if let currentTarget = target {
      if !currentTarget.contains(point) || window?.windowID != targetWindowID {
        setHoverTarget(nil, windowID: nil, isTextLine: false, isTextElement: false, secure: false)
      }
    } else if secure, window?.windowID != targetWindowID {
      setHoverTarget(nil, windowID: nil, isTextLine: false, isTextElement: false, secure: false)
    }

    refreshHUD(animatedPosition: true)

    guard accessibility,
      let window,
      let owner = window.owningApplication,
      owner.processID != ProcessInfo.processInfo.processIdentifier
    else {
      cancelHoverWork()
      if target != nil || secure {
        setHoverTarget(nil, windowID: nil, isTextLine: false, isTextElement: false, secure: false)
      }
      return
    }

    let insideCurrentTarget = target?.contains(point) == true && window.windowID == targetWindowID
    let distanceFromLastQuery = lastQueriedPoint.map { hypot(point.x - $0.x, point.y - $0.y) }
      ?? .infinity
    if !immediate {
      if distanceFromLastQuery <= 6 && window.windowID == lastQueriedWindowID {
        return
      }
      if insideCurrentTarget && !targetIsTextElement {
        debounceItem?.cancel()
        debounceItem = nil
        return
      }
    }

    let pid = owner.processID
    let bundleId = owner.bundleIdentifier.isEmpty ? nil : owner.bundleIdentifier
    let bundlePath = cachedBundlePath(for: pid)
    let windowFrame = window.frame
    let windowID = window.windowID

    debounceItem?.cancel()
    let dispatchQuery: @MainActor () -> Void = { [weak self] in
      guard let self, !self.completed, self.start == nil else { return }
      self.lastQueriedPoint = point
      self.lastQueriedWindowID = windowID
      let gen = self.axWorker.submit(
        pid: pid,
        bundlePath: bundlePath,
        bundleId: bundleId,
        point: global,
        windowFrame: windowFrame,
        windowID: windowID
      ) { [weak self] result in
        guard let self, !self.completed, self.start == nil,
          result.generation == self.activeGeneration
        else { return }
        if result.secure {
          self.setHoverTarget(
            nil, windowID: result.windowID, isTextLine: false, isTextElement: false, secure: true)
          return
        }
        guard let hitGlobal = result.frame else {
          // Only clear if we didn't somehow move back into another valid target.
          if self.target != nil || self.secure {
            self.setHoverTarget(
              nil, windowID: nil, isTextLine: false, isTextElement: false, secure: false)
          }
          return
        }
        let local = hitGlobal
          .offsetBy(dx: -self.origin.x, dy: -self.origin.y)
          .intersection(self.bounds)
        guard !local.isNull, !local.isEmpty, local.width >= 4, local.height >= 4 else {
          self.setHoverTarget(
            nil, windowID: nil, isTextLine: false, isTextElement: false, secure: false)
          return
        }
        self.setHoverTarget(
          local,
          windowID: result.windowID,
          isTextLine: result.isTextLine,
          isTextElement: result.isTextElement,
          secure: false)
      }
      self.activeGeneration = gen
    }

    if immediate {
      debounceItem = nil
      dispatchQuery()
    } else {
      let item = DispatchWorkItem {
        MainActor.assumeIsolated { dispatchQuery() }
      }
      debounceItem = item
      DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(30), execute: item)
    }
  }

  private func cachedBundlePath(for pid: pid_t) -> String? {
    if let cached = bundlePathCache[pid] { return cached }
    let path = NSRunningApplication(processIdentifier: pid)?.bundleURL?.path
    bundlePathCache[pid] = path
    return path
  }

  // MARK: - GPU Layer Updates & Animations

  private func presentOpening(initialPointer: CGPoint) {
    pointer = initialPointer
    refreshHUD(animatedPosition: false)

    if OverlayMotion.reduced {
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      scrimLayer.opacity = 1
      CATransaction.commit()
      hudContainer.alphaValue = 1
      return
    }

    let scrimFade = CABasicAnimation(keyPath: "opacity")
    scrimFade.fromValue = Float(0)
    scrimFade.toValue = Float(1)
    scrimFade.duration = OverlayStyle.pointEnter
    scrimFade.timingFunction = CAMediaTimingFunction(name: .easeOut)
    scrimFade.preferredFrameRateRange = OverlayStyle.pointFrameRate

    CATransaction.begin()
    CATransaction.setDisableActions(true)
    scrimLayer.opacity = 1
    scrimLayer.add(scrimFade, forKey: "open")
    CATransaction.commit()

    NSAnimationContext.runAnimationGroup { context in
      context.duration = OverlayStyle.pointEnter
      context.timingFunction = CAMediaTimingFunction(name: .easeOut)
      hudContainer.animator().alphaValue = 1
    }
  }

  private func setHoverTarget(
    _ next: CGRect?,
    windowID: CGWindowID?,
    isTextLine: Bool,
    isTextElement: Bool,
    secure nextSecure: Bool
  ) {
    let previous = target
    let changed =
      previous != next || targetWindowID != windowID || targetIsTextLine != isTextLine
      || targetIsTextElement != isTextElement || secure != nextSecure
    guard changed else { return }

    target = next
    targetWindowID = windowID
    targetIsTextLine = isTextLine
    targetIsTextElement = isTextElement
    secure = nextSecure

    if previous != next {
      animateHoverLayers(from: previous, to: next)
    }
    refreshHUD(animatedPosition: true)
  }

  private func animateHoverLayers(from previous: CGRect?, to next: CGRect?) {
    let radius = OverlayStyle.pointRadius
    let outset = OverlayStyle.pointOutset
    let reduced = OverlayMotion.reduced

    CATransaction.begin()
    CATransaction.setDisableActions(true)

    guard let next else {
      scrimLayer.removeAnimation(forKey: "path")
      haloLayer.removeAnimation(forKey: "path")
      ringLayer.removeAnimation(forKey: "path")
      scrimLayer.path = CGPath(rect: bounds, transform: nil)
      if reduced {
        haloLayer.opacity = 0
        ringLayer.opacity = 0
      } else {
        fadeLayerOpacity(haloLayer, to: 0, duration: 0.10)
        fadeLayerOpacity(ringLayer, to: 0, duration: 0.10)
      }
      CATransaction.commit()
      return
    }

    let toScrim = Self.scrimPath(bounds: bounds, cutout: next, radius: radius)
    let toRingRect = next.insetBy(dx: -outset, dy: -outset)
    let toRing = Self.roundedPath(for: toRingRect, radius: radius + outset)

    if reduced {
      scrimLayer.removeAnimation(forKey: "path")
      haloLayer.removeAnimation(forKey: "path")
      ringLayer.removeAnimation(forKey: "path")
      scrimLayer.path = toScrim
      haloLayer.path = toRing
      ringLayer.path = toRing
      haloLayer.opacity = 1
      ringLayer.opacity = 1
      CATransaction.commit()
      return
    }

    let fromScrim: CGPath
    let fromRing: CGPath
    if previous == nil {
      // First appear: settle inward 4pt with matched path topology.
      let startCutout = next.insetBy(dx: -4, dy: -4).intersection(bounds)
      let startRingRect = startCutout.insetBy(dx: -outset, dy: -outset)
      fromScrim = Self.scrimPath(bounds: bounds, cutout: startCutout, radius: radius)
      fromRing = Self.roundedPath(for: startRingRect, radius: radius + outset)
      fadeLayerOpacity(haloLayer, to: 1, duration: 0.12)
      fadeLayerOpacity(ringLayer, to: 1, duration: 0.12)
    } else {
      fromScrim = scrimLayer.presentation()?.path ?? scrimLayer.path ?? toScrim
      fromRing = ringLayer.presentation()?.path ?? ringLayer.path ?? toRing
      haloLayer.opacity = 1
      ringLayer.opacity = 1
    }

    scrimLayer.path = toScrim
    haloLayer.path = toRing
    ringLayer.path = toRing

    scrimLayer.add(Self.makePathSpring(from: fromScrim, to: toScrim), forKey: "path")
    haloLayer.add(Self.makePathSpring(from: fromRing, to: toRing), forKey: "path")
    ringLayer.add(Self.makePathSpring(from: fromRing, to: toRing), forKey: "path")

    CATransaction.commit()
  }

  /// Instant 1:1 drag updates with active path springs removed and 2pt corner radius.
  private func updateDragSelection(_ box: CGRect?) {
    let radius: CGFloat = 2
    let outset = OverlayStyle.pointOutset

    CATransaction.begin()
    CATransaction.setDisableActions(true)
    scrimLayer.removeAnimation(forKey: "path")
    haloLayer.removeAnimation(forKey: "path")
    ringLayer.removeAnimation(forKey: "path")
    haloLayer.removeAnimation(forKey: "opacity")
    ringLayer.removeAnimation(forKey: "opacity")

    if let box {
      let scrim = Self.scrimPath(bounds: bounds, cutout: box, radius: radius)
      let ring = Self.roundedPath(for: box.insetBy(dx: -outset, dy: -outset), radius: radius)
      scrimLayer.path = scrim
      haloLayer.path = ring
      ringLayer.path = ring
      haloLayer.opacity = 1
      ringLayer.opacity = 1
      updateBadge(for: box)
    } else {
      scrimLayer.path = CGPath(rect: bounds, transform: nil)
      haloLayer.opacity = 0
      ringLayer.opacity = 0
      hideBadge()
    }
    CATransaction.commit()
  }

  private func updateBadge(for box: CGRect) {
    guard let px = PointGeometry.pixels(box, in: bounds, size: framePixelSize) else {
      hideBadge()
      return
    }
    let text = "\(Int(px.width)) × \(Int(px.height))"
    let attributed = NSAttributedString(
      string: text,
      attributes: [
        .font: Self.badgeFont,
        .foregroundColor: NSColor.white.withAlphaComponent(0.92),
      ])
    let textSize = attributed.size()
    let textW = ceil(textSize.width)
    let textH = ceil(textSize.height)
    let pillSize = CGSize(width: textW + 14, height: 20)
    let frame = PointGeometry.badgeFrame(for: box, badgeSize: pillSize, in: bounds)

    badgeLayer.frame = frame
    badgeTextLayer.string = attributed
    badgeTextLayer.frame = CGRect(
      x: 7,
      y: floor((20 - textH) / 2),
      width: textW,
      height: textH)

    if !badgeVisible {
      badgeVisible = true
      if OverlayMotion.reduced {
        badgeLayer.opacity = 1
      } else {
        fadeLayerOpacity(badgeLayer, to: 1, duration: 0.09)
      }
    }
  }

  private func hideBadge() {
    guard badgeVisible || badgeLayer.opacity > 0 else { return }
    badgeVisible = false
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    badgeLayer.removeAnimation(forKey: "opacity")
    badgeLayer.opacity = 0
    CATransaction.commit()
  }

  private func setHUDHiddenForDrag(_ hidden: Bool) {
    guard hudHiddenForDrag != hidden else { return }
    hudHiddenForDrag = hidden
    let targetAlpha: CGFloat = hidden ? 0 : 1
    if OverlayMotion.reduced {
      hudContainer.alphaValue = targetAlpha
      return
    }
    NSAnimationContext.runAnimationGroup { context in
      context.duration = OverlayStyle.pointExit
      context.timingFunction = CAMediaTimingFunction(name: .easeOut)
      hudContainer.animator().alphaValue = targetAlpha
    }
  }

  private func refreshHUD(animatedPosition: Bool) {
    let nextState: PickerHUDView.DisplayState
    if secure {
      nextState = .privateField
    } else if selectedText != nil {
      nextState = .selectedText
    } else if target != nil {
      nextState = targetIsTextLine ? .textLine : .target
    } else {
      nextState = .empty
    }

    let sizeChanged = hudContainer.hudView.apply(state: nextState)
    if sizeChanged {
      hudContainer.syncSize()
    }

    // Keep HUD anchored while the clickable selected-text chip is visible so it
    // never dodges away from the user trying to click it.
    let placement = PointGeometry.hudPlacement(
      visibleRect: usableArea,
      hudWidth: hudContainer.hudView.fittingWidth,
      pointer: pointer,
      target: drag ? nil : target,
      currentlyAtBottom: hudAtBottom,
      lockPosition: nextState == .selectedText)
    let sideChanged = placement.atBottom != hudAtBottom
    hudAtBottom = placement.atBottom

    let targetFrame = CGRect(origin: placement.origin, size: hudContainer.frame.size)
    guard hudContainer.frame != targetFrame else { return }

    if animatedPosition && sideChanged && !OverlayMotion.reduced {
      NSAnimationContext.runAnimationGroup { context in
        context.duration = 0.24
        context.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1.0, 0.36, 1.0)
        hudContainer.animator().frame = targetFrame
      }
    } else {
      hudContainer.frame = targetFrame
    }
  }

  // MARK: - Capture Shutter & Dismiss Animations

  private func animateCapture(panel: NSPanel, box: CGRect) async {
    guard !OverlayMotion.reduced else {
      panel.alphaValue = 0
      return
    }

    let radius: CGFloat = drag ? 2 : OverlayStyle.pointRadius
    let outset = OverlayStyle.pointOutset
    let scrim = Self.scrimPath(bounds: bounds, cutout: box, radius: radius)
    let ring = Self.roundedPath(
      for: box.insetBy(dx: -outset, dy: -outset),
      radius: drag ? radius : radius + outset)
    let cutoutPath = Self.roundedPath(for: box, radius: radius)

    CATransaction.begin()
    CATransaction.setDisableActions(true)
    scrimLayer.removeAllAnimations()
    haloLayer.removeAllAnimations()
    ringLayer.removeAllAnimations()
    scrimLayer.path = scrim
    haloLayer.path = ring
    ringLayer.path = ring
    haloLayer.opacity = 1
    ringLayer.opacity = 1
    selectionHintLayer.opacity = 0
    badgeLayer.opacity = 0

    let ringLock = CABasicAnimation(keyPath: "lineWidth")
    ringLock.fromValue = ringLayer.lineWidth
    ringLock.toValue = OverlayStyle.pointRingLocked
    ringLock.duration = 0.08
    ringLock.timingFunction = CAMediaTimingFunction(name: .easeOut)
    ringLock.preferredFrameRateRange = OverlayStyle.pointFrameRate
    ringLayer.lineWidth = OverlayStyle.pointRingLocked
    ringLayer.add(ringLock, forKey: "lockWidth")

    flashMaskLayer.path = cutoutPath
    let flash = CABasicAnimation(keyPath: "opacity")
    flash.fromValue = Float(0.22)
    flash.toValue = Float(0)
    flash.duration = OverlayStyle.pointShutter
    flash.timingFunction = CAMediaTimingFunction(name: .easeOut)
    flash.preferredFrameRateRange = OverlayStyle.pointFrameRate
    flashLayer.opacity = 0
    flashLayer.add(flash, forKey: "shutter")
    CATransaction.commit()

    NSAnimationContext.runAnimationGroup(
      { context in
        context.duration = 0.08
        context.timingFunction = CAMediaTimingFunction(name: .easeOut)
        hudContainer.animator().alphaValue = 0
      },
      completionHandler: nil)

    try? await Task.sleep(for: .milliseconds(100))
    await fadePanelOut(panel)
  }

  private func animateDismiss(panel: NSPanel) async {
    guard !OverlayMotion.reduced else {
      panel.alphaValue = 0
      return
    }
    await fadePanelOut(panel)
  }

  private func fadePanelOut(_ panel: NSPanel) async {
    await withCheckedContinuation { continuation in
      OverlayMotion.fade(panel, to: 0, duration: OverlayStyle.pointExit) {
        continuation.resume()
      }
    }
  }

  private func fadeLayerOpacity(_ layer: CALayer, to value: Float, duration: TimeInterval) {
    let from = layer.presentation()?.opacity ?? layer.opacity
    layer.opacity = value
    let anim = CABasicAnimation(keyPath: "opacity")
    anim.fromValue = from
    anim.toValue = value
    anim.duration = duration
    anim.timingFunction = CAMediaTimingFunction(name: .easeOut)
    anim.preferredFrameRateRange = OverlayStyle.pointFrameRate
    layer.add(anim, forKey: "opacity")
  }

  private static func makePathSpring(from: CGPath, to: CGPath) -> CASpringAnimation {
    let spring = CASpringAnimation(keyPath: "path")
    spring.fromValue = from
    spring.toValue = to
    spring.mass = OverlayStyle.pointSpring.mass
    spring.stiffness = OverlayStyle.pointSpring.stiffness
    spring.damping = OverlayStyle.pointSpring.damping
    spring.duration = spring.settlingDuration
    spring.preferredFrameRateRange = OverlayStyle.pointFrameRate
    return spring
  }

  private static func roundedPath(for rect: CGRect, radius: CGFloat) -> CGPath {
    // Keep corner radius strictly > 0 so CGPath(roundedRect:) always produces
    // identical segment counts for smooth CoreAnimation path interpolation.
    let r = max(0.5, min(radius, rect.width / 2, rect.height / 2))
    return CGPath(roundedRect: rect, cornerWidth: r, cornerHeight: r, transform: nil)
  }

  private static func scrimPath(bounds: CGRect, cutout: CGRect, radius: CGFloat) -> CGPath {
    let path = CGMutablePath()
    path.addRect(bounds)
    path.addPath(roundedPath(for: cutout, radius: radius))
    return path
  }

  // MARK: - Window Attribution

  private func source(for box: CGRect) -> (name: String, bundle: String?) {
    let global = box.offsetBy(dx: origin.x, dy: origin.y)
    guard let first = windows.first(where: { $0.frame.intersects(global) }),
      first.frame.contains(global), let owner = first.owningApplication,
      let state = KeyWindow.captureState(first.windowID, processIdentifier: owner.processID),
      state.isOnScreen, state.frame == first.frame
    else { return ("Screen", nil) }
    let meta = PointSelectionPolicy.sourceMetadata(
      name: owner.applicationName, bundleId: owner.bundleIdentifier)
    return (meta.label, meta.bundleId)
  }
}
