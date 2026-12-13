import XCTest

@testable import ComputerUseCore
@testable import LockedUseCore

final class LockedUseRecoveryLockTests: XCTestCase {
  private let expected = LockedUseConsoleSession(userID: 501, loginID: 7)
  private let other = LockedUseConsoleSession(userID: 501, loginID: 8)

  func testAlreadyLockedRequiresTheExactOriginalConsole() async {
    let matching = RecoveryConsole([.locked(expected)])
    let mismatching = RecoveryConsole([.locked(other)])
    let requests = Locked(0)

    let matchingResult = await LockedUseRecoveryLock.secure(
      expectedConsole: expected, console: matching,
      requestLock: { requests.withLock { $0 += 1 } }, sleep: { _ in })
    let mismatchingResult = await LockedUseRecoveryLock.secure(
      expectedConsole: expected, console: mismatching,
      requestLock: { requests.withLock { $0 += 1 } }, sleep: { _ in })
    XCTAssertTrue(matchingResult)
    XCTAssertFalse(mismatchingResult)
    XCTAssertEqual(requests.current, 0)
  }

  func testRecoveryLocksAndConfirmsOnlyTheSameConsole() async {
    let matching = RecoveryConsole([.unlocked(expected), .locked(expected)])
    let changed = RecoveryConsole([.unlocked(expected), .locked(other)])
    let requests = Locked(0)

    let matchingResult = await LockedUseRecoveryLock.secure(
      expectedConsole: expected, console: matching,
      requestLock: { requests.withLock { $0 += 1 } }, sleep: { _ in })
    let changedResult = await LockedUseRecoveryLock.secure(
      expectedConsole: expected, console: changed,
      requestLock: { requests.withLock { $0 += 1 } }, sleep: { _ in })
    XCTAssertTrue(matchingResult)
    XCTAssertFalse(changedResult)
    XCTAssertEqual(requests.current, 2)
  }

  func testDifferentOrUnavailableUnlockedConsoleNeverRequestsALock() async {
    let different = RecoveryConsole([.unlocked(other)])
    let unavailable = RecoveryConsole([.unavailable])
    let requests = Locked(0)

    let differentResult = await LockedUseRecoveryLock.secure(
      expectedConsole: expected, console: different,
      requestLock: { requests.withLock { $0 += 1 } }, sleep: { _ in })
    let unavailableResult = await LockedUseRecoveryLock.secure(
      expectedConsole: expected, console: unavailable,
      requestLock: { requests.withLock { $0 += 1 } }, sleep: { _ in })
    XCTAssertFalse(differentResult)
    XCTAssertFalse(unavailableResult)
    XCTAssertEqual(requests.current, 0)
  }
}

private final class RecoveryConsole: LockedUseConsoleObserving, @unchecked Sendable {
  private let snapshots: Locked<(states: [LockedUseConsoleState], index: Int)>

  init(_ states: [LockedUseConsoleState]) {
    precondition(!states.isEmpty)
    snapshots = Locked((states, 0))
  }

  func snapshot() -> LockedUseConsoleState {
    snapshots.withLock { value in
      let state = value.states[min(value.index, value.states.count - 1)]
      value.index += 1
      return state
    }
  }
}
