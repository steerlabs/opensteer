import XCTest

import OpensteerAppleData

@testable import AppleDataHelperKit

/// Every way one operation can be refused before or after it reaches an app:
/// the helper holds the grants, so it checks them on the call itself.
final class DataPlaneTests: XCTestCase {
  private func tool(_ name: String, readOnly: Bool) -> PluginTool {
    PluginTool(
      name: name, title: name, description: name,
      inputSchema: .object(["type": .string("object")]), readOnly: readOnly)
  }

  /// Reads need Full Disk Access and changes need Automation, as Messages'
  /// do, so each operation is held to its own grant.
  private func plane(
    grant: DataGrantState = .granted,
    reads: DataGrantState? = nil,
    writes: DataGrantState? = nil,
    restarting: Set<DataGrant> = [],
    reader: FakeGrants? = nil,
    provider: FakeDataProvider = FakeDataProvider()
  ) -> DataPlane {
    DataPlane(
      tools: ["fake-app": [tool("read_thing", readOnly: true), tool("write_thing", readOnly: false)]],
      grants: ["fake-app": DataAppGrants(read: [.fullDiskAccess], write: [.automation])],
      providers: ["fake-app": provider],
      grantReader: reader
        ?? FakeGrants(
          [
            .automation: writes ?? grant, .calendars: .denied, .contacts: .denied,
            .fullDiskAccess: reads ?? grant, .reminders: .denied,
          ],
          restarting: restarting)
    )
  }

  private func refusal(
    _ plane: DataPlane, _ operation: String = "read_thing", of app: String = "fake-app"
  ) async -> HelperError? {
    do {
      _ = try await plane.run(
        operation, of: app, arguments: [:], scratchDirectory: nil, budget: .unlimited)
      return nil
    } catch let error as HelperError {
      return error
    } catch {
      XCTFail("Only helper errors may leave the data plane, not \(error)")
      return nil
    }
  }

  func testMessagesReadsRequireContactsButWritesOnlyRequireAutomation() async {
    let provider = FakeDataProvider()
    func messages(_ contacts: DataGrantState) -> DataPlane {
      DataPlane(tools: BuiltinPlugins.standardTools, grants: DataPlane.standardGrants,
        providers: ["apple-messages": provider],
        grantReader: FakeGrants([.fullDiskAccess: .granted, .contacts: contacts, .automation: .granted]))
    }
    let denied = await refusal(messages(.requestable), "query_messages", of: "apple-messages")
    XCTAssertEqual(denied?.code, .permissionRequired)
    XCTAssertEqual(denied?.message, DataPlane.permissionSentence(.contacts))
    XCTAssertEqual(provider.calls, 0)
    let allowed = await refusal(messages(.granted), "query_messages", of: "apple-messages")
    XCTAssertNil(allowed)
    let written = await refusal(messages(.denied), "send_message", of: "apple-messages")
    XCTAssertNil(written)
    XCTAssertEqual(provider.calls, 2)
  }

  func testReadGrantOrderAndRestartTakePrecedence() async {
    let provider = FakeDataProvider()
    func subject(_ reader: FakeGrants) -> DataPlane {
      DataPlane(tools: ["fake-app": [tool("read_thing", readOnly: true)]],
        grants: ["fake-app": DataAppGrants(read: [.fullDiskAccess, .contacts], write: [.automation])],
        providers: ["fake-app": provider], grantReader: reader)
    }
    let reader = FakeGrants([.fullDiskAccess: .denied, .contacts: .requestable])
    let denied = await refusal(subject(reader))
    XCTAssertEqual(denied?.message, DataPlane.permissionSentence(.fullDiskAccess))
    XCTAssertEqual(reader.askedAbout, [.fullDiskAccess, .contacts])
    let restart = await refusal(subject(FakeGrants(
      [.fullDiskAccess: .denied, .contacts: .denied], restarting: [.contacts])))
    XCTAssertEqual(restart?.message, DataPlane.restartingSentence)
    XCTAssertEqual(provider.calls, 0)
  }

  func testAnAppThisHelperDoesNotServeIsUnsupported() async {
    let error = await refusal(plane(), of: "other-app")
    XCTAssertEqual(error?.code, .unsupported)
  }

  func testAnOperationTheAppDoesNotHaveIsUnsupported() async {
    let error = await refusal(plane(), "delete_everything")
    XCTAssertEqual(error?.code, .unsupported)
  }

  func testAMissingGrantIsPermissionRequiredAndNeverPrompts() async {
    for state in [DataGrantState.requestable, .denied] {
      let provider = FakeDataProvider()
      let error = await refusal(plane(grant: state, provider: provider))
      XCTAssertEqual(error?.code, .permissionRequired)
      XCTAssertEqual(provider.calls, 0)
    }
  }

