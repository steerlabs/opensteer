import AppKit
import ApplicationServices
import ScreenCaptureKit

enum PointGeometry {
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

@MainActor final class PointPicker: NSView {
  struct Crop: Encodable {
    let jpeg: String
    let label: String
    let bundleId: String?
  }
  struct Result: Encodable { let crop: Crop? }
  private static var picking = false

  static func pick(check: @escaping @MainActor () throws -> Void) async throws -> Result {
    try check()
    guard !picking, Permissions.current().screenRecording == .granted,
      let screen = NSScreen.screens.first(where: { $0.frame.contains(NSEvent.mouseLocation) }),
      let id = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")]
        as? CGDirectDisplayID
    else { throw HelperError(.unsupported, "Point requires Screen Recording on this Mac.") }
    picking = true
    defer { picking = false }
    let content = try await SCShareableContent.excludingDesktopWindows(
      true, onScreenWindowsOnly: true)
    guard let display = content.displays.first(where: { $0.displayID == id }) else {
      throw HelperError(.failed, "This display is no longer available.")
    }
    let filter = SCContentFilter(display: display, excludingWindows: [])
    let config = SCStreamConfiguration()
    config.showsCursor = false
    config.width = Int(screen.frame.width * screen.backingScaleFactor)
    config.height = Int(screen.frame.height * screen.backingScaleFactor)
    try check()
    let frame = try await SCScreenshotManager.captureImage(
      contentFilter: filter, configuration: config)
    try check()
    let picker = PointPicker(frame: CGRect(origin: .zero, size: screen.frame.size))
    picker.origin = display.frame.origin
    picker.picture = NSImage(cgImage: frame, size: picker.bounds.size)
    // ScreenCaptureKit enumerates windows but does not promise a z-order.
    let byID = Dictionary(
      content.windows.map { ($0.windowID, $0) }, uniquingKeysWith: { a, _ in a })
    picker.windows = WindowSnapshot.onScreenStacking().compactMap { byID[$0] }
      .filter { $0.isOnScreen && $0.windowLayer >= 0 }
    let panel = PickPanel(
      contentRect: screen.frame, styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered, defer: false)
    panel.level = .screenSaver
    panel.collectionBehavior = [
      .moveToActiveSpace, .fullScreenAuxiliary, .stationary, .ignoresCycle,
    ]
    panel.acceptsMouseMovedEvents = true
    panel.isReleasedWhenClosed = false
    panel.hidesOnDeactivate = false
    panel.sharingType = .none
    panel.contentView = picker
    panel.makeKeyAndOrderFront(nil)
    panel.makeFirstResponder(picker)
    picker.aim(picker.convert(panel.mouseLocationOutsideOfEventStream, from: nil))
    defer {
      picker.lookup?.cancel()
      panel.orderOut(nil)
      panel.close()
    }
    let until = ContinuousClock.now + .seconds(60)
    guard panel.isKeyWindow else {
      throw HelperError(.failed, "The selection could not open on this display.")
    }
    while !picker.finished {
      try await Task.sleep(for: .milliseconds(50))
      try check()
      if !panel.isKeyWindow || !panel.isOnActiveSpace || ContinuousClock.now >= until
        || panel.screen != screen
        || panel.frame != screen.frame
      {
        return Result(crop: nil)
      }
    }
    panel.orderOut(nil)
    guard let box = picker.selection,
      let pixels = PointGeometry.pixels(
        box, in: picker.bounds,
        size: CGSize(width: frame.width, height: frame.height)),
      let image = frame.cropping(to: pixels)
    else { return Result(crop: nil) }
    let source = picker.source(for: box)
    let jpeg = try await Task.detached { try WindowCapture.boundedJPEG(image).base64 }.value
    try check()
    return Result(crop: Crop(jpeg: jpeg, label: source.name, bundleId: source.bundle))
  }

  private var picture: NSImage?
  private var origin = CGPoint.zero
  private var windows: [SCWindow] = []
  private var lookup: Task<Void, Never>?
  private var start: CGPoint?
  private var target: CGRect?
  private var selection: CGRect?
  private var finished = false
  private var drag = false
  private var secure = false
  private var pointer = CGPoint.zero
  private let accessibility = AXIsProcessTrusted()

  override var isFlipped: Bool { true }
  override var acceptsFirstResponder: Bool { true }
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
  override func resetCursorRects() { addCursorRect(bounds, cursor: .crosshair) }
  override func keyDown(with event: NSEvent) { if event.keyCode == 53 { finished = true } }
  override func rightMouseDown(with event: NSEvent) { finished = true }
  override func mouseMoved(with event: NSEvent) { aim(convert(event.locationInWindow, from: nil)) }
  override func mouseDown(with event: NSEvent) {
    lookup?.cancel()
    start = convert(event.locationInWindow, from: nil)
    if let start, target?.contains(start) != true { target = nil }
  }

