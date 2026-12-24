import Contacts
import EventKit
import XCTest

@testable import MacPluginKit

/// Real Mac (the owner's trial guest): the person clicked Allow in macOS's Reminders question and
/// the row stayed "Setup unfinished" until the app was a new process, about an hour and a half
/// later: EventKit kept reporting this process the status it read before the answer.
final class PermissionTests: XCTestCase {
  /// EventKit's status for this process, read once and never refreshed.
  private func reminders(_ status: EKAuthorizationStatus, answer: Bool) -> EventKitPermission {
    EventKitPermission(
      name: "reminders", sentence: "Reminders needs it.", status: { status }, ask: { answer })
  }

  func testAPermissionThePersonAllowedIsReadyInTheSameProcess() async {
    let permission = reminders(.notDetermined, answer: true)
    let before = await permission.state()
    XCTAssertEqual(before, .requestable)
    await permission.request()
    let after = await permission.state()
    XCTAssertEqual(after, .granted)
  }

  func testAPermissionThePersonDidNotAllowStaysAsMacOSReportsIt() async {
    let declined = reminders(.notDetermined, answer: false)
    await declined.request()
    let state = await declined.state()
    XCTAssertEqual(state, .requestable)
    // What macOS reports as refused stays refused, whatever was answered before.
    let refused = reminders(.denied, answer: true)
    await refused.request()
    let still = await refused.state()
    XCTAssertEqual(still, .denied)
  }

  func testPartialAccessIsReadAsWhatThePluginCanUse() {
    XCTAssertEqual(EventKitPermission.state(.writeOnly), .requestable)
    XCTAssertEqual(EventKitPermission.state(.fullAccess), .granted)
    XCTAssertEqual(ContactsPermission.state(.authorized), .granted)
    XCTAssertEqual(ContactsPermission.state(.restricted), .denied)
  }
}
