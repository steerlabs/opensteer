import Foundation
import OpensteerAppleData
import XCTest

@testable import IphoneAppsCore

final class IphoneMcpSessionsTests: XCTestCase {
  private struct FakeError: Error {}

  private final class FakeClock: MonotonicClock, @unchecked Sendable {
    var tick: UInt64 = 0
    func now() -> UInt64 { tick }
  }

  private actor StubProvider: DataProvider {
    let handler: @Sendable (String, [String: JSONValue], WorkBudget) async throws -> JSONValue
    private(set) var calls: [(operation: String, arguments: [String: JSONValue])] = []

    init(
      handler: @escaping @Sendable (String, [String: JSONValue], WorkBudget) async throws -> JSONValue = {
        operation, arguments, _ in
        .object(["operation": .string(operation), "arguments": .object(arguments)])
      }
    ) {
      self.handler = handler
    }

    func invoke(
      operation: String,
      arguments: [String: JSONValue],
      budget: WorkBudget
    ) async throws -> JSONValue {
      calls.append((operation, arguments))
      return try await handler(operation, arguments, budget)
    }

    func callCount() -> Int { calls.count }
  }

  private final class BlockingProvider: DataProvider, @unchecked Sendable {
    private let lock = NSLock()
    private var continuations: [CheckedContinuation<JSONValue, Error>?] = []
    private var cancelCountValue = 0
    let started: XCTestExpectation
    let cancelled: XCTestExpectation?
    let write: Bool

    var cancelCount: Int {
      lock.lock(); defer { lock.unlock() }
      return cancelCountValue
    }

    init(started: XCTestExpectation, cancelled: XCTestExpectation? = nil, write: Bool = false) {
      self.started = started
      self.cancelled = cancelled
      self.write = write
    }

    func invoke(
      operation: String,
      arguments: [String: JSONValue],
      budget: WorkBudget
    ) async throws -> JSONValue {
      if write { try budget.startWrite() }
      return try await withTaskCancellationHandler {
        try await withCheckedThrowingContinuation { continuation in
          lock.lock()
          continuations.append(continuation)
          lock.unlock()
          started.fulfill()
        }
      } onCancel: {
        self.lock.lock()
        self.cancelCountValue += 1
        self.lock.unlock()
        self.cancelled?.fulfill()
      }
    }

    func finishAll(with value: JSONValue = .object(["ok": .bool(true)])) {
      lock.lock()
      let pending = continuations
      continuations.removeAll()
      lock.unlock()
      for continuation in pending {
        continuation?.resume(returning: value)
      }
    }
  }

  /// A fake write provider with explicit pause points before and after `budget.startWrite()`,
  /// so tests can deterministically trigger close, stream drop, or cancel in each window.
  private final class FencedWriteProvider: DataProvider, @unchecked Sendable {
    private let lock = NSLock()
    private var invokeCountValue = 0
    private var writeStartedCountValue = 0
    private var writeCompletedCountValue = 0
    private var writeStartErrorCountValue = 0
    private var cancelCountValue = 0
    private var beforeFenceGate: CheckedContinuation<Void, Never>?
    private var afterFenceGate: CheckedContinuation<Void, Never>?
    private var beforeFenceReleased = false
    private var afterFenceReleased = false

    let enteredProvider: XCTestExpectation?
    let writeFenceCrossed: XCTestExpectation?
    let cancelled: XCTestExpectation?
    let pauseBeforeFence: Bool
    let pauseAfterFence: Bool

    var invokeCount: Int { lock.lock(); defer { lock.unlock() }; return invokeCountValue }
    var writeStartedCount: Int { lock.lock(); defer { lock.unlock() }; return writeStartedCountValue }
    var writeCompletedCount: Int { lock.lock(); defer { lock.unlock() }; return writeCompletedCountValue }
    var writeStartErrorCount: Int { lock.lock(); defer { lock.unlock() }; return writeStartErrorCountValue }
    var cancelCount: Int { lock.lock(); defer { lock.unlock() }; return cancelCountValue }

    init(
      enteredProvider: XCTestExpectation? = nil,
      writeFenceCrossed: XCTestExpectation? = nil,
      cancelled: XCTestExpectation? = nil,
      pauseBeforeFence: Bool = false,
      pauseAfterFence: Bool = false
    ) {
      self.enteredProvider = enteredProvider
      self.writeFenceCrossed = writeFenceCrossed
      self.cancelled = cancelled
      self.pauseBeforeFence = pauseBeforeFence
      self.pauseAfterFence = pauseAfterFence
    }

    func releaseBeforeFence() {
      lock.lock()
      beforeFenceReleased = true
      let continuation = beforeFenceGate
      beforeFenceGate = nil
      lock.unlock()
      continuation?.resume()
    }

    func releaseAfterFence() {
      lock.lock()
      afterFenceReleased = true
      let continuation = afterFenceGate
      afterFenceGate = nil
      lock.unlock()
      continuation?.resume()
    }

    func invoke(
      operation: String,
      arguments: [String: JSONValue],
      budget: WorkBudget
    ) async throws -> JSONValue {
      lock.withLock { invokeCountValue += 1 }
      enteredProvider?.fulfill()

      return try await withTaskCancellationHandler {
        if pauseBeforeFence {
          await withCheckedContinuation { continuation in
            let resumeNow = lock.withLock { () -> Bool in
              if beforeFenceReleased { return true }
              beforeFenceGate = continuation
              return false
            }
            if resumeNow { continuation.resume() }
          }
        }
        do {
          try budget.startWrite()
        } catch {
          lock.withLock { writeStartErrorCountValue += 1 }
          throw error
        }
        lock.withLock { writeStartedCountValue += 1 }
        writeFenceCrossed?.fulfill()

        if pauseAfterFence {
          await withCheckedContinuation { continuation in
            let resumeNow = lock.withLock { () -> Bool in
              if afterFenceReleased { return true }
              afterFenceGate = continuation
              return false
            }
            if resumeNow { continuation.resume() }
          }
        }
        lock.withLock { writeCompletedCountValue += 1 }
        return .object(["saved": .bool(true), "operation": .string(operation)])
      } onCancel: {
        self.lock.withLock { self.cancelCountValue += 1 }
        self.cancelled?.fulfill()
      }
    }
  }

  private func makeFence(streamId: String = "rax_11111111-1111-4111-8111-111111111111") throws -> AuxiliaryFence {
    try AuxiliaryFence([
      "runnerId": "rnr_11111111-1111-4111-8111-111111111111",
      "bootId": "rbt_22222222-2222-4222-8222-222222222222",
      "connectionId": "rcn_33333333-3333-4333-8333-333333333333",
      "connectionLeaseId": "rls_44444444-4444-4444-8444-444444444444",
      "connectionGeneration": 1,
      "auxiliaryStreamId": streamId,
      "module": "integrations",
    ])
  }

  private func makeAllProviders(
    overrides: [String: any DataProvider] = [:]
  ) -> [String: any DataProvider] {
    var map: [String: any DataProvider] = Dictionary(
      uniqueKeysWithValues: InvokeRules.apps.map { ($0, StubProvider()) }
    )
    for (key, provider) in overrides {
      map[key] = provider
    }
    return map
  }

  private func makeHarness(
    providers: [String: any DataProvider]? = nil,
    serverVersion: String = "0.1.999"
  ) throws -> (sessions: IphoneMcpSessions, dispatch: IphoneDispatch, gate: AdmissionGate, fence: AuxiliaryFence, clock: FakeClock) {
    let clock = FakeClock()
    let fence = try makeFence()
    let gate = AdmissionGate(runnerId: fence.primary.runnerId, bootId: fence.primary.bootId, clock: clock)
    gate.activate()
    gate.attach(fence: fence.tag, leaseSeconds: 60)
    let dispatch = IphoneDispatch(
      gate: gate,
      clock: clock,
      providers: providers ?? makeAllProviders()
    )
    let sessions = IphoneMcpSessions(dispatch: dispatch, serverVersion: serverVersion)
    return (sessions, dispatch, gate, fence, clock)
  }

  private func openFrame(
    _ fence: AuxiliaryFence,
    sessionId: String = UUID().uuidString.lowercased(),
    launch: [String: Any],
    extra: [String: Any] = [:]
  ) -> [String: Any] {
    fence.fields.merging([
      "type": "host.integrations.mcp.open",
      "sessionId": sessionId,
      "serverId": "app_11111111-1111-4111-8111-111111111111",
      "launch": launch,
    ].merging(extra) { _, new in new }) { _, new in new }
  }

