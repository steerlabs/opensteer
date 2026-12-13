import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import IOKit.pwr_mgt
import LockedUseCore

/// Holds a macOS `PreventUserIdleDisplaySleep` power assertion for the duration
/// of a Locked Use authorization and active lease so the display does not sleep
/// mid-turn. Releasing is idempotent and guaranteed on deinit.
final class LockedUseDisplayAwakeAssertion: @unchecked Sendable {
  private let lock = NSLock()
  private var assertionID: IOPMAssertionID

  init?() {
    var id: IOPMAssertionID = 0
    let status = IOPMAssertionCreateWithName(
      kIOPMAssertionTypePreventUserIdleDisplaySleep as CFString,
      IOPMAssertionLevel(kIOPMAssertionLevelOn),
      "Opensteer Locked Use active session" as CFString,
      &id)
    guard status == kIOReturnSuccess else { return nil }
    assertionID = id
  }

  deinit { release() }

  func release() {
    lock.lock()
    let id = assertionID
    assertionID = 0
    lock.unlock()
    if id != 0 {
      _ = IOPMAssertionRelease(id)
    }
  }
}

protocol LockedUseUnlockTriggering: Sendable {
  func acquireDisplayAwakeAssertion() -> LockedUseDisplayAwakeAssertion?
  func preparePasswordField(
    expectedConsole: LockedUseConsoleSession,
    console: any LockedUseConsoleObserving,
    gate: LockedUsePreparationGate
  ) async throws -> Bool
  func submitReturn(
    expectedConsole: LockedUseConsoleSession,
    console: any LockedUseConsoleObserving,
    gate: LockedUsePreparationGate,
    armAuthorization: @escaping @Sendable () throws -> Void
  ) async throws -> Bool
}

/// Wakes the lock screen, locates `loginwindow`'s `UserPasswordTextField`
/// (revealing it via the `FocusedUser` prompt when macOS initially hides it for
/// Touch ID), clears any partial text, arms the single-use authorization
/// socket, and submits Return so macOS evaluates `system.login.screensaver`.
///
/// Every event uses `.privateState` on `.cgSessionEventTap` so `.hidSystemState`
/// hardware counters are untouched and `eventSourceUnixProcessID` identifies
/// this helper process to the guardian.
struct SystemLockedUseUnlockTrigger: LockedUseUnlockTriggering {
  private static let maxTreeDepth = 8
  private static let maxVisitedNodes = 500
  private static let fieldSearchTimeout: Duration = .milliseconds(2_500)
  private static let revealDelay: Duration = .milliseconds(300)
  private static let pollInterval: Duration = .milliseconds(100)
  private static let submitDelay: Duration = .milliseconds(150)

  func acquireDisplayAwakeAssertion() -> LockedUseDisplayAwakeAssertion? {
    LockedUseDisplayAwakeAssertion()
  }

  func preparePasswordField(
    expectedConsole: LockedUseConsoleSession,
    console: any LockedUseConsoleObserving,
    gate: LockedUsePreparationGate
  ) async throws -> Bool {
    guard AXIsProcessTrusted() else { return false }
    try verifyLocked(expectedConsole, console: console, gate: gate)

    var wakeAssertionID: IOPMAssertionID = 0
    _ = IOPMAssertionDeclareUserActivity(
      "Opensteer Locked Use unlock" as CFString,
      kIOPMUserActiveLocal,
      &wakeAssertionID)

    let started = ContinuousClock.now
    let deadline = started.advanced(by: Self.fieldSearchTimeout)
    var didClickReveal = false
    var passwordField: AXUIElement?

    while ContinuousClock.now < deadline {
      try verifyLocked(expectedConsole, console: console, gate: gate)
      if let loginWindow = Self.loginWindowApplication() {
        if let field = Self.findPasswordField(in: loginWindow) {
          passwordField = field
          break
        }
        if !didClickReveal, ContinuousClock.now >= started.advanced(by: Self.revealDelay),
          let revealPoint = Self.findRevealClickPoint(in: loginWindow)
        {
          try verifyLocked(expectedConsole, console: console, gate: gate)
          Self.postClick(at: revealPoint)
          didClickReveal = true
        }
      }
      try await Task.sleep(for: Self.pollInterval)
    }

    guard let passwordField else { return false }
    try verifyLocked(expectedConsole, console: console, gate: gate)
    _ = AXUIElementSetAttributeValue(passwordField, kAXValueAttribute as CFString, "" as CFString)
    try await Task.sleep(for: Self.submitDelay)
    try verifyLocked(expectedConsole, console: console, gate: gate)
    return true
  }

  func submitReturn(
    expectedConsole: LockedUseConsoleSession,
    console: any LockedUseConsoleObserving,
    gate: LockedUsePreparationGate,
    armAuthorization: @escaping @Sendable () throws -> Void
  ) async throws -> Bool {
    try verifyLocked(expectedConsole, console: console, gate: gate)
    try gate.performIfActive { try armAuthorization() }
    try verifyLocked(expectedConsole, console: console, gate: gate)
    return Self.postReturnKey()
  }

  private func verifyLocked(
    _ expected: LockedUseConsoleSession,
    console: any LockedUseConsoleObserving,
    gate: LockedUsePreparationGate
  ) throws {
    try Task.checkCancellation()
    try gate.check()
    switch console.snapshot() {
    case .locked(let observed) where observed == expected:
      return
    case .unlocked(let observed) where observed == expected:
      throw LockedUseRuntimeError.authorizationFailed
    default:
      throw LockedUseRuntimeError.consoleChanged
    }
  }