  func testEachOperationIsHeldToTheGrantItsEffectNeeds() async {
    let readsOnly = plane(reads: .granted, writes: .requestable)
    let read = await refusal(readsOnly)
    XCTAssertNil(read)
    let refused = await refusal(readsOnly, "write_thing")
    XCTAssertEqual(refused?.code, .permissionRequired)
    XCTAssertEqual(
      refused?.message,
      "Sending in Messages needs macOS Automation permission for Opensteer Apple Data.")
    let writesOnly = plane(reads: .denied, writes: .granted)
    let written = await refusal(writesOnly, "write_thing")
    XCTAssertNil(written)
    let unread = await refusal(writesOnly)
    XCTAssertEqual(
      unread?.message, "Reading Messages needs macOS Full Disk Access for Opensteer Apple Data.")
  }

  /// A read asks macOS about its own grant and nothing else: every other grant
  /// is a question macOS may be holding for the person, and a read must not
  /// wait behind it.
  func testAReadAsksMacOSOnlyAboutItsOwnGrant() async {
    let reader = FakeGrants([.fullDiskAccess: .granted, .automation: .requestable])
    let read = await refusal(plane(reader: reader))
    XCTAssertNil(read)
    XCTAssertEqual(reader.askedAbout, [.fullDiskAccess])
  }

  /// The person switched the grant on after this helper started. macOS gives
  /// it to the next launch, which the helper is about to be, so a read now is
  /// one to retry in a moment rather than a grant to go and find.
  func testAGrantGivenAfterLaunchIsARetryNotAPermissionError() async {
    let provider = FakeDataProvider()
    let error = await refusal(
      plane(reads: .denied, restarting: [.fullDiskAccess], provider: provider))
    XCTAssertEqual(error?.code, .failed)
    XCTAssertEqual(
      error?.message, "Opensteer Apple Data is restarting to finish setup. Try again in a moment.")
    XCTAssertEqual(provider.calls, 0)
  }

  /// The read that finds the grant given after launch is what starts the
  /// restart, so it is a retry too, not a grant to go and find.
  func testTheReadThatFindsAGrantGivenAfterLaunchIsItselfARetry() async {
    let provider = FakeDataProvider()
    let reader = FakeGrants(
      [
        .automation: .granted, .calendars: .denied, .contacts: .denied,
        .fullDiskAccess: .denied, .reminders: .denied,
      ],
      discovering: [.fullDiskAccess])
    let error = await refusal(plane(reader: reader, provider: provider))
    XCTAssertEqual(error?.code, .failed)
    XCTAssertEqual(
      error?.message, "Opensteer Apple Data is restarting to finish setup. Try again in a moment.")
    XCTAssertEqual(provider.calls, 0)
  }

  /// A grant macOS will not report yet is the app's to settle before it acts.
  func testAGrantMacOSCannotReportYetReachesTheAppToSettle() async {
    let provider = FakeDataProvider()
    let refused = await refusal(plane(writes: .unknown, provider: provider), "write_thing")
    XCTAssertNil(refused)
    XCTAssertEqual(provider.calls, 1)
  }

  func testAnUnexpectedReadFailureIsAPlainFailure() async {
    let provider = FakeDataProvider(failure: FakeFailure())
    let error = await refusal(plane(provider: provider))
    XCTAssertEqual(error?.code, .failed)
  }

  func testAnUnexpectedWriteFailureMayHaveHappened() async {
    let provider = FakeDataProvider(failure: FakeFailure())
    let error = await refusal(plane(provider: provider), "write_thing")
    XCTAssertEqual(error?.code, .outcomeUnknown)
  }

  func testTheAppsOwnRefusalPassesThroughUnchanged() async {
    let said = HelperError(.failed, "No reminder list has that id.")
    let provider = FakeDataProvider(failure: said)
    let error = await refusal(plane(provider: provider))
    XCTAssertEqual(error, said)
  }

  func testAnAnswerComesBackAsTheAppWroteIt() async throws {
    let provider = FakeDataProvider(value: .object(["things": .array([.string("one")])]))
    let value = try await plane(provider: provider).run(
      "read_thing", of: "fake-app", arguments: [:], scratchDirectory: nil, budget: .unlimited)
    XCTAssertEqual(value, .object(["things": .array([.string("one")])]))
    XCTAssertEqual(provider.calls, 1)
    XCTAssertEqual(provider.lastOperation, "read_thing")
  }
}

private struct FakeFailure: Error {}

private final class FakeDataProvider: DataProvider, @unchecked Sendable {
  private let lock = NSLock()
  private let failure: (any Error)?
  private let value: JSONValue
  private var callCount = 0
  private var operation: String?

  init(failure: (any Error)? = nil, value: JSONValue = .object([:])) {
    self.failure = failure
    self.value = value
  }

  var calls: Int { lock.withLock { callCount } }
  var lastOperation: String? { lock.withLock { operation } }

  func invoke(
    operation: String, arguments: [String: JSONValue], budget: WorkBudget
  ) async throws -> JSONValue {
    lock.withLock {
      callCount += 1
      self.operation = operation
    }
    if let failure { throw failure }
    return value
  }
}