  private func messageFrame(
    _ fence: AuxiliaryFence,
    sessionId: String,
    message: Any
  ) -> [String: Any] {
    fence.fields.merging([
      "type": "host.integrations.mcp.message",
      "sessionId": sessionId,
      "message": message,
    ]) { _, new in new }
  }

  private func closeFrame(_ fence: AuxiliaryFence, sessionId: String) -> [String: Any] {
    fence.fields.merging([
      "type": "host.integrations.mcp.close",
      "sessionId": sessionId,
    ]) { _, new in new }
  }

  func testDescriptorAdvertisesBuiltinPluginsCapabilityAndPreservesProtocolVersion() throws {
    let descriptor = IphoneProofs.descriptor(
      bootId: "rbt_11111111-1111-4111-8111-111111111111",
      runnerId: "rnr_22222222-2222-4222-8222-222222222222",
      name: "Test iPhone",
      runtimeVersion: "0.2.0"
    )
    XCTAssertEqual(descriptor["capabilities"] as? [String], ["builtin-plugins-v1"])
    let modules = try XCTUnwrap(descriptor["modules"] as? [String: Any])
    let integrations = try XCTUnwrap(modules["integrations"] as? [String: Any])
    XCTAssertEqual(integrations["platform"] as? String, "ios")
    XCTAssertEqual(integrations["protocolVersion"] as? Int, 2)
  }

  func testBuiltinToolTablesAlignWithInvokeRulesForAllFiveKeys() throws {
    XCTAssertEqual(
      InvokeRules.apps,
      ["apple-calendar", "apple-contacts", "apple-reminders", "iphone-location", "iphone-photos"]
    )
    for app in InvokeRules.apps {
      let tools = try XCTUnwrap(InvokeRules.tools(for: app), "Missing tools for \(app)")
      let operations = InvokeRules.operations(app)
      XCTAssertEqual(Set(tools.map(\.name)), Set(operations.keys), app)
      for tool in tools {
        let effect = try XCTUnwrap(InvokeRules.effect(app, tool.name), "\(app).\(tool.name)")
        XCTAssertEqual(tool.readOnly, effect == .read, "\(app).\(tool.name)")
      }
    }
    XCTAssertNil(InvokeRules.tools(for: "apple-messages"))
    XCTAssertNil(InvokeRules.tools(for: "unknown-plugin"))
  }

  func testOpenAcceptedForAllFiveBuiltinKeysAndRefusedForNonBuiltinOrUnknown() throws {
    let harness = try makeHarness()

    // Every one of the five built-in keys opens cleanly.
    for key in InvokeRules.apps {
      let sessionId = UUID().uuidString.lowercased()
      let reply = try harness.sessions.open(
        openFrame(harness.fence, sessionId: sessionId, launch: ["type": "builtin", "pluginId": key]),
        fence: harness.fence,
        gateGeneration: harness.gate.generation
      )
      let opened = try XCTUnwrap(reply, "Expected opened for \(key)")
      XCTAssertEqual(opened["type"] as? String, "runner.integrations.mcp.opened")
      XCTAssertEqual(opened["sessionId"] as? String, sessionId)
      XCTAssertEqual(try AuxiliaryFence(opened), harness.fence)
    }
    XCTAssertEqual(harness.sessions.activeSessionCount, 5)

    // Non-builtin launches, unknown keys, extra fields, and packageSource all close as unapproved.
    let refusedCases: [(launch: [String: Any], extra: [String: Any])] = [
      (["type": "stdio", "command": "node", "args": [], "cwd": "/tmp", "env": [:]], [:]),
      (["type": "streamable-http", "url": "http://127.0.0.1:8080/mcp", "headers": [:]], [:]),
      (["type": "builtin", "pluginId": "apple-messages"], [:]),
      (["type": "builtin", "pluginId": "unknown-plugin"], [:]),
      (["type": "builtin", "pluginId": "apple-calendar", "extra": true], [:]),
      (["type": "builtin", "pluginId": "apple-calendar"], ["packageSource": ["token": "abc"]]),
    ]
    for (launch, extra) in refusedCases {
      let sessionId = UUID().uuidString.lowercased()
      let reply = try XCTUnwrap(
        harness.sessions.open(
          openFrame(harness.fence, sessionId: sessionId, launch: launch, extra: extra),
          fence: harness.fence,
          gateGeneration: harness.gate.generation
        )
      )
      XCTAssertEqual(reply["type"] as? String, "runner.integrations.mcp.closed")
      XCTAssertEqual(reply["sessionId"] as? String, sessionId)
      XCTAssertEqual(reply["confirmed"] as? Bool, true)
      let error = try XCTUnwrap(reply["error"] as? [String: Any])
      XCTAssertEqual(error["code"] as? String, "unapproved")
      XCTAssertFalse((error["message"] as? String ?? "").isEmpty)
    }
    XCTAssertEqual(harness.sessions.activeSessionCount, 5)
  }

  func testInitializeToolsListAndToolsCallRoundTripThroughFrames() async throws {
    let calendarProvider = StubProvider { operation, arguments, budget in
      if operation == "create_event" {
        try budget.startWrite()
      }
      return .object([
        "handled": .string(operation),
        "title": arguments["title"] ?? .null,
      ])
    }
    let locationProvider = StubProvider { operation, _, _ in
      .object([
        "operation": .string(operation),
        "latitude": .number(37.7749),
        "longitude": .number(-122.4194),
        "accuracy": .string("precise"),
      ])
    }
    let harness = try makeHarness(
      providers: makeAllProviders(overrides: [
        "apple-calendar": calendarProvider,
        "iphone-location": locationProvider,
      ]),
      serverVersion: "0.2.5"
    )

    let calendarSession = UUID().uuidString.lowercased()
    let opened = try XCTUnwrap(
      harness.sessions.open(
        openFrame(harness.fence, sessionId: calendarSession, launch: ["type": "builtin", "pluginId": "apple-calendar"]),
        fence: harness.fence,
        gateGeneration: harness.gate.generation
      )
    )
    XCTAssertEqual(opened["type"] as? String, "runner.integrations.mcp.opened")

    // initialize
    let initRaw = try await harness.sessions.message(
      messageFrame(harness.fence, sessionId: calendarSession, message: [
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": ["protocolVersion": "2025-06-18"],
      ]),
      fence: harness.fence,
      receivedAt: harness.clock.now(),
      permission: { _ in .granted },
      deviceName: "Test iPhone"
    )
    let initReply = try XCTUnwrap(initRaw)
    XCTAssertEqual(initReply["type"] as? String, "runner.integrations.mcp.message")
    XCTAssertEqual(initReply["sessionId"] as? String, calendarSession)
    let initPayload = try XCTUnwrap(initReply["message"] as? [String: Any])
    let initResult = try XCTUnwrap(initPayload["result"] as? [String: Any])
    XCTAssertEqual(initResult["protocolVersion"] as? String, "2025-06-18")
    let serverInfo = try XCTUnwrap(initResult["serverInfo"] as? [String: Any])
    XCTAssertEqual(serverInfo["name"] as? String, "apple-calendar")
    XCTAssertEqual(serverInfo["version"] as? String, "0.2.5")

    // notifications/initialized produces no reply
    let notifReply = try await harness.sessions.message(
      messageFrame(harness.fence, sessionId: calendarSession, message: [
        "jsonrpc": "2.0",
        "method": "notifications/initialized",
      ]),
      fence: harness.fence,
      receivedAt: harness.clock.now(),
      permission: { _ in .granted },
      deviceName: "Test iPhone"
    )
    XCTAssertNil(notifReply)

    // tools/list
    let listRaw = try await harness.sessions.message(
      messageFrame(harness.fence, sessionId: calendarSession, message: [
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/list",
      ]),
      fence: harness.fence,
      receivedAt: harness.clock.now(),
      permission: { _ in .granted },
      deviceName: "Test iPhone"
    )
    let listReply = try XCTUnwrap(listRaw)
    let listPayload = try XCTUnwrap(listReply["message"] as? [String: Any])
    let listResult = try XCTUnwrap(listPayload["result"] as? [String: Any])
    let tools = try XCTUnwrap(listResult["tools"] as? [[String: Any]])
    XCTAssertEqual(
      tools.compactMap { $0["name"] as? String },
      ["list_calendars", "list_events", "create_event", "update_event", "delete_event"]
    )

    // tools/call for a write operation succeeds without needing Home's access level on the wire
    let callRaw = try await harness.sessions.message(
      messageFrame(harness.fence, sessionId: calendarSession, message: [
        "jsonrpc": "2.0",
        "id": "call-write",
        "method": "tools/call",
        "params": [
          "name": "create_event",
          "arguments": ["title": "Team Sync"],
        ],
      ]),
      fence: harness.fence,
      receivedAt: harness.clock.now(),
      permission: { _ in .granted },
      deviceName: "Test iPhone"
    )
    let callReply = try XCTUnwrap(callRaw)
    let callPayload = try XCTUnwrap(callReply["message"] as? [String: Any])
    XCTAssertEqual(callPayload["id"] as? String, "call-write")
    let callResult = try XCTUnwrap(callPayload["result"] as? [String: Any])
    XCTAssertNil(callResult["isError"])
    let structured = try XCTUnwrap(callResult["structuredContent"] as? [String: Any])
    XCTAssertEqual(structured["handled"] as? String, "create_event")
    XCTAssertEqual(structured["title"] as? String, "Team Sync")

    // iPhone-only plugin round trip (iphone-location)
    let locationSession = UUID().uuidString.lowercased()
    _ = try harness.sessions.open(
      openFrame(harness.fence, sessionId: locationSession, launch: ["type": "builtin", "pluginId": "iphone-location"]),
      fence: harness.fence,
      gateGeneration: harness.gate.generation
    )
    let locRaw = try await harness.sessions.message(
      messageFrame(harness.fence, sessionId: locationSession, message: [
        "jsonrpc": "2.0",
        "id": 3,
        "method": "tools/call",
        "params": ["name": "current_location", "arguments": [:]],
      ]),
      fence: harness.fence,
      receivedAt: harness.clock.now(),
      permission: { _ in .granted },
      deviceName: "Test iPhone"
    )
    let locReply = try XCTUnwrap(locRaw)
    let locStructured = try XCTUnwrap(
      ((locReply["message"] as? [String: Any])?["result"] as? [String: Any])?["structuredContent"] as? [String: Any]
    )
    XCTAssertEqual(locStructured["operation"] as? String, "current_location")
    XCTAssertEqual(harness.gate.inFlight, 0)
  }

