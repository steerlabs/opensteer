import MacPluginKit
import OpensteerAppleData
import XCTest

@testable import AppleMessagesKit

final class MessagesSenderLiveTests: XCTestCase {
  private func refusal(_ ending: OsascriptOutcome) -> HelperError? {
    do {
      try MessagesSender.check(ending)
      return nil
    } catch {
      return error as? HelperError
    }
  }

  // MARK: - The real osascript, which sends no Apple event here

  func testArgumentsFollowTheSeparatorSoABodyStartingWithADashIsNoOption() async {
    let ending = await MessagesSender.runOsascript(
      OsascriptRequest(
        script: ["on run argv", "if item 1 of argv is not \"-e\" then error number -1", "end run"],
        arguments: ["-e", "x"], timeout: 10))
    XCTAssertEqual(ending.exitCode, 0, ending.stderr)
    XCTAssertTrue(ending.started)
  }

  func testNothingThisAppWasStartedWithReachesTheScript() async {
    setenv("OPENSTEER_LIVE_TEST", "leaked", 1)
    defer { unsetenv("OPENSTEER_LIVE_TEST") }
    let ending = await MessagesSender.runOsascript(
      OsascriptRequest(
        script: ["on run argv", "return (system attribute \"OPENSTEER_LIVE_TEST\") & item 1 of argv", "end run"],
        arguments: ["Café ☕️ — 😀"], timeout: 10))
    XCTAssertEqual(ending.stdout, "Café ☕️ — 😀\n", ending.stderr)
  }

  func testAScriptThatOutlivesItsDeadlineIsKilledAndItsSendUnknown() async {
    let started = Date()
    let ending = await MessagesSender.runOsascript(
      OsascriptRequest(script: ["delay 20"], arguments: [], timeout: 0.3))
    XCTAssertLessThan(Date().timeIntervalSince(started), 5)
    XCTAssertTrue(ending.stopped)
    XCTAssertEqual(refusal(ending)?.code, .outcomeUnknown)
  }

  func testABinaryThatCannotRunNeverStarted() async {
    let ending = await MessagesSender.runOsascript(
      OsascriptRequest(script: [], arguments: [], timeout: 1),
      binary: "/nonexistent/osascript")
    XCTAssertFalse(ending.started)
    XCTAssertEqual(refusal(ending)?.code, .failed)
  }
}
