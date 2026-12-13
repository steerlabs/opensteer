import CoreGraphics
import Foundation
import XCTest

@testable import ComputerUseCore
@testable import LockedUseCore

final class LockedUseRevealCandidateTests: XCTestCase {
  func testSelectsClosestUnidentifiedStaticTextBelowFocusedUser() {
    let focusedUser = CGRect(x: 578, y: 670, width: 125, height: 21)
    let click = LockedUseRevealCandidate.selectClickPoint(
      focusedUserFrame: focusedUser,
      candidates: [
        LockedUseRevealCandidate(
          identifier: "LargeDate", label: "Sun Dec 13",
          frame: CGRect(x: 581, y: 71, width: 119, height: 29)),
        LockedUseRevealCandidate(
          identifier: nil, label: "Touch ID or Enter Password",
          frame: CGRect(x: 550, y: 710, width: 180, height: 20)),
        LockedUseRevealCandidate(
          identifier: "", label: "Cancel",
          frame: CGRect(x: 590, y: 760, width: 100, height: 20)),
      ])
    XCTAssertEqual(click, CGPoint(x: 640, y: 720))
  }

  func testIgnoresIdentifiedEmptyAndOutOfRangeCandidates() {
    let focusedUser = CGRect(x: 578, y: 670, width: 125, height: 21)
    let click = LockedUseRevealCandidate.selectClickPoint(
      focusedUserFrame: focusedUser,
      candidates: [
        LockedUseRevealCandidate(
          identifier: "SomeID", label: "Identified",
          frame: CGRect(x: 580, y: 700, width: 120, height: 20)),
        LockedUseRevealCandidate(
          identifier: nil, label: "   ",
          frame: CGRect(x: 580, y: 700, width: 120, height: 20)),
        LockedUseRevealCandidate(
          identifier: nil, label: "Above",
          frame: CGRect(x: 580, y: 620, width: 120, height: 20)),
        LockedUseRevealCandidate(
          identifier: nil, label: "Too Far Below",
          frame: CGRect(x: 580, y: 850, width: 120, height: 20)),
        LockedUseRevealCandidate(
          identifier: nil, label: "Too Far Sideways",
          frame: CGRect(x: 920, y: 700, width: 120, height: 20)),
      ])
    XCTAssertNil(click)
  }

  func testConsoleObserverTreatsAbsentScreenLockKeyAsUnlocked() {
    let base: [String: Any] = [
      kCGSessionUserIDKey as String: NSNumber(value: 501),
      kCGSessionOnConsoleKey as String: true,
      kCGSessionLoginDoneKey as String: true,
    ]
    let expected = LockedUseConsoleSession(userID: 501, loginID: 100_003)

    XCTAssertEqual(
      SystemLockedUseConsoleObserver.decode(values: base, expectedUserID: 501, loginID: 100_003),
      .unlocked(expected))

    var explicitlyUnlocked = base
    explicitlyUnlocked["CGSSessionScreenIsLocked"] = false
    XCTAssertEqual(
      SystemLockedUseConsoleObserver.decode(
        values: explicitlyUnlocked, expectedUserID: 501, loginID: 100_003),
      .unlocked(expected))

    var locked = base
    locked["CGSSessionScreenIsLocked"] = true
    XCTAssertEqual(
      SystemLockedUseConsoleObserver.decode(values: locked, expectedUserID: 501, loginID: 100_003),
      .locked(expected))

    var malformed = base
    malformed["CGSSessionScreenIsLocked"] = NSNumber(value: 1)
    XCTAssertEqual(
      SystemLockedUseConsoleObserver.decode(
        values: malformed, expectedUserID: 501, loginID: 100_003),
      .unavailable)
  }
}