  func testPermissionMissingReturnsToolErrorMatchingInvokeWordingAndRemedy() async throws {
    let calendarProvider = StubProvider()
    let locationProvider = StubProvider()
    let harness = try makeHarness(
      providers: makeAllProviders(overrides: [
        "apple-calendar": calendarProvider,
        "iphone-location": locationProvider,
      ])
    )

    // Calendar denied -> permission-required with remedy "calendars"
    let calendarSession = UUID().uuidString.lowercased()
    _ = try harness.sessions.open(
      openFrame(harness.fence, sessionId: calendarSession, launch: ["type": "builtin", "pluginId": "apple-calendar"]),
      fence: harness.fence,
      gateGeneration: harness.gate.generation
    )
    let calendarRaw = try await harness.sessions.message(
      messageFrame(harness.fence, sessionId: calendarSession, message: [
        "jsonrpc": "2.0",
        "id": 10,
        "method": "tools/call",
        "params": ["name": "list_calendars"],
      ]),
      fence: harness.fence,
      receivedAt: harness.clock.now(),
      permission: { _ in .writeOnly },
      deviceName: "Test iPhone"
    )
    let calendarReply = try XCTUnwrap(calendarRaw)
    let calendarPayload = try XCTUnwrap(calendarReply["message"] as? [String: Any])
    XCTAssertNil(calendarPayload["error"])
    let calendarResult = try XCTUnwrap(calendarPayload["result"] as? [String: Any])
    XCTAssertEqual(calendarResult["isError"] as? Bool, true)
    let calendarError = try XCTUnwrap(
      (calendarResult["structuredContent"] as? [String: Any])?["error"] as? [String: Any]
    )
    let expectedCalendarStatus = InvokeRules.permissionStatus(.writeOnly, app: "apple-calendar")
    XCTAssertEqual(calendarError["code"] as? String, "permission-required")
    XCTAssertEqual(calendarError["message"] as? String, expectedCalendarStatus.detail)
    XCTAssertEqual(calendarError["remedy"] as? String, expectedCalendarStatus.remedy)
    let calendarCalls = await calendarProvider.callCount()
    XCTAssertEqual(calendarCalls, 0, "Provider must not be invoked when permission is missing")

    // Location not-determined -> permission-required without remedy key
    let locationSession = UUID().uuidString.lowercased()
    _ = try harness.sessions.open(
      openFrame(harness.fence, sessionId: locationSession, launch: ["type": "builtin", "pluginId": "iphone-location"]),
      fence: harness.fence,
      gateGeneration: harness.gate.generation
    )
    let locationRaw = try await harness.sessions.message(
      messageFrame(harness.fence, sessionId: locationSession, message: [
        "jsonrpc": "2.0",
        "id": 11,
        "method": "tools/call",
        "params": ["name": "current_location"],
      ]),
      fence: harness.fence,
      receivedAt: harness.clock.now(),
      permission: { _ in .notDetermined },
      deviceName: "Test iPhone"
    )
    let locationReply = try XCTUnwrap(locationRaw)
    let locationError = try XCTUnwrap(
      (((locationReply["message"] as? [String: Any])?["result"] as? [String: Any])?["structuredContent"] as? [String: Any])?["error"] as? [String: Any]
    )
    let expectedLocationStatus = InvokeRules.permissionStatus(.notDetermined, app: "iphone-location")
    XCTAssertEqual(locationError["code"] as? String, "permission-required")
    XCTAssertEqual(locationError["message"] as? String, expectedLocationStatus.detail)
    XCTAssertNil(locationError["remedy"])
    let locationCalls = await locationProvider.callCount()
    XCTAssertEqual(locationCalls, 0)
  }

