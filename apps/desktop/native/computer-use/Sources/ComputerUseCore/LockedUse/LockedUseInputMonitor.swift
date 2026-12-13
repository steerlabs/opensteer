import CoreGraphics

/// Compare with a fixed baseline so input between samples cannot be missed.
/// No event tap, event payload, key code or pointer position is needed.
public struct LockedUseInputMonitor: Sendable {
  public enum Decision: Equatable {
    case healthy, physicalInput, monitorUnavailable
  }

  private static let types: [CGEventType] = [
    .keyDown, .keyUp, .flagsChanged, .mouseMoved, .scrollWheel,
    .leftMouseDown, .leftMouseUp, .leftMouseDragged,
    .rightMouseDown, .rightMouseUp, .rightMouseDragged,
    .otherMouseDown, .otherMouseUp, .otherMouseDragged,
    .tabletPointer, .tabletProximity,
  ]
  private let initial: [UInt32]

  public init() { self.init(read: Self.hardwareCount) }

  init(read: (CGEventType) -> UInt32) {
    initial = Self.types.map(read)
  }

  public func sample() -> Decision { sample(read: Self.hardwareCount) }

  func sample(read: (CGEventType) -> UInt32) -> Decision {
    let current = Self.types.map(read)
    if current == initial { return .healthy }
    // A previously non-zero session collapsing to all zeros indicates a lost
    // event source rather than legitimate input; fail closed either way.
    if initial.contains(where: { $0 != 0 }), !current.contains(where: { $0 != 0 }) {
      return .monitorUnavailable
    }
    return .physicalInput
  }

  private static func hardwareCount(_ type: CGEventType) -> UInt32 {
    CGEventSource.counterForEventType(.hidSystemState, eventType: type)
  }
}
