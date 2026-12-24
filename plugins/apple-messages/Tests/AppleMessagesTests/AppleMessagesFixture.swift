import Foundation
import MacPluginKit
import OpensteerAppleData

@testable import AppleMessagesKit

/// Messages running, with one answer about Automation.
private struct AnsweredMessages: AutomationTarget {
  let answer: PermissionState
  func isRunning() -> Bool { true }
  func launch(activating: Bool) async {}
  func determine(ask: Bool) -> PermissionState { answer }
}

extension AppleMessages {
  /// The plugin with macOS and `osascript` faked, and its real rules.
  static func fixture(
    database: String = "/does/not/matter", automation: PermissionState = .granted,
    files: MessagesFiles? = nil, contacts: @escaping @Sendable () -> [ContactRecord] = { [] },
    sendRecords: URL = URL(fileURLWithPath: "/does/not/matter"),
    run: @escaping OsascriptRunner = { _ in OsascriptOutcome(exitCode: 0) }
  ) -> AppleMessages {
    let clock = DataClock(timeZone: TimeZone(identifier: "UTC")!)
    let outbox = MessagesOutbox(run: run)
    let nowhere = URL(fileURLWithPath: "/does/not/matter")
    return AppleMessages(
      query: MessagesQuery(path: database, clock: clock, contacts: { _ in contacts() }),
      files: files
        ?? MessagesFiles(
          databasePath: database, attachmentRoots: [], stagingRoot: nowhere, folder: nowhere),
      automation: MessagesAutomation(
        target: AnsweredMessages(answer: automation), allowed: nowhere, settleAttempts: 1,
        settleInterval: 0),
      outbox: outbox,
      channel: IMessageChannel(
        databasePath: database, clock: clock,
        account: { _ in IMessageAccount(handle: "bot@example.com", id: "A1") }, outbox: outbox,
        sendRecords: sendRecords))
  }
}