  func testMcpSharesAdmissionBackgroundConcurrencyAndEffectErrorRules() async throws {
    // Background refusal matches AdmissionGate wording
    let backgroundHarness = try makeHarness()
    let bgSession = UUID().uuidString.lowercased()
    _ = try backgroundHarness.sessions.open(
      openFrame(backgroundHarness.fence, sessionId: bgSession, launch: ["type": "builtin", "pluginId": "apple-calendar"]),
      fence: backgroundHarness.fence,
      gateGeneration: backgroundHarness.gate.generation
    )
    backgroundHarness.gate.background()
    let bgRaw = try await backgroundHarness.sessions.message(
      messageFrame(backgroundHarness.fence, sessionId: bgSession, message: [
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": ["name": "list_calendars"],
      ]),
      fence: backgroundHarness.fence,
      receivedAt: backgroundHarness.clock.now(),
      permission: { _ in .granted },
      deviceName: "Tim's iPhone"
    )
    let bgReply = try XCTUnwrap(bgRaw)
    let bgError = try XCTUnwrap(
      (((bgReply["message"] as? [String: Any])?["result"] as? [String: Any])?["structuredContent"] as? [String: Any])?["error"] as? [String: Any]
    )
    XCTAssertEqual(bgError["code"] as? String, "failed")
    XCTAssertEqual(bgError["message"] as? String, AdmissionGate.backgroundSentence(name: "Tim's iPhone"))

    // Unexpected provider error maps read -> failed and write -> outcome-unknown
    let failingProvider = StubProvider { _, _, _ in throw FakeError() }
    let errorHarness = try makeHarness(providers: makeAllProviders(overrides: ["apple-calendar": failingProvider]))
    let errSession = UUID().uuidString.lowercased()
    _ = try errorHarness.sessions.open(
      openFrame(errorHarness.fence, sessionId: errSession, launch: ["type": "builtin", "pluginId": "apple-calendar"]),
      fence: errorHarness.fence,
      gateGeneration: errorHarness.gate.generation
    )
    let readErrRaw = try await errorHarness.sessions.message(
      messageFrame(errorHarness.fence, sessionId: errSession, message: [
        "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": ["name": "list_calendars"],
      ]),
      fence: errorHarness.fence,
      receivedAt: errorHarness.clock.now(),
      permission: { _ in .granted },
      deviceName: "Test iPhone"
    )
    let readErrReply = try XCTUnwrap(readErrRaw)
    let readErr = try XCTUnwrap(
      (((readErrReply["message"] as? [String: Any])?["result"] as? [String: Any])?["structuredContent"] as? [String: Any])?["error"] as? [String: Any]
    )
    XCTAssertEqual(readErr["code"] as? String, "failed")

    let writeErrRaw = try await errorHarness.sessions.message(
      messageFrame(errorHarness.fence, sessionId: errSession, message: [
        "jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": ["name": "delete_event"],
      ]),
      fence: errorHarness.fence,
      receivedAt: errorHarness.clock.now(),
      permission: { _ in .granted },
      deviceName: "Test iPhone"
    )
    let writeErrReply = try XCTUnwrap(writeErrRaw)
    let writeErr = try XCTUnwrap(
      (((writeErrReply["message"] as? [String: Any])?["result"] as? [String: Any])?["structuredContent"] as? [String: Any])?["error"] as? [String: Any]
    )
    XCTAssertEqual(writeErr["code"] as? String, "outcome-unknown")

    // Concurrency cap of 4 is shared between invoke and MCP
    let started = expectation(description: "4 calls admitted")
    started.expectedFulfillmentCount = 4
    let blocker = BlockingProvider(started: started)
    let capHarness = try makeHarness(providers: makeAllProviders(overrides: ["apple-calendar": blocker]))
    let capSession = UUID().uuidString.lowercased()
    _ = try capHarness.sessions.open(
      openFrame(capHarness.fence, sessionId: capSession, launch: ["type": "builtin", "pluginId": "apple-calendar"]),
      fence: capHarness.fence,
      gateGeneration: capHarness.gate.generation
    )
    var tasks: [Task<[String: Any]?, Never>] = []
    // 2 via legacy invoke + 2 via MCP = 4 in flight
    for i in 0..<2 {
      let invokeFrame = capHarness.fence.fields.merging([
        "type": "host.integrations.invoke",
        "requestId": "req-\(i)",
        "definitionId": "apple-calendar",
        "operation": "list_calendars",
        "contract": InvokeRules.contract("apple-calendar", "list_calendars")!,
        "access": "read",
        "arguments": [String: Any](),
        "timeoutMs": 30_000,
      ]) { _, new in new }
      tasks.append(Task {
        await capHarness.dispatch.run(invokeFrame, fence: capHarness.fence, receivedAt: 0, permission: .granted, deviceName: "Test iPhone")
      })
    }
    for i in 0..<2 {
      let msg = messageFrame(capHarness.fence, sessionId: capSession, message: [
        "jsonrpc": "2.0", "id": i, "method": "tools/call", "params": ["name": "list_calendars"],
      ])
      tasks.append(Task {
        try? await capHarness.sessions.message(msg, fence: capHarness.fence, receivedAt: 0, permission: { _ in .granted }, deviceName: "Test iPhone")
      })
    }
    await fulfillment(of: [started], timeout: 2)
    XCTAssertEqual(capHarness.gate.inFlight, 4)

    // 5th call via MCP is refused immediately
    let fifthRaw = try await capHarness.sessions.message(
      messageFrame(capHarness.fence, sessionId: capSession, message: [
        "jsonrpc": "2.0", "id": 99, "method": "tools/call", "params": ["name": "list_calendars"],
      ]),
      fence: capHarness.fence,
      receivedAt: 0,
      permission: { _ in .granted },
      deviceName: "Test iPhone"
    )
    let fifthReply = try XCTUnwrap(fifthRaw)
    let fifthError = try XCTUnwrap(
      (((fifthReply["message"] as? [String: Any])?["result"] as? [String: Any])?["structuredContent"] as? [String: Any])?["error"] as? [String: Any]
    )
    XCTAssertEqual(fifthError["code"] as? String, "failed")

    blocker.finishAll()
    for task in tasks { _ = await task.value }
    XCTAssertEqual(capHarness.gate.inFlight, 0)
  }

  func testCloseAlwaysConfirmsAndUnknownSessionMessagesAreIgnored() async throws {
    let harness = try makeHarness()
    let unknownSession = UUID().uuidString.lowercased()

    // Message for unknown session is ignored
    let ignored = try await harness.sessions.message(
      messageFrame(harness.fence, sessionId: unknownSession, message: [
        "jsonrpc": "2.0", "id": 1, "method": "ping",
      ]),
      fence: harness.fence,
      receivedAt: harness.clock.now(),
      permission: { _ in .granted },
      deviceName: "Test iPhone"
    )
    XCTAssertNil(ignored)

    // Close for unknown session still answers confirmed: true, error: null
    let unknownClosed = try harness.sessions.close(closeFrame(harness.fence, sessionId: unknownSession), fence: harness.fence)
    XCTAssertEqual(unknownClosed["type"] as? String, "runner.integrations.mcp.closed")
    XCTAssertEqual(unknownClosed["sessionId"] as? String, unknownSession)
    XCTAssertEqual(unknownClosed["confirmed"] as? Bool, true)
    XCTAssertTrue(unknownClosed["error"] is NSNull)

    // Open then close an active session
    let sessionId = UUID().uuidString.lowercased()
    _ = try harness.sessions.open(
      openFrame(harness.fence, sessionId: sessionId, launch: ["type": "builtin", "pluginId": "apple-reminders"]),
      fence: harness.fence,
      gateGeneration: harness.gate.generation
    )
    XCTAssertEqual(harness.sessions.activeSessionCount, 1)

    let closed = try harness.sessions.close(closeFrame(harness.fence, sessionId: sessionId), fence: harness.fence)
    XCTAssertEqual(closed["type"] as? String, "runner.integrations.mcp.closed")
    XCTAssertEqual(closed["sessionId"] as? String, sessionId)
    XCTAssertEqual(closed["confirmed"] as? Bool, true)
    XCTAssertTrue(closed["error"] is NSNull)
    XCTAssertEqual(harness.sessions.activeSessionCount, 0)

    // Message after close is ignored
    let afterClose = try await harness.sessions.message(
      messageFrame(harness.fence, sessionId: sessionId, message: [
        "jsonrpc": "2.0", "id": 2, "method": "ping",
      ]),
      fence: harness.fence,
      receivedAt: harness.clock.now(),
      permission: { _ in .granted },
      deviceName: "Test iPhone"
    )
    XCTAssertNil(afterClose)
  }

  func testCloseCancelsInFlightReadAndSuppressesReply() async throws {
    let started = expectation(description: "read started")
    let cancelled = expectation(description: "read cancelled")
    let blocker = BlockingProvider(started: started, cancelled: cancelled)
    let harness = try makeHarness(providers: makeAllProviders(overrides: ["apple-calendar": blocker]))
    let sessionId = UUID().uuidString.lowercased()
    _ = try harness.sessions.open(
      openFrame(harness.fence, sessionId: sessionId, launch: ["type": "builtin", "pluginId": "apple-calendar"]),
      fence: harness.fence,
      gateGeneration: harness.gate.generation
    )
    let inFlight = Task {
      try? await harness.sessions.message(
        messageFrame(harness.fence, sessionId: sessionId, message: [
          "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": ["name": "list_calendars"],
        ]),
        fence: harness.fence,
        receivedAt: harness.clock.now(),
        permission: { _ in .granted },
        deviceName: "Test iPhone"
      )
    }
    await fulfillment(of: [started], timeout: 2)
    let closed = try harness.sessions.close(closeFrame(harness.fence, sessionId: sessionId), fence: harness.fence)
    XCTAssertEqual(closed["confirmed"] as? Bool, true)
    XCTAssertTrue(closed["error"] is NSNull)
    await fulfillment(of: [cancelled], timeout: 2)
    blocker.finishAll()
    let reply = await inFlight.value
    XCTAssertNil(reply)
    XCTAssertEqual(harness.gate.inFlight, 0)
  }