  override func mouseDragged(with event: NSEvent) {
    guard let start else { return }
    pointer = convert(event.locationInWindow, from: nil)
    if drag || hypot(pointer.x - start.x, pointer.y - start.y) > 4 {
      drag = true
      secure = false
      target = PointGeometry.region(from: start, to: pointer, in: bounds)
      needsDisplay = true
    }
  }

  override func mouseUp(with event: NSEvent) {
    guard start != nil else { return }
    if let target, !secure {
      selection = target
      finished = true
    } else {
      start = nil
      drag = false
      aim(convert(event.locationInWindow, from: nil))
    }
  }

  private func source(for box: CGRect) -> (name: String, bundle: String?) {
    let global = box.offsetBy(dx: origin.x, dy: origin.y)
    guard let first = windows.first(where: { $0.frame.intersects(global) }),
      first.frame.contains(global), let owner = first.owningApplication,
      let state = KeyWindow.captureState(first.windowID, processIdentifier: owner.processID),
      state.isOnScreen, state.frame == first.frame
    else { return ("Screen", nil) }
    let name = owner.applicationName.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !name.isEmpty, name.utf16.count <= 160 else { return ("Screen", nil) }
    let bundle = owner.bundleIdentifier
    return (name, bundle.isEmpty || bundle.utf16.count > 255 ? nil : bundle)
  }

  private func aim(_ point: CGPoint) {
    lookup?.cancel()
    pointer = point
    target = nil
    secure = false
    needsDisplay = true
    let global = CGPoint(x: origin.x + point.x, y: origin.y + point.y)
    guard accessibility,
      let window = windows.first(where: { $0.frame.contains(global) }),
      let pid = window.owningApplication?.processID
    else { return }
    // Coalesce motion. An app which can't describe an item still supports dragging.
    lookup = Task { [weak self] in
      try? await Task.sleep(for: .milliseconds(40))
      guard !Task.isCancelled else { return }
      let hit = await Task.detached { Self.element(pid, at: global) }.value
      guard !Task.isCancelled, let self, self.start == nil else { return }
      self.secure = hit.secure
      if let frame = hit.frame, frame.contains(global), window.frame.contains(frame),
        frame.width >= 4, frame.height >= 4, frame != window.frame
      {
        self.target = frame.offsetBy(dx: -self.origin.x, dy: -self.origin.y).intersection(
          self.bounds)
      }
      self.needsDisplay = true
    }
  }

  // No titles, values or hidden text. Accessibility suggests a rectangle only.
  private nonisolated static func element(_ pid: pid_t, at point: CGPoint) -> (
    frame: CGRect?, secure: Bool
  ) {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.15)
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &hit) == .success,
      let hit
    else { return (nil, false) }
    AXUIElementSetMessagingTimeout(hit, 0.15)
    let role = AXValueReader.copyString(hit, kAXRoleAttribute)
    let subrole = AXValueReader.copyString(hit, kAXSubroleAttribute)
    if ActionReceipt.isSecure(role: role, subrole: subrole) { return (nil, role != nil) }
    return (AXValueReader.copyFrame(hit), false)
  }

  override func draw(_ dirtyRect: NSRect) {
    picture?.draw(
      in: bounds, from: .zero, operation: .copy, fraction: 1, respectFlipped: true, hints: nil)
    let shade = NSBezierPath(rect: bounds)
    if let target { shade.appendRect(target) }
    shade.windingRule = .evenOdd
    NSColor.black.withAlphaComponent(0.25).setFill()
    shade.fill()
    if let target {
      let border = NSBezierPath(roundedRect: target.insetBy(dx: -2, dy: -2), xRadius: 4, yRadius: 4)
      NSColor.controlAccentColor.setStroke()
      border.lineWidth = 3
      border.stroke()
    }
    let words =
      secure
      ? "Private field"
      : target != nil && !drag
        ? "Click to select  ·  Drag for an area" : "Drag to select an area"
    let text = NSAttributedString(
      string: words + "     Esc to cancel",
      attributes: [
        .font: NSFont.systemFont(ofSize: 13, weight: .medium), .foregroundColor: NSColor.white,
      ])
    let size = text.size()
    let pos = NSPoint(
      x: bounds.midX - size.width / 2, y: pointer.y > bounds.maxY - 90 ? 42 : bounds.maxY - 60)
    NSColor.black.withAlphaComponent(0.8).setFill()
    NSBezierPath(
      roundedRect: NSRect(origin: pos, size: size).insetBy(dx: -16, dy: -10),
      xRadius: 18, yRadius: 18
    ).fill()
    text.draw(at: pos)
  }
}
