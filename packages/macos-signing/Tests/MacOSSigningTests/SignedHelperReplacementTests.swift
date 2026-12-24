import Foundation
import XCTest

@testable import MacOSSigning

@MainActor
final class SignedHelperReplacementTests: XCTestCase {
  private final class Running: ReplacementRunningApplication {
    let bundleURL: URL? = nil
    let executableURL: URL? = nil
    let processIdentifier: pid_t
    let ours: Bool
    let busy: Bool
    var isTerminated = false
    private(set) var asked = 0

    init(_ processIdentifier: pid_t, ours: Bool = true, busy: Bool = false) {
      self.processIdentifier = processIdentifier
      self.ours = ours
      self.busy = busy
    }

    func terminate() -> Bool {
      asked += 1
      isTerminated = !busy
      return !busy
    }
  }

  private func quit(leavingNone: Bool, _ running: () -> [Running]) -> Bool {
    SignedHelperReplacement.quit(
      leavingNone: leavingNone, timeout: 1, running: { running() },
      validates: { ($0 as? Running)?.ours == true })
  }

  func testOneNobodyVouchesForIsPassedOver() {
    let stranger = Running(1, ours: false)
    let own = Running(2)
    XCTAssertTrue(quit(leavingNone: false) { [stranger, own] })
    XCTAssertEqual([stranger.asked, own.asked], [0, 1])
  }

  /// Its files were changed as it ran, so that macOS no longer vouches for it.
  func testNoneIsLeftOnlyOnceTheOneNobodyVouchesForHasGone() {
    let damaged = Running(1, ours: false)
    let own = Running(2)
    XCTAssertFalse(quit(leavingNone: true) { [damaged, own] })
    XCTAssertEqual([damaged.asked, own.asked], [0, 0], "nobody is stopped for nothing")
    damaged.isTerminated = true
    XCTAssertTrue(quit(leavingNone: true) { [damaged, own] })
    XCTAssertEqual([damaged.asked, own.asked], [0, 1])
    XCTAssertTrue(quit(leavingNone: true) { [] })
  }

  func testNoneIsLeftWhileOneIsBusyOrAnotherStarted() {
    XCTAssertFalse(quit(leavingNone: true) { [Running(1, busy: true)] })
    var looked = 0
    XCTAssertFalse(
      quit(leavingNone: true) {
        looked += 1
        return looked == 1 ? [] : [Running(2)]
      })
  }
}