  func testSessionCapEnforcesMaxSessionsAndFreesSlotOnClose() throws {
    let harness = try makeHarness()
    var sessionIds: [String] = []
    for _ in 0..<IphoneMcpSessions.maxSessions {
      let id = UUID().uuidString.lowercased()
      sessionIds.append(id)
      let reply = try XCTUnwrap(
        harness.sessions.open(
          openFrame(harness.fence, sessionId: id, launch: ["type": "builtin", "pluginId": "apple-contacts"]),
          fence: harness.fence,
          gateGeneration: harness.gate.generation
        )
      )
      XCTAssertEqual(reply["type"] as? String, "runner.integrations.mcp.opened")
    }
    XCTAssertEqual(harness.sessions.activeSessionCount, IphoneMcpSessions.maxSessions)

    // Duplicate open for an already-open sessionId is ignored
    let duplicate = try harness.sessions.open(
      openFrame(harness.fence, sessionId: sessionIds[0], launch: ["type": "builtin", "pluginId": "apple-contacts"]),
      fence: harness.fence,
      gateGeneration: harness.gate.generation
    )
    XCTAssertNil(duplicate)

    // 17th session is closed as failed
    let extraId = UUID().uuidString.lowercased()
    let refused = try XCTUnwrap(
      harness.sessions.open(
        openFrame(harness.fence, sessionId: extraId, launch: ["type": "builtin", "pluginId": "apple-contacts"]),
        fence: harness.fence,
        gateGeneration: harness.gate.generation
      )
    )
    XCTAssertEqual(refused["type"] as? String, "runner.integrations.mcp.closed")
    XCTAssertEqual(refused["sessionId"] as? String, extraId)
    XCTAssertEqual(refused["confirmed"] as? Bool, true)
    let error = try XCTUnwrap(refused["error"] as? [String: Any])
    XCTAssertEqual(error["code"] as? String, "failed")

    // Closing one session frees a slot for a new open
    _ = try harness.sessions.close(closeFrame(harness.fence, sessionId: sessionIds[0]), fence: harness.fence)
    let reopened = try XCTUnwrap(
      harness.sessions.open(
        openFrame(harness.fence, sessionId: extraId, launch: ["type": "builtin", "pluginId": "apple-contacts"]),
        fence: harness.fence,
        gateGeneration: harness.gate.generation
      )
    )
    XCTAssertEqual(reopened["type"] as? String, "runner.integrations.mcp.opened")
    XCTAssertEqual(harness.sessions.activeSessionCount, IphoneMcpSessions.maxSessions)
  }

  func testOversizedReplyEndsSessionWithTooLarge() async throws {
    let hugeProvider = StubProvider { _, _, _ in
      // Both content[0].text and structuredContent carry this string, so 600 KB exceeds 1 MiB.
      .object(["blob": .string(String(repeating: "a", count: 600_000))])
    }
    let harness = try makeHarness(providers: makeAllProviders(overrides: ["apple-contacts": hugeProvider]))
    let sessionId = UUID().uuidString.lowercased()
    _ = try harness.sessions.open(
      openFrame(harness.fence, sessionId: sessionId, launch: ["type": "builtin", "pluginId": "apple-contacts"]),
      fence: harness.fence,
      gateGeneration: harness.gate.generation
    )
    XCTAssertEqual(harness.sessions.activeSessionCount, 1)

    let replyRaw = try await harness.sessions.message(
      messageFrame(harness.fence, sessionId: sessionId, message: [
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": ["name": "search_contacts", "arguments": ["query": "a"]],
      ]),
      fence: harness.fence,
      receivedAt: harness.clock.now(),
      permission: { _ in .granted },
      deviceName: "Test iPhone"
    )
    let reply = try XCTUnwrap(replyRaw)
    XCTAssertEqual(reply["type"] as? String, "runner.integrations.mcp.closed")
    XCTAssertEqual(reply["sessionId"] as? String, sessionId)
    XCTAssertEqual(reply["confirmed"] as? Bool, true)
    let error = try XCTUnwrap(reply["error"] as? [String: Any])
    XCTAssertEqual(error["code"] as? String, "too-large")
    XCTAssertEqual(harness.sessions.activeSessionCount, 0)

    // Session is gone: subsequent messages are ignored
    let afterTooLarge = try await harness.sessions.message(
      messageFrame(harness.fence, sessionId: sessionId, message: [
        "jsonrpc": "2.0", "id": 2, "method": "ping",
      ]),
      fence: harness.fence,
      receivedAt: harness.clock.now(),
      permission: { _ in .granted },
      deviceName: "Test iPhone"
    )
    XCTAssertNil(afterTooLarge)
  }

  func testStreamDropEndsSessionsCancelsInFlightWorkAndDropsReply() async throws {
    let started = expectation(description: "MCP tool started")
    let cancelled = expectation(description: "MCP tool cancelled")
    let blocker = BlockingProvider(started: started, cancelled: cancelled)
    let harness = try makeHarness(providers: makeAllProviders(overrides: ["apple-calendar": blocker]))
    let sessionId = UUID().uuidString.lowercased()
    _ = try harness.sessions.open(
      openFrame(harness.fence, sessionId: sessionId, launch: ["type": "builtin", "pluginId": "apple-calendar"]),
      fence: harness.fence,
      gateGeneration: harness.gate.generation
    )
    XCTAssertEqual(harness.sessions.activeSessionCount, 1)

    let inFlight = Task {
      try? await harness.sessions.message(
        messageFrame(harness.fence, sessionId: sessionId, message: [
          "jsonrpc": "2.0",
          "id": 1,
          "method": "tools/call",
          "params": ["name": "list_calendars"],
        ]),
        fence: harness.fence,
        receivedAt: harness.clock.now(),
        permission: { _ in .granted },
        deviceName: "Test iPhone"
      )
    }
    await fulfillment(of: [started], timeout: 2)

    // Stream drops
    harness.gate.detach(generation: harness.gate.generation)
    harness.sessions.detach(generation: harness.gate.generation)
    XCTAssertEqual(harness.sessions.activeSessionCount, 0)

    await fulfillment(of: [cancelled], timeout: 2)
    blocker.finishAll()
    let reply = await inFlight.value
    XCTAssertNil(reply, "Dropped stream must emit no MCP reply")
    XCTAssertEqual(harness.gate.inFlight, 0)

    // Old session id is no longer recognised on a new stream
    let newFence = try makeFence(streamId: "rax_99999999-9999-4999-8999-999999999999")
    harness.gate.attach(fence: newFence.tag, leaseSeconds: 60)
    let staleMsg = try await harness.sessions.message(
      messageFrame(newFence, sessionId: sessionId, message: [
        "jsonrpc": "2.0", "id": 2, "method": "ping",
      ]),
      fence: newFence,
      receivedAt: harness.clock.now(),
      permission: { _ in .granted },
      deviceName: "Test iPhone"
    )
    XCTAssertNil(staleMsg)
  }

  func testLegacyInvokePathStillBehavesAsBefore() async throws {
    let calendarProvider = StubProvider { operation, arguments, _ in
      if operation == "list_events" && arguments["bad"] != nil {
        throw IphoneArgumentsError("Bad event argument.")
      }
      return .object(["ok": .bool(true), "op": .string(operation)])
    }
    let harness = try makeHarness(providers: makeAllProviders(overrides: ["apple-calendar": calendarProvider]))

    func invoke(
      requestId: String,
      operation: String,
      contract: String? = nil,
      access: String = "read-write",
      arguments: [String: Any] = [:],
      permission: IphonePermission = .granted
    ) async -> [String: Any]? {
      let frame = harness.fence.fields.merging([
        "type": "host.integrations.invoke",
        "requestId": requestId,
        "definitionId": "apple-calendar",
        "operation": operation,
        "contract": contract ?? InvokeRules.contract("apple-calendar", operation)!,
        "access": access,
        "arguments": arguments,
        "timeoutMs": 30_000,
      ]) { _, new in new }
      return await harness.dispatch.run(
        frame,
        fence: harness.fence,
        receivedAt: harness.clock.now(),
        permission: permission,
        deviceName: "Test iPhone"
      )
    }

    // Success
    let okRaw = await invoke(requestId: "r-ok", operation: "list_calendars")
    let ok = try XCTUnwrap(okRaw)
    XCTAssertEqual((ok["result"] as? [String: Any])?["kind"] as? String, "ok")

    // Contract mismatch -> unsupported
    let badContractRaw = await invoke(requestId: "r-contract", operation: "list_calendars", contract: "wrong-digest")
    let badContract = try XCTUnwrap(badContractRaw)
    XCTAssertEqual((badContract["result"] as? [String: Any])?["code"] as? String, "unsupported")

    // Read access on write -> failed ("This app is read only.")
    let readOnlyRaw = await invoke(requestId: "r-ro", operation: "create_event", access: "read")
    let readOnly = try XCTUnwrap(readOnlyRaw)
    XCTAssertEqual((readOnly["result"] as? [String: Any])?["code"] as? String, "failed")
    XCTAssertEqual((readOnly["result"] as? [String: Any])?["message"] as? String, "This app is read only.")

    // Permission missing -> permission-required
    let deniedRaw = await invoke(requestId: "r-perm", operation: "list_calendars", permission: .denied)
    let denied = try XCTUnwrap(deniedRaw)
    XCTAssertEqual((denied["result"] as? [String: Any])?["code"] as? String, "permission-required")

    // IphoneArgumentsError -> invalid-arguments
    let badArgsRaw = await invoke(requestId: "r-args", operation: "list_events", arguments: ["bad": true])
    let badArgs = try XCTUnwrap(badArgsRaw)
    XCTAssertEqual((badArgs["result"] as? [String: Any])?["code"] as? String, "invalid-arguments")
    XCTAssertEqual((badArgs["result"] as? [String: Any])?["message"] as? String, "Bad event argument.")
  }

