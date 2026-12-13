import CoreGraphics
import XCTest

@testable import LockedUseCore

final class LockedUseInputMonitorTests: XCTestCase {
  func testUnchangedHardwareCountsRemainHealthy() {
    let monitor = LockedUseInputMonitor { _ in 1 }
    XCTAssertEqual(monitor.sample { _ in 1 }, .healthy)
  }

  func testFreshLoginZeroBaselineIsHealthyUntilInputArrives() {
    let monitor = LockedUseInputMonitor { _ in 0 }
    XCTAssertEqual(monitor.sample { _ in 0 }, .healthy)
    XCTAssertEqual(monitor.sample { $0 == .keyDown ? 1 : 0 }, .physicalInput)
  }

  func testEveryKeyboardAndPointerTransitionInterrupts() {
    let monitor = LockedUseInputMonitor { _ in 7 }
    let types: [CGEventType] = [
      .keyDown, .keyUp, .flagsChanged, .mouseMoved, .scrollWheel,
      .leftMouseDown, .leftMouseUp, .leftMouseDragged,
      .rightMouseDown, .rightMouseUp, .rightMouseDragged,
      .otherMouseDown, .otherMouseUp, .otherMouseDragged,
      .tabletPointer, .tabletProximity,
    ]
    for type in types {
      XCTAssertEqual(monitor.sample { $0 == type ? 8 : 7 }, .physicalInput)
    }
  }

  func testCounterWrapAndLostMonitorFailClosed() {
    let monitor = LockedUseInputMonitor { _ in .max }
    XCTAssertEqual(monitor.sample { $0 == .keyDown ? 0 : .max }, .physicalInput)
    XCTAssertEqual(monitor.sample { _ in 0 }, .monitorUnavailable)
  }
}