  private static func loginWindowApplication() -> AXUIElement? {
    let apps = NSRunningApplication.runningApplications(
      withBundleIdentifier: "com.apple.loginwindow")
    guard let pid = apps.first(where: { $0.processIdentifier > 0 })?.processIdentifier else {
      return nil
    }
    return AXUIElementCreateApplication(pid)
  }

  private static func findPasswordField(in app: AXUIElement) -> AXUIElement? {
    var focusedRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &focusedRef)
      == .success, let focused = focusedRef, CFGetTypeID(focused) == AXUIElementGetTypeID()
    {
      let element = focused as! AXUIElement
      if stringAttribute(element, kAXIdentifierAttribute) == "UserPasswordTextField" {
        return element
      }
    }
    var visited = 0
    return searchPasswordField(app, depth: 0, visited: &visited)
  }

  private static func searchPasswordField(
    _ element: AXUIElement, depth: Int, visited: inout Int
  ) -> AXUIElement? {
    guard depth <= maxTreeDepth, visited < maxVisitedNodes else { return nil }
    visited += 1
    if stringAttribute(element, kAXIdentifierAttribute) == "UserPasswordTextField" {
      return element
    }
    guard depth < maxTreeDepth else { return nil }
    for child in childElements(of: element) {
      if let found = searchPasswordField(child, depth: depth + 1, visited: &visited) {
        return found
      }
    }
    return nil
  }

  private static func findRevealClickPoint(in app: AXUIElement) -> CGPoint? {
    var visited = 0
    var focusedUserFrame: CGRect?
    var candidates: [LockedUseRevealCandidate] = []
    collectRevealElements(
      app, depth: 0, visited: &visited,
      focusedUserFrame: &focusedUserFrame, candidates: &candidates)
    guard let focusedUserFrame else { return nil }
    return LockedUseRevealCandidate.selectClickPoint(
      focusedUserFrame: focusedUserFrame, candidates: candidates)
  }

  private static func collectRevealElements(
    _ element: AXUIElement,
    depth: Int,
    visited: inout Int,
    focusedUserFrame: inout CGRect?,
    candidates: inout [LockedUseRevealCandidate]
  ) {
    guard depth <= maxTreeDepth, visited < maxVisitedNodes else { return }
    visited += 1
    let identifier = stringAttribute(element, kAXIdentifierAttribute)
    if identifier == "FocusedUser", let frame = frameAttribute(element) {
      focusedUserFrame = frame
    } else if stringAttribute(element, kAXRoleAttribute) == kAXStaticTextRole as String,
      let frame = frameAttribute(element)
    {
      let label =
        stringAttribute(element, kAXValueAttribute)
        ?? stringAttribute(element, kAXTitleAttribute)
        ?? ""
      candidates.append(
        LockedUseRevealCandidate(identifier: identifier, label: label, frame: frame))
    }
    guard depth < maxTreeDepth else { return }
    for child in childElements(of: element) {
      collectRevealElements(
        child, depth: depth + 1, visited: &visited,
        focusedUserFrame: &focusedUserFrame, candidates: &candidates)
    }
  }

  private static func childElements(of element: AXUIElement) -> [AXUIElement] {
    var ref: CFTypeRef?
    guard
      AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &ref)
        == .success, let children = ref as? [AXUIElement]
    else { return [] }
    return children
  }

  private static func stringAttribute(_ element: AXUIElement, _ attribute: String) -> String? {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, attribute as CFString, &ref) == .success else {
      return nil
    }
    return ref as? String
  }

  private static func frameAttribute(_ element: AXUIElement) -> CGRect? {
    var positionRef: CFTypeRef?
    var sizeRef: CFTypeRef?
    guard
      AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &positionRef)
        == .success,
      AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &sizeRef) == .success,
      let positionRef, CFGetTypeID(positionRef) == AXValueGetTypeID(),
      let sizeRef, CFGetTypeID(sizeRef) == AXValueGetTypeID()
    else { return nil }
    var origin = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(positionRef as! AXValue, .cgPoint, &origin),
      AXValueGetValue(sizeRef as! AXValue, .cgSize, &size)
    else { return nil }
    return CGRect(origin: origin, size: size)
  }

  private static func postClick(at point: CGPoint) {
    guard let source = CGEventSource(stateID: .privateState),
      let mouseDown = CGEvent(
        mouseEventSource: source, mouseType: .leftMouseDown,
        mouseCursorPosition: point, mouseButton: .left),
      let mouseUp = CGEvent(
        mouseEventSource: source, mouseType: .leftMouseUp,
        mouseCursorPosition: point, mouseButton: .left)
    else { return }
    let now = clock_gettime_nsec_np(CLOCK_UPTIME_RAW)
    mouseDown.timestamp = now
    mouseUp.timestamp = now + 20_000_000
    mouseDown.post(tap: .cgSessionEventTap)
    mouseUp.post(tap: .cgSessionEventTap)
  }

  private static func postReturnKey() -> Bool {
    guard let source = CGEventSource(stateID: .privateState),
      let keyDown = CGEvent(keyboardEventSource: source, virtualKey: 0x24, keyDown: true),
      let keyUp = CGEvent(keyboardEventSource: source, virtualKey: 0x24, keyDown: false)
    else { return false }
    let returnChar: [UniChar] = [0x000D]
    keyDown.flags = []
    keyUp.flags = []
    keyDown.keyboardSetUnicodeString(stringLength: returnChar.count, unicodeString: returnChar)
    keyUp.keyboardSetUnicodeString(stringLength: returnChar.count, unicodeString: returnChar)
    let now = clock_gettime_nsec_np(CLOCK_UPTIME_RAW)
    keyDown.timestamp = now
    keyUp.timestamp = now + 20_000_000
    keyDown.post(tap: .cgSessionEventTap)
    keyUp.post(tap: .cgSessionEventTap)
    return true
  }
}