  func testCloseDuringPermissionResolutionPreventsWriteAndConfirmsClose() async throws {
    let provider = FencedWriteProvider()
    let harness = try makeHarness(providers: makeAllProviders(overrides: ["apple-calendar": provider]))
    let sessionId = UUID().uuidString.lowercased()
    _ = try harness.sessions.open(
      openFrame(harness.fence, sessionId: sessionId, launch: ["type": "builtin", "pluginId": "apple-calendar"]),
      fence: harness.fence,
      gateGeneration: harness.gate.generation
    )

    let permissionEntered = expectation(description: "permission lookup entered")
    let releasePermission = DispatchSemaphore(value: 0)
    defer { releasePermission.signal() }

    let inFlight = Task {
      try? await harness.sessions.message(
        messageFrame(harness.fence, sessionId: sessionId, message: [
          "jsonrpc": "2.0",
          "id": 1,
          "method": "tools/call",
          "params": ["name": "create_event", "arguments": ["title": "Should Not Write"]],
        ]),
        fence: harness.fence,
        receivedAt: harness.clock.now(),
        permission: { _ in
          permissionEntered.fulfill()
          releasePermission.wait()
          return .granted
        },
        deviceName: "Test iPhone"
      )
    }

    await fulfillment(of: [permissionEntered], timeout: 2)
    let closed = try harness.sessions.close(closeFrame(harness.fence, sessionId: sessionId), fence: harness.fence)
    XCTAssertEqual(closed["type"] as? String, "runner.integrations.mcp.closed")
    XCTAssertEqual(closed["confirmed"] as? Bool, true)
    XCTAssertTrue(closed["error"] is NSNull)
    XCTAssertEqual(harness.sessions.activeSessionCount, 0)

    releasePermission.signal()
    let reply = await inFlight.value
    XCTAssertNil(reply)
    XCTAssertEqual(provider.invokeCount, 0, "Confirmed close during permission lookup must prevent admission")
    XCTAssertEqual(provider.writeStartedCount, 0, "No write may cross the write fence after confirmed close")
    XCTAssertEqual(harness.gate.inFlight, 0)
  }

  func testCloseAfterRegistrationBeforeWriteFenceStopsWriteAndConfirmsClose() async throws {
    let entered = expectation(description: "provider entered before write fence")
    let cancelled = expectation(description: "write task cancelled before fence")
    let provider = FencedWriteProvider(
      enteredProvider: entered,
      cancelled: cancelled,
      pauseBeforeFence: true
    )
    let harness = try makeHarness(providers: makeAllProviders(overrides: ["apple-calendar": provider]))
    let sessionId = UUID().uuidString.lowercased()
    _ = try harness.sessions.open(
      openFrame(harness.fence, sessionId: sessionId, launch: ["type": "builtin", "pluginId": "apple-calendar"]),
      fence: harness.fence,
      gateGeneration: harness.gate.generation
    )

    let inFlight = Task {
      try? await harness.sessions.message(
        messageFrame(harness.fence, sessionId: sessionId, message: [
          "jsonrpc": "2.0",
          "id": 2,
          "method": "tools/call",
          "params": ["name": "create_event", "arguments": ["title": "Before Fence"]],
        ]),
        fence: harness.fence,
        receivedAt: harness.clock.now(),
        permission: { _ in .granted },
        deviceName: "Test iPhone"
      )
    }

    await fulfillment(of: [entered], timeout: 2)
    XCTAssertEqual(harness.gate.inFlight, 1)

    let closed = try harness.sessions.close(closeFrame(harness.fence, sessionId: sessionId), fence: harness.fence)
    XCTAssertEqual(closed["confirmed"] as? Bool, true)
    XCTAssertTrue(closed["error"] is NSNull)
    XCTAssertEqual(harness.sessions.activeSessionCount, 0)

    await fulfillment(of: [cancelled], timeout: 2)
    // Even if the same sessionId is reopened on the same stream, the old request's
    // session token is dead and cannot cross its write fence.
    _ = try harness.sessions.open(
      openFrame(harness.fence, sessionId: sessionId, launch: ["type": "builtin", "pluginId": "apple-calendar"]),
      fence: harness.fence,
      gateGeneration: harness.gate.generation
    )
    provider.releaseBeforeFence()

    let reply = await inFlight.value
    XCTAssertNil(reply)
    XCTAssertEqual(provider.writeStartErrorCount, 1, "Write fence must reject closed session token")
    XCTAssertEqual(provider.writeStartedCount, 0)
    XCTAssertEqual(provider.writeCompletedCount, 0)
    XCTAssertEqual(harness.gate.inFlight, 0)
  }

  func testCloseAfterWriteFenceReportsUnconfirmedLetsWriteCompleteAndDropsReply() async throws {
    let fenceCrossed = expectation(description: "write crossed fence")
    let provider = FencedWriteProvider(
      writeFenceCrossed: fenceCrossed,
      pauseAfterFence: true
    )
    let harness = try makeHarness(providers: makeAllProviders(overrides: ["apple-calendar": provider]))
    let sessionId = UUID().uuidString.lowercased()
    _ = try harness.sessions.open(
      openFrame(harness.fence, sessionId: sessionId, launch: ["type": "builtin", "pluginId": "apple-calendar"]),
      fence: harness.fence,
      gateGeneration: harness.gate.generation
    )

    let inFlight = Task {
      try? await harness.sessions.message(
        messageFrame(harness.fence, sessionId: sessionId, message: [
          "jsonrpc": "2.0",
          "id": 3,
          "method": "tools/call",
          "params": ["name": "create_event", "arguments": ["title": "Already Writing"]],
        ]),
        fence: harness.fence,
        receivedAt: harness.clock.now(),
        permission: { _ in .granted },
        deviceName: "Test iPhone"
      )
    }

    await fulfillment(of: [fenceCrossed], timeout: 2)
    XCTAssertEqual(provider.writeStartedCount, 1)
    XCTAssertEqual(harness.gate.inFlight, 1)

    let closed = try harness.sessions.close(closeFrame(harness.fence, sessionId: sessionId), fence: harness.fence)
    XCTAssertEqual(closed["type"] as? String, "runner.integrations.mcp.closed")
    XCTAssertEqual(closed["sessionId"] as? String, sessionId)
    XCTAssertEqual(closed["confirmed"] as? Bool, false, "Close after write fence must report unconfirmed")
    XCTAssertTrue(closed["error"] is NSNull)
    XCTAssertEqual(harness.sessions.activeSessionCount, 0)
    XCTAssertEqual(provider.cancelCount, 0, "Already-started write must not be cancelled mid-flight")

    provider.releaseAfterFence()
    let reply = await inFlight.value
    XCTAssertNil(reply, "Reply for a closed session must be dropped")
    XCTAssertEqual(provider.writeCompletedCount, 1, "Write that crossed the fence must complete")
    XCTAssertEqual(provider.cancelCount, 0)
    XCTAssertEqual(harness.gate.inFlight, 0)
  }

  func testStreamDropDuringPermissionResolutionPreventsWrite() async throws {
    let provider = FencedWriteProvider()
    let harness = try makeHarness(providers: makeAllProviders(overrides: ["apple-calendar": provider]))
    let sessionId = UUID().uuidString.lowercased()
    _ = try harness.sessions.open(
      openFrame(harness.fence, sessionId: sessionId, launch: ["type": "builtin", "pluginId": "apple-calendar"]),
      fence: harness.fence,
      gateGeneration: harness.gate.generation
    )

    let permissionEntered = expectation(description: "permission lookup entered")
    let releasePermission = DispatchSemaphore(value: 0)
    defer { releasePermission.signal() }

    let inFlight = Task {
      try? await harness.sessions.message(
        messageFrame(harness.fence, sessionId: sessionId, message: [
          "jsonrpc": "2.0",
          "id": 10,
          "method": "tools/call",
          "params": ["name": "create_event", "arguments": ["title": "Dropped Before Admit"]],
        ]),
        fence: harness.fence,
        receivedAt: harness.clock.now(),
        permission: { _ in
          permissionEntered.fulfill()
          releasePermission.wait()
          return .granted
        },
        deviceName: "Test iPhone"
      )
    }

    await fulfillment(of: [permissionEntered], timeout: 2)
    let generation = harness.gate.generation
    harness.sessions.detach(generation: generation)
    harness.gate.detach(generation: generation)
    harness.dispatch.cancelAll(generation: generation)
    XCTAssertEqual(harness.sessions.activeSessionCount, 0)

    releasePermission.signal()
    let reply = await inFlight.value
    XCTAssertNil(reply)
    XCTAssertEqual(provider.invokeCount, 0)
    XCTAssertEqual(provider.writeStartedCount, 0)
    XCTAssertEqual(harness.gate.inFlight, 0)
  }

