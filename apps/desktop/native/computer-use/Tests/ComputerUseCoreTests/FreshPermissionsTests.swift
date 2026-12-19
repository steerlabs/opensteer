import Foundation
import XCTest

@testable import ComputerUseCore

final class FreshPermissionsTests: XCTestCase {
  private let shell = URL(fileURLWithPath: "/bin/sh")

  func testAChildsAnswerIsReadBack() async {
    let state = await FreshPermissions.read(
      executable: shell,
      arguments: ["-c", #"printf '{"accessibility":"granted","screenRecording":"denied"}'"#])
    XCTAssertEqual(state, PermissionsState(accessibility: .granted, screenRecording: .denied))
  }

  func testAChildThatFailsSaysNothing() async {
    let failed = await FreshPermissions.read(
      executable: shell,
      arguments: ["-c", #"printf '{"accessibility":"granted","screenRecording":"granted"}'; exit 1"#]
    )
    XCTAssertNil(failed)
    let unreadable = await FreshPermissions.read(executable: shell, arguments: ["-c", "echo hello"])
    XCTAssertNil(unreadable)
    let missing = await FreshPermissions.read(
      executable: URL(fileURLWithPath: "/nonexistent/helper"), arguments: [])
    XCTAssertNil(missing)
  }

  func testAChildThatHangsIsEnded() async {
    let started = Date()
    let state = await FreshPermissions.read(
      executable: URL(fileURLWithPath: "/bin/sleep"), arguments: ["30"], timeout: 0.1)
    XCTAssertNil(state)
    XCTAssertLessThan(Date().timeIntervalSince(started), 10)
  }

  func testOnlyAGrantIsTakenFromAChild() {
    let own = PermissionsState(accessibility: .granted, screenRecording: .denied)
    let fresh = PermissionsState(accessibility: .denied, screenRecording: .granted)
    XCTAssertEqual(
      own.granting(fresh), PermissionsState(accessibility: .granted, screenRecording: .granted))
    XCTAssertEqual(own.granting(nil), own)
  }
}