  func testStreamDropAfterRegistrationBeforeWriteFenceStopsWrite() async throws {
    let entered = expectation(description: "provider entered before write fence")
    let cancelled = expectation(description: "write task cancelled on stream drop")
    let provider = FencedWriteProvider(
      enteredProvider: entered,
      cancelled: cancelled,
      pauseBeforeFence: true
    )
    let harness = try makeHarness(providers: makeAllProviders(overrides: ["apple-calendar": provider]))
    let sessionId = UUID().uuidString.lowercased()
    _ = try harness.sessions.open(
      openFrame(harness.fence, sessionId: sessionId, launch: ["type": "builtin", "pluginId": "apple-calendar"]),
      fence: harness.fence,
      gateGeneration: harness.gate.generation
    )

    let inFlight = Task {
      try? await harness.sessions.message(
        messageFrame(harness.fence, sessionId: sessionId, message: [
          "jsonrpc": "2.0",
          "id": 11,
          "method": "tools/call",
          "params": ["name": "create_event", "arguments": ["title": "Dropped Before Fence"]],
        ]),
        fence: harness.fence,
        receivedAt: harness.clock.now(),
        permission: { _ in .granted },
        deviceName: "Test iPhone"
      )
    }

    await fulfillment(of: [entered], timeout: 2)
    let generation = harness.gate.generation
    harness.gate.detach(generation: generation)
    harness.sessions.detach(generation: generation)
    harness.dispatch.cancelAll(generation: generation)
    XCTAssertEqual(harness.sessions.activeSessionCount, 0)

    await fulfillment(of: [cancelled], timeout: 2)
    provider.releaseBeforeFence()

    let reply = await inFlight.value
    XCTAssertNil(reply)
    XCTAssertEqual(provider.writeStartErrorCount, 1)
    XCTAssertEqual(provider.writeStartedCount, 0)
    XCTAssertEqual(provider.writeCompletedCount, 0)
    XCTAssertEqual(harness.gate.inFlight, 0)
  }

  func testStreamDropAfterWriteFenceLetsWriteCompleteAndDropsReply() async throws {
    let fenceCrossed = expectation(description: "write crossed fence before stream drop")
    let provider = FencedWriteProvider(
      writeFenceCrossed: fenceCrossed,
      pauseAfterFence: true
    )
    let harness = try makeHarness(providers: makeAllProviders(overrides: ["apple-calendar": provider]))
    let sessionId = UUID().uuidString.lowercased()
    _ = try harness.sessions.open(
      openFrame(harness.fence, sessionId: sessionId, launch: ["type": "builtin", "pluginId": "apple-calendar"]),
      fence: harness.fence,
      gateGeneration: harness.gate.generation
    )

    let inFlight = Task {
      try? await harness.sessions.message(
        messageFrame(harness.fence, sessionId: sessionId, message: [
          "jsonrpc": "2.0",
          "id": 12,
          "method": "tools/call",
          "params": ["name": "create_event", "arguments": ["title": "Dropped After Fence"]],
        ]),
        fence: harness.fence,
        receivedAt: harness.clock.now(),
        permission: { _ in .granted },
        deviceName: "Test iPhone"
      )
    }

    await fulfillment(of: [fenceCrossed], timeout: 2)
    let generation = harness.gate.generation
    harness.gate.detach(generation: generation)
    harness.sessions.detach(generation: generation)
    harness.dispatch.cancelAll(generation: generation)
    XCTAssertEqual(harness.sessions.activeSessionCount, 0)
    XCTAssertEqual(provider.cancelCount, 0, "Stream drop must not cancel a write that already crossed its fence")

    provider.releaseAfterFence()
    let reply = await inFlight.value
    XCTAssertNil(reply, "Reply after stream drop must be dropped")
    XCTAssertEqual(provider.writeCompletedCount, 1)
    XCTAssertEqual(provider.cancelCount, 0)
    XCTAssertEqual(harness.gate.inFlight, 0)
  }

  func testCancelNotificationBeforeWriteFenceStopsWriteAndYieldsNoReply() async throws {
    // 1. Cancel after registration, before budget.startWrite()
    let entered = expectation(description: "provider entered before fence")
    let cancelled = expectation(description: "cancelled before write fence")
    let provider = FencedWriteProvider(
      enteredProvider: entered,
      cancelled: cancelled,
      pauseBeforeFence: true
    )
    let harness = try makeHarness(providers: makeAllProviders(overrides: ["apple-calendar": provider]))
    let sessionId = UUID().uuidString.lowercased()
    _ = try harness.sessions.open(
      openFrame(harness.fence, sessionId: sessionId, launch: ["type": "builtin", "pluginId": "apple-calendar"]),
      fence: harness.fence,
      gateGeneration: harness.gate.generation
    )

    let inFlight = Task {
      try? await harness.sessions.message(
        messageFrame(harness.fence, sessionId: sessionId, message: [
          "jsonrpc": "2.0",
          "id": 42,
          "method": "tools/call",
          "params": ["name": "create_event", "arguments": ["title": "Cancel Me"]],
        ]),
        fence: harness.fence,
        receivedAt: harness.clock.now(),
        permission: { _ in .granted },
        deviceName: "Test iPhone"
      )
    }

    await fulfillment(of: [entered], timeout: 2)
    let cancelReply = try await harness.sessions.message(
      messageFrame(harness.fence, sessionId: sessionId, message: [
        "jsonrpc": "2.0",
        "method": "notifications/cancelled",
        "params": ["requestId": 42, "reason": "Request aborted"],
      ]),
      fence: harness.fence,
      receivedAt: harness.clock.now(),
      permission: { _ in .granted },
      deviceName: "Test iPhone"
    )
    XCTAssertNil(cancelReply)
    await fulfillment(of: [cancelled], timeout: 2)

    provider.releaseBeforeFence()
    let reply = await inFlight.value
    XCTAssertNil(reply, "Cancelled request must yield no MCP response")
    XCTAssertEqual(provider.writeStartErrorCount, 1)
    XCTAssertEqual(provider.writeStartedCount, 0)
    XCTAssertEqual(provider.writeCompletedCount, 0)
    XCTAssertEqual(harness.gate.inFlight, 0)
    XCTAssertEqual(harness.sessions.activeSessionCount, 1, "Cancelling one request leaves the session open")

    // 2. Cancel during permission resolution (before admission)
    let permProvider = FencedWriteProvider()
    let permHarness = try makeHarness(providers: makeAllProviders(overrides: ["apple-calendar": permProvider]))
    let permSession = UUID().uuidString.lowercased()
    _ = try permHarness.sessions.open(
      openFrame(permHarness.fence, sessionId: permSession, launch: ["type": "builtin", "pluginId": "apple-calendar"]),
      fence: permHarness.fence,
      gateGeneration: permHarness.gate.generation
    )
    let permEntered = expectation(description: "permission lookup entered before cancel")
    let releasePerm = DispatchSemaphore(value: 0)
    defer { releasePerm.signal() }

    let permCall = Task {
      try? await permHarness.sessions.message(
        messageFrame(permHarness.fence, sessionId: permSession, message: [
          "jsonrpc": "2.0",
          "id": "str-req-1",
          "method": "tools/call",
          "params": ["name": "create_event", "arguments": ["title": "Cancel During Permission"]],
        ]),
        fence: permHarness.fence,
        receivedAt: permHarness.clock.now(),
        permission: { _ in
          permEntered.fulfill()
          releasePerm.wait()
          return .granted
        },
        deviceName: "Test iPhone"
      )
    }

    await fulfillment(of: [permEntered], timeout: 2)
    let permCancelReply = try await permHarness.sessions.message(
      messageFrame(permHarness.fence, sessionId: permSession, message: [
        "jsonrpc": "2.0",
        "method": "notifications/cancelled",
        "params": ["requestId": "str-req-1"],
      ]),
      fence: permHarness.fence,
      receivedAt: permHarness.clock.now(),
      permission: { _ in .granted },
      deviceName: "Test iPhone"
    )
    XCTAssertNil(permCancelReply)
    releasePerm.signal()
    let permReply = await permCall.value
    XCTAssertNil(permReply)
    XCTAssertEqual(permProvider.invokeCount, 0)
    XCTAssertEqual(permProvider.writeStartedCount, 0)

    // 3. Prepared message cancelled before async execute starts (stream-loop FIFO order)
    let preparedMsg = try IphoneWire.mcpMessage(
      messageFrame(permHarness.fence, sessionId: permSession, message: [
        "jsonrpc": "2.0",
        "id": "queued-req",
        "method": "tools/call",
        "params": ["name": "create_event", "arguments": ["title": "Cancel Before Execute"]],
      ]),
      expected: permHarness.fence
    )
    let prepared = try XCTUnwrap(permHarness.sessions.prepareMessage(preparedMsg))
    let queuedCancelReply = try await permHarness.sessions.message(
      messageFrame(permHarness.fence, sessionId: permSession, message: [
        "jsonrpc": "2.0",
        "method": "notifications/cancelled",
        "params": ["requestId": "queued-req"],
      ]),
      fence: permHarness.fence,
      receivedAt: permHarness.clock.now(),
      permission: { _ in .granted },
      deviceName: "Test iPhone"
    )
    XCTAssertNil(queuedCancelReply)
    let queuedReply = await permHarness.sessions.execute(
      prepared,
      receivedAt: permHarness.clock.now(),
      permission: { _ in .granted },
      deviceName: "Test iPhone"
    )
    XCTAssertNil(queuedReply)
    XCTAssertEqual(permProvider.invokeCount, 0)
    XCTAssertEqual(permHarness.gate.inFlight, 0)
  }

  func testCancelNotificationAfterWriteFenceDoesNotPretendWriteWasStopped() async throws {
    let fenceCrossed = expectation(description: "write crossed fence")
    let provider = FencedWriteProvider(
      writeFenceCrossed: fenceCrossed,
      pauseAfterFence: true
    )
    let harness = try makeHarness(providers: makeAllProviders(overrides: ["apple-calendar": provider]))
    let sessionId = UUID().uuidString.lowercased()
    _ = try harness.sessions.open(
      openFrame(harness.fence, sessionId: sessionId, launch: ["type": "builtin", "pluginId": "apple-calendar"]),
      fence: harness.fence,
      gateGeneration: harness.gate.generation
    )

    let inFlight = Task {
      try? await harness.sessions.message(
        messageFrame(harness.fence, sessionId: sessionId, message: [
          "jsonrpc": "2.0",
          "id": "after-fence",
          "method": "tools/call",
          "params": ["name": "create_event", "arguments": ["title": "Committed"]],
        ]),
        fence: harness.fence,
        receivedAt: harness.clock.now(),
        permission: { _ in .granted },
        deviceName: "Test iPhone"
      )
    }

    await fulfillment(of: [fenceCrossed], timeout: 2)
    let cancelReply = try await harness.sessions.message(
      messageFrame(harness.fence, sessionId: sessionId, message: [
        "jsonrpc": "2.0",
        "method": "notifications/cancelled",
        "params": ["requestId": "after-fence"],
      ]),
      fence: harness.fence,
      receivedAt: harness.clock.now(),
      permission: { _ in .granted },
      deviceName: "Test iPhone"
    )
    XCTAssertNil(cancelReply)
    XCTAssertEqual(provider.cancelCount, 0, "Cancel after write fence must not cancel provider task")
    XCTAssertEqual(harness.gate.inFlight, 1, "Write past its fence remains in flight until completion")

    provider.releaseAfterFence()
    let replyRaw = await inFlight.value
    let reply = try XCTUnwrap(replyRaw)
    let payload = try XCTUnwrap(reply["message"] as? [String: Any])
    XCTAssertEqual(payload["id"] as? String, "after-fence")
    let result = try XCTUnwrap(payload["result"] as? [String: Any])
    XCTAssertNil(result["isError"], "Completed write must report its actual outcome, not pretend it was stopped")
    let structured = try XCTUnwrap(result["structuredContent"] as? [String: Any])
    XCTAssertEqual(structured["saved"] as? Bool, true)
    XCTAssertEqual(provider.writeCompletedCount, 1)
    XCTAssertEqual(provider.cancelCount, 0)
    XCTAssertEqual(harness.gate.inFlight, 0)
  }

  func testCancelNotificationForUnknownRequestIdOrOtherSessionIsIgnored() async throws {
    let entered = expectation(description: "provider entered")
    let provider = FencedWriteProvider(
      enteredProvider: entered,
      pauseBeforeFence: true
    )
    let harness = try makeHarness(providers: makeAllProviders(overrides: ["apple-calendar": provider]))
    let sessionA = UUID().uuidString.lowercased()
    let sessionB = UUID().uuidString.lowercased()
    _ = try harness.sessions.open(
      openFrame(harness.fence, sessionId: sessionA, launch: ["type": "builtin", "pluginId": "apple-calendar"]),
      fence: harness.fence,
      gateGeneration: harness.gate.generation
    )
    _ = try harness.sessions.open(
      openFrame(harness.fence, sessionId: sessionB, launch: ["type": "builtin", "pluginId": "apple-calendar"]),
      fence: harness.fence,
      gateGeneration: harness.gate.generation
    )

    let inFlight = Task {
      try? await harness.sessions.message(
        messageFrame(harness.fence, sessionId: sessionA, message: [
          "jsonrpc": "2.0",
          "id": 7,
          "method": "tools/call",
          "params": ["name": "create_event", "arguments": ["title": "Keep Me"]],
        ]),
        fence: harness.fence,
        receivedAt: harness.clock.now(),
        permission: { _ in .granted },
        deviceName: "Test iPhone"
      )
    }

    await fulfillment(of: [entered], timeout: 2)

    // Unknown numeric requestId on same session
    let unknownReply = try await harness.sessions.message(
      messageFrame(harness.fence, sessionId: sessionA, message: [
        "jsonrpc": "2.0",
        "method": "notifications/cancelled",
        "params": ["requestId": 999],
      ]),
      fence: harness.fence,
      receivedAt: harness.clock.now(),
      permission: { _ in .granted },
      deviceName: "Test iPhone"
    )
    XCTAssertNil(unknownReply)

    // String "7" does not match numeric 7
    let wrongTypeReply = try await harness.sessions.message(
      messageFrame(harness.fence, sessionId: sessionA, message: [
        "jsonrpc": "2.0",
        "method": "notifications/cancelled",
        "params": ["requestId": "7"],
      ]),
      fence: harness.fence,
      receivedAt: harness.clock.now(),
      permission: { _ in .granted },
      deviceName: "Test iPhone"
    )
    XCTAssertNil(wrongTypeReply)

    // Same requestId 7 on a different session does not cancel session A
    let otherSessionReply = try await harness.sessions.message(
      messageFrame(harness.fence, sessionId: sessionB, message: [
        "jsonrpc": "2.0",
        "method": "notifications/cancelled",
        "params": ["requestId": 7],
      ]),
      fence: harness.fence,
      receivedAt: harness.clock.now(),
      permission: { _ in .granted },
      deviceName: "Test iPhone"
    )
    XCTAssertNil(otherSessionReply)

    // Missing params on notifications/cancelled is ignored silently
    let malformedReply = try await harness.sessions.message(
      messageFrame(harness.fence, sessionId: sessionA, message: [
        "jsonrpc": "2.0",
        "method": "notifications/cancelled",
      ]),
      fence: harness.fence,
      receivedAt: harness.clock.now(),
      permission: { _ in .granted },
      deviceName: "Test iPhone"
    )
    XCTAssertNil(malformedReply)

    XCTAssertEqual(provider.cancelCount, 0)
    provider.releaseBeforeFence()
    let replyRaw = await inFlight.value
    let reply = try XCTUnwrap(replyRaw)
    let structured = try XCTUnwrap(
      (((reply["message"] as? [String: Any])?["result"] as? [String: Any])?["structuredContent"] as? [String: Any])
    )
    XCTAssertEqual(structured["saved"] as? Bool, true)
    XCTAssertEqual(provider.writeCompletedCount, 1)
    XCTAssertEqual(harness.gate.inFlight, 0)
  }
}
