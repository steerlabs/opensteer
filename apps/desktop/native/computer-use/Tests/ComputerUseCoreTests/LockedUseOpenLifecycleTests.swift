import Darwin
import Foundation
import XCTest

@testable import ComputerUseCore
@testable import LockedUseCore

final class LockedUseOpenLifecycleTests: XCTestCase {
  func testPreparationCancellationAndAuthorizationWindowAreOrdered() throws {
    let cancelled = LockedUsePreparationGate()
    cancelled.cancel()
    var triggered = false
    XCTAssertThrowsError(
      try cancelled.performIfActive { triggered = true }
    ) { XCTAssertTrue($0 is CancellationError) }
    XCTAssertFalse(triggered)

    let admitted = LockedUsePreparationGate()
    XCTAssertNoThrow(try admitted.performIfActive { triggered = true })
    admitted.cancel()
    XCTAssertTrue(triggered)
    XCTAssertThrowsError(try admitted.check()) { XCTAssertTrue($0 is CancellationError) }
  }

  @MainActor
  func testConnectionLossDuringLockedPreparationEndsLeaseAndNeverRegistersSession() async throws {
    let lockedUse = BlockingLockedUseRuntime()
    let runtime = HelperRuntime(
      helperVersion: "test", peerRequirement: .sameUser,
      permissions: { PermissionsState(accessibility: .granted, screenRecording: .granted) },
      ownerInputAccess: { (true, true) }, terminate: { XCTFail("Unexpected helper exit") },
      lockedUse: lockedUse)
    defer { runtime.stop() }
    let pair = try SocketPair(id: 401)
    defer { pair.close() }

    runtime.receive(
      connection: pair.connection,
      frame: Data(
        #"{"id":1,"method":"hello","params":{"clientVersion":"test","protocolVersion":13,"lockedUseVersion":1}}"#
          .utf8))
    _ = try await readFrame(pair.client)
    await Task.yield()

    runtime.receive(
      connection: pair.connection,
      frame: Data(
        #"{"id":2,"method":"session.open","params":{"sessionId":"locked-session","threadTitle":null,"runId":"run_00000000-0000-4000-8000-000000000009"}}"#
          .utf8))
    await lockedUse.waitUntilPreparing()

    runtime.connectionClosed(pair.connection)
    await lockedUse.releasePreparation()

    let response =
      try JSONSerialization.jsonObject(with: try await readFrame(pair.client))
      as? [String: Any]
    let error = try XCTUnwrap(response?["error"] as? [String: Any])
    XCTAssertEqual(error["code"] as? String, "no-session")
    await lockedUse.waitUntilEnded()
    let endCount = await lockedUse.endCount()
    XCTAssertEqual(endCount, 1)
  }

  @MainActor
  func testExplicitCloseDuringLockedPreparationCancelsOpenAndEndsLateLease() async throws {
    let lockedUse = BlockingLockedUseRuntime(blockEnd: true)
    let runtime = HelperRuntime(
      helperVersion: "test", peerRequirement: .sameUser,
      permissions: { PermissionsState(accessibility: .granted, screenRecording: .granted) },
      ownerInputAccess: { (true, true) }, terminate: { XCTFail("Unexpected helper exit") },
      lockedUse: lockedUse)
    defer { runtime.stop() }
    let pair = try SocketPair(id: 402)
    defer { pair.close() }

    runtime.receive(
      connection: pair.connection,
      frame: Data(
        #"{"id":1,"method":"hello","params":{"clientVersion":"test","protocolVersion":13,"lockedUseVersion":1}}"#
          .utf8))
    _ = try await readFrame(pair.client)
    await Task.yield()

    runtime.receive(
      connection: pair.connection,
      frame: Data(
        #"{"id":2,"method":"session.open","params":{"sessionId":"locked-session","threadTitle":null,"runId":"run_00000000-0000-4000-8000-000000000009"}}"#
          .utf8))
    await lockedUse.waitUntilPreparing()
    runtime.receive(
      connection: pair.connection,
      frame: Data(
        #"{"id":3,"method":"session.close","params":{"sessionId":"locked-session"}}"#.utf8))

    await lockedUse.releasePreparation()
    await lockedUse.waitUntilEnding()
    XCTAssertFalse(frameIsReady(pair.client), "Close must wait for confirmed secure relock.")
    await lockedUse.releaseEnd()

    let firstData = try await readFrame(pair.client)
    let secondData = try await readFrame(pair.client)
    let first = try XCTUnwrap(
      JSONSerialization.jsonObject(with: firstData) as? [String: Any])
    let second = try XCTUnwrap(
      JSONSerialization.jsonObject(with: secondData) as? [String: Any])
    let responses = Dictionary(
      uniqueKeysWithValues: [first, second].compactMap { response in
        (response["id"] as? NSNumber).map { ($0.intValue, response) }
      })
    let response = try XCTUnwrap(responses[2])
    let error = try XCTUnwrap(response["error"] as? [String: Any])
    XCTAssertEqual(error["code"] as? String, "no-session")
    let close = try XCTUnwrap(responses[3])
    XCTAssertNotNil(close["result"] as? [String: Any])
    await lockedUse.waitUntilEnded()
    let endCount = await lockedUse.endCount()
    XCTAssertEqual(endCount, 1)
  }

  @MainActor
  func testExplicitCloseReportsLateRelockFailure() async throws {
    let lockedUse = BlockingLockedUseRuntime(failEnd: true)
    let runtime = HelperRuntime(
      helperVersion: "test", peerRequirement: .sameUser,
      permissions: { PermissionsState(accessibility: .granted, screenRecording: .granted) },
      ownerInputAccess: { (true, true) }, terminate: { XCTFail("Unexpected helper exit") },
      lockedUse: lockedUse)
    defer { runtime.stop() }
    let pair = try SocketPair(id: 403)
    defer { pair.close() }

    runtime.receive(
      connection: pair.connection,
      frame: Data(
        #"{"id":1,"method":"hello","params":{"clientVersion":"test","protocolVersion":13,"lockedUseVersion":1}}"#
          .utf8))
    _ = try await readFrame(pair.client)
    await Task.yield()
    runtime.receive(
      connection: pair.connection,
      frame: Data(
        #"{"id":2,"method":"session.open","params":{"sessionId":"locked-session","threadTitle":null,"runId":"run_00000000-0000-4000-8000-000000000009"}}"#
          .utf8))
    await lockedUse.waitUntilPreparing()
    runtime.receive(
      connection: pair.connection,
      frame: Data(
        #"{"id":3,"method":"session.close","params":{"sessionId":"locked-session"}}"#.utf8))
    await lockedUse.releasePreparation()

    let firstData = try await readFrame(pair.client)
    let secondData = try await readFrame(pair.client)
    let first = try XCTUnwrap(
      JSONSerialization.jsonObject(with: firstData) as? [String: Any])
    let second = try XCTUnwrap(
      JSONSerialization.jsonObject(with: secondData) as? [String: Any])
    let responses = Dictionary(
      uniqueKeysWithValues: [first, second].compactMap { response in
        (response["id"] as? NSNumber).map { ($0.intValue, response) }
      })
    for id in [2, 3] {
      let response = try XCTUnwrap(responses[id])
      let error = try XCTUnwrap(response["error"] as? [String: Any])
      XCTAssertEqual(error["code"] as? String, "failed")
      XCTAssertTrue((error["message"] as? String)?.contains("secure relock") == true)
      XCTAssertEqual(error["cleanupPending"] as? Bool, id == 2 ? true : nil)
    }
  }

  @MainActor
  func testAuthorizationFailureWithFailedRelockNamesRetainedCleanup() async throws {
    let lockedUse = BlockingLockedUseRuntime(failPreparation: true)
    let runtime = HelperRuntime(
      helperVersion: "test", peerRequirement: .sameUser,
      permissions: { PermissionsState(accessibility: .granted, screenRecording: .granted) },
      ownerInputAccess: { (true, true) }, terminate: { XCTFail("Unexpected helper exit") },
      lockedUse: lockedUse)
    defer { runtime.stop() }
    let pair = try SocketPair(id: 413)
    defer { pair.close() }

    runtime.receive(
      connection: pair.connection,
      frame: Data(
        #"{"id":1,"method":"hello","params":{"clientVersion":"test","protocolVersion":13,"lockedUseVersion":1}}"#
          .utf8))
    _ = try await readFrame(pair.client)
    runtime.receive(
      connection: pair.connection,
      frame: Data(
        #"{"id":2,"method":"session.open","params":{"sessionId":"locked-session","threadTitle":null,"runId":"run_00000000-0000-4000-8000-000000000009"}}"#
          .utf8))
    await lockedUse.waitUntilPreparing()
    await lockedUse.releasePreparation()

    let responseData = try await readFrame(pair.client)
    let response = try XCTUnwrap(
      JSONSerialization.jsonObject(with: responseData) as? [String: Any])
    let error = try XCTUnwrap(response["error"] as? [String: Any])
    XCTAssertEqual(error["code"] as? String, "failed")
    XCTAssertEqual(error["cleanupPending"] as? Bool, true)
    let cleanupConsole = try XCTUnwrap(error["lockedUseConsole"] as? [String: Any])
    XCTAssertEqual((cleanupConsole["loginId"] as? NSNumber)?.uint32Value, 7)
    XCTAssertEqual((cleanupConsole["userId"] as? NSNumber)?.uint32Value, 501)

    runtime.receive(
      connection: pair.connection,
      frame: Data(
        #"{"id":3,"method":"session.close","params":{"sessionId":"locked-session"}}"#.utf8))
    let closeData = try await readFrame(pair.client)
    let close = try XCTUnwrap(
      JSONSerialization.jsonObject(with: closeData) as? [String: Any])
    XCTAssertEqual((close["error"] as? [String: Any])?["code"] as? String, "failed")
  }

  @MainActor
  func testAutomaticCloseRemainsPendingUntilSecureRelockCompletes() async throws {
    let lockedUse = BlockingLockedUseRuntime(blockEnd: true)
    let runtime = HelperRuntime(
      helperVersion: "test", peerRequirement: .sameUser,
      permissions: { PermissionsState(accessibility: .granted, screenRecording: .granted) },
      ownerInputAccess: { (true, true) }, terminate: { XCTFail("Unexpected helper exit") },
      lockedUse: lockedUse)
    defer { runtime.stop() }
    let pair = try SocketPair(id: 404)
    defer { pair.close() }

    try await openLockedSession(runtime, pair: pair, lockedUse: lockedUse)
    runtime.registry.sessions["locked-session"]?.lastUsedAt = .distantPast
    runtime.expireIdleSession()
    await lockedUse.waitUntilEnding()
    runtime.receive(
      connection: pair.connection,
      frame: Data(
        #"{"id":3,"method":"session.close","params":{"sessionId":"locked-session"}}"#.utf8))
    XCTAssertFalse(frameIsReady(pair.client), "Automatic cleanup must remain observable.")

    await lockedUse.releaseEnd()
    let closeData = try await readFrame(pair.client)
    let close = try XCTUnwrap(
      JSONSerialization.jsonObject(with: closeData) as? [String: Any])
    XCTAssertEqual((close["id"] as? NSNumber)?.intValue, 3)
    XCTAssertNotNil(close["result"] as? [String: Any])
  }

  @MainActor
  func testAutomaticCloseRetainsRelockFailureForSubsequentClose() async throws {
    let lockedUse = BlockingLockedUseRuntime(failEnd: true)
    let runtime = HelperRuntime(
      helperVersion: "test", peerRequirement: .sameUser,
      permissions: { PermissionsState(accessibility: .granted, screenRecording: .granted) },
      ownerInputAccess: { (true, true) }, terminate: { XCTFail("Unexpected helper exit") },
      lockedUse: lockedUse)
    defer { runtime.stop() }
    let pair = try SocketPair(id: 405)
    defer { pair.close() }

    try await openLockedSession(runtime, pair: pair, lockedUse: lockedUse)
    runtime.registry.sessions["locked-session"]?.lastUsedAt = .distantPast
    runtime.expireIdleSession()
    await lockedUse.waitUntilEnded()
    runtime.receive(
      connection: pair.connection,
      frame: Data(
        #"{"id":3,"method":"session.close","params":{"sessionId":"locked-session"}}"#.utf8))

    let closeData = try await readFrame(pair.client)
    let close = try XCTUnwrap(
      JSONSerialization.jsonObject(with: closeData) as? [String: Any])
    let error = try XCTUnwrap(close["error"] as? [String: Any])
    XCTAssertEqual(error["code"] as? String, "failed")
    XCTAssertTrue((error["message"] as? String)?.contains("secure relock") == true)
  }

  @MainActor
  func testOpenWaitingForCleanupCanBeClosedWithoutStartingAnotherLease() async throws {
    let lockedUse = BlockingLockedUseRuntime(blockEnd: true)
    let runtime = HelperRuntime(
      helperVersion: "test", peerRequirement: .sameUser,
      permissions: { PermissionsState(accessibility: .granted, screenRecording: .granted) },
      ownerInputAccess: { (true, true) }, terminate: { XCTFail("Unexpected helper exit") },
      lockedUse: lockedUse)
    defer { runtime.stop() }
    let pair = try SocketPair(id: 406)
    defer { pair.close() }

    try await openLockedSession(runtime, pair: pair, lockedUse: lockedUse)
    runtime.registry.sessions["locked-session"]?.lastUsedAt = .distantPast
    runtime.expireIdleSession()
    await lockedUse.waitUntilEnding()

    runtime.receive(
      connection: pair.connection,
      frame: Data(
        #"{"id":3,"method":"session.open","params":{"sessionId":"locked-session","threadTitle":null,"runId":"run_00000000-0000-4000-8000-000000000009"}}"#
          .utf8))
    while !runtime.isSessionOpenPending("locked-session") { await Task.yield() }
    runtime.receive(
      connection: pair.connection,
      frame: Data(
        #"{"id":4,"method":"session.close","params":{"sessionId":"locked-session"}}"#.utf8))

    await lockedUse.releaseEnd()
    let firstData = try await readFrame(pair.client)
    let secondData = try await readFrame(pair.client)
    let first = try XCTUnwrap(
      JSONSerialization.jsonObject(with: firstData) as? [String: Any])
    let second = try XCTUnwrap(
      JSONSerialization.jsonObject(with: secondData) as? [String: Any])
    let responses = Dictionary(
      uniqueKeysWithValues: [first, second].compactMap { response in
        (response["id"] as? NSNumber).map { ($0.intValue, response) }
      })
    XCTAssertEqual(
      (responses[3]?["error"] as? [String: Any])?["code"] as? String, "no-session")
    XCTAssertNotNil(responses[4]?["result"] as? [String: Any])
    let prepareCount = await lockedUse.prepareCount()
    XCTAssertEqual(prepareCount, 1)
  }

  @MainActor
  func testHelperExitWaitsForSecureRelockAndPreservesExitIntent() async throws {
    let lockedUse = BlockingLockedUseRuntime(blockEnd: true)
    var exits = 0
    let runtime = HelperRuntime(
      helperVersion: "test", peerRequirement: .sameUser,
      permissions: { PermissionsState(accessibility: .granted, screenRecording: .granted) },
      ownerInputAccess: { (true, true) }, terminate: { exits += 1 },
      lockedUse: lockedUse)
    defer { runtime.stop() }
    let pair = try SocketPair(id: 407)
    defer { pair.close() }

    try await openLockedSession(runtime, pair: pair, lockedUse: lockedUse)
    runtime.receive(
      connection: pair.connection,
      frame: Data(#"{"id":3,"method":"helper.exit","params":{}}"#.utf8))
    await lockedUse.waitUntilEnding()
    let responseData = try await readFrame(pair.client)
    let response = try XCTUnwrap(
      JSONSerialization.jsonObject(with: responseData) as? [String: Any])
    XCTAssertEqual((response["result"] as? [String: Any])?["exiting"] as? Bool, true)
    XCTAssertEqual(exits, 0, "The helper must stay resident until relock is confirmed.")

    await lockedUse.releaseEnd()
    for _ in 0..<10 where exits == 0 {
      await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
        runtime.executor.enqueue { done.resume() }
      }
      await Task.yield()
    }
    XCTAssertEqual(exits, 1)
  }

  @MainActor
  func testRepeatOpenRefusesSessionRemovedDuringPermissionCheck() async throws {
    let lockedUse = BlockingLockedUseRuntime(blockPermits: true)
    let runtime = HelperRuntime(
      helperVersion: "test", peerRequirement: .sameUser,
      permissions: { PermissionsState(accessibility: .granted, screenRecording: .granted) },
      ownerInputAccess: { (true, true) }, terminate: { XCTFail("Unexpected helper exit") },
      lockedUse: lockedUse)
    defer { runtime.stop() }
    let pair = try SocketPair(id: 408)
    defer { pair.close() }

    try await openLockedSession(runtime, pair: pair, lockedUse: lockedUse)
    runtime.receive(
      connection: pair.connection,
      frame: Data(
        #"{"id":3,"method":"session.open","params":{"sessionId":"locked-session","threadTitle":null,"runId":"run_00000000-0000-4000-8000-000000000009"}}"#
          .utf8))
    await lockedUse.waitUntilPermitting()

    runtime.registry.sessions["locked-session"]?.lastUsedAt = .distantPast
    runtime.expireIdleSession()
    await lockedUse.releasePermits()

    let responseData = try await readFrame(pair.client)
    let response = try XCTUnwrap(
      JSONSerialization.jsonObject(with: responseData) as? [String: Any])
    let error = try XCTUnwrap(response["error"] as? [String: Any])
    XCTAssertEqual(error["code"] as? String, "no-session")
    XCTAssertNil(runtime.registry.sessions["locked-session"])
  }

  @MainActor
  func testCloseAfterPersonStopWaitsForRelockThenRemainsIdempotent() async throws {
    let lockedUse = BlockingLockedUseRuntime(blockEnd: true)
    let runtime = HelperRuntime(
      helperVersion: "test", peerRequirement: .sameUser,
      permissions: { PermissionsState(accessibility: .granted, screenRecording: .granted) },
      ownerInputAccess: { (true, true) }, terminate: { XCTFail("Unexpected helper exit") },
      lockedUse: lockedUse)
    defer { runtime.stop() }
    let pair = try SocketPair(id: 409)
    defer { pair.close() }

    try await openLockedSession(runtime, pair: pair, lockedUse: lockedUse)
    let session = try XCTUnwrap(runtime.registry.sessions["locked-session"])
    let app = AppSessionState(
      identity: AppIdentity(bundleId: "com.apple.Notes", displayName: "Notes", teamId: nil),
      path: "/System/Applications/Notes.app")
    session.add(app)
    try runtime.registry.claim(app, for: session)

    runtime.stopFromOverlay(app: app.key)
    let stoppedData = try await readFrame(pair.client)
    let stopped = try XCTUnwrap(
      JSONSerialization.jsonObject(with: stoppedData) as? [String: Any])
    XCTAssertEqual(stopped["event"] as? String, "session.stopped")
    XCTAssertEqual((stopped["params"] as? [String: Any])?["reason"] as? String, "user")
    XCTAssertEqual((stopped["params"] as? [String: Any])?["cleanupPending"] as? Bool, true)
    await lockedUse.waitUntilEnding()

    runtime.receive(
      connection: pair.connection,
      frame: Data(
        #"{"id":3,"method":"session.close","params":{"sessionId":"locked-session"}}"#.utf8))
    await Task.yield()
    XCTAssertFalse(frameIsReady(pair.client), "Close must still wait for the Stop's secure relock.")

    await lockedUse.releaseEnd()
    let firstCloseData = try await readFrame(pair.client)
    let firstClose = try XCTUnwrap(
      JSONSerialization.jsonObject(with: firstCloseData) as? [String: Any])
    XCTAssertEqual((firstClose["id"] as? NSNumber)?.intValue, 3)
    XCTAssertNotNil(firstClose["result"] as? [String: Any])

    // Stop remains a refusal for later use, but close is terminal and
    // idempotent after the retained relock has settled.
    runtime.receive(
      connection: pair.connection,
      frame: Data(
        #"{"id":4,"method":"session.close","params":{"sessionId":"locked-session"}}"#.utf8))
    let secondCloseData = try await readFrame(pair.client)
    let secondClose = try XCTUnwrap(
      JSONSerialization.jsonObject(with: secondCloseData) as? [String: Any])
    XCTAssertEqual((secondClose["id"] as? NSNumber)?.intValue, 4)
    XCTAssertNotNil(secondClose["result"] as? [String: Any])
    let endCount = await lockedUse.endCount()
    XCTAssertEqual(endCount, 1)
  }

  @MainActor
  func testCloseAfterPersonStopRetainsRelockFailure() async throws {
    let lockedUse = BlockingLockedUseRuntime(blockEnd: true, failEnd: true)
    let runtime = HelperRuntime(
      helperVersion: "test", peerRequirement: .sameUser,
      permissions: { PermissionsState(accessibility: .granted, screenRecording: .granted) },
      ownerInputAccess: { (true, true) }, terminate: { XCTFail("Unexpected helper exit") },
      lockedUse: lockedUse)
    defer { runtime.stop() }
    let pair = try SocketPair(id: 410)
    defer { pair.close() }

    try await openLockedSession(runtime, pair: pair, lockedUse: lockedUse)
    let session = try XCTUnwrap(runtime.registry.sessions["locked-session"])
    let app = AppSessionState(
      identity: AppIdentity(bundleId: "com.apple.Notes", displayName: "Notes", teamId: nil),
      path: "/System/Applications/Notes.app")
    session.add(app)
    try runtime.registry.claim(app, for: session)

    runtime.stopFromOverlay(app: app.key)
    _ = try await readFrame(pair.client)
    await lockedUse.waitUntilEnding()

    runtime.receive(
      connection: pair.connection,
      frame: Data(
        #"{"id":3,"method":"session.close","params":{"sessionId":"locked-session"}}"#.utf8))
    await Task.yield()
    XCTAssertFalse(frameIsReady(pair.client), "Close must not overtake unresolved secure relock.")

    await lockedUse.releaseEnd()
    let firstCloseData = try await readFrame(pair.client)
    let firstClose = try XCTUnwrap(
      JSONSerialization.jsonObject(with: firstCloseData) as? [String: Any])
    let firstError = try XCTUnwrap(firstClose["error"] as? [String: Any])
    XCTAssertEqual(firstError["code"] as? String, "failed")
    XCTAssertTrue((firstError["message"] as? String)?.contains("secure relock") == true)

    // A later close must join the retained failed cleanup rather than treating
    // the user-stopped session's absence as terminal.
    runtime.receive(
      connection: pair.connection,
      frame: Data(
        #"{"id":4,"method":"session.close","params":{"sessionId":"locked-session"}}"#.utf8))
    let secondCloseData = try await readFrame(pair.client)
    let secondClose = try XCTUnwrap(
      JSONSerialization.jsonObject(with: secondCloseData) as? [String: Any])
    let secondError = try XCTUnwrap(secondClose["error"] as? [String: Any])
    XCTAssertEqual(secondError["code"] as? String, "failed")
    XCTAssertTrue((secondError["message"] as? String)?.contains("secure relock") == true)
    let endCount = await lockedUse.endCount()
    XCTAssertEqual(endCount, 1)
  }

  @MainActor
  func testOrdinaryAbsentCloseNeverInvokesSecureRecovery() async throws {
    let lockedUse = BlockingLockedUseRuntime(recoverySucceeds: false)
    let runtime = HelperRuntime(
      helperVersion: "test", peerRequirement: .sameUser,
      permissions: { PermissionsState(accessibility: .granted, screenRecording: .granted) },
      ownerInputAccess: { (true, true) }, terminate: { XCTFail("Unexpected helper exit") },
      lockedUse: lockedUse)
    defer { runtime.stop() }
    let pair = try SocketPair(id: 414)
    defer { pair.close() }

    try await greet(runtime, pair: pair)
    runtime.receive(
      connection: pair.connection,
      frame: Data(
        #"{"id":2,"method":"session.close","params":{"cleanupVersion":1,"sessionId":"absent"}}"#
          .utf8))
    let responseData = try await readFrame(pair.client)
    let response = try XCTUnwrap(
      JSONSerialization.jsonObject(with: responseData) as? [String: Any])
    XCTAssertEqual(
      (response["result"] as? [String: Any])?["cleanupConfirmed"] as? Bool, true)
    let recoveryCount = await lockedUse.recoveryCount()
    XCTAssertEqual(recoveryCount, 0)
  }

  @MainActor
  func testSuccessorCloseRequiresIndependentSecureRecovery() async throws {
    let lockedUse = BlockingLockedUseRuntime(recoverySucceeds: false)
    let runtime = HelperRuntime(
      helperVersion: "test", peerRequirement: .sameUser,
      permissions: { PermissionsState(accessibility: .granted, screenRecording: .granted) },
      ownerInputAccess: { (true, true) }, terminate: { XCTFail("Unexpected helper exit") },
      lockedUse: lockedUse)
    defer { runtime.stop() }
    let pair = try SocketPair(id: 415)
    defer { pair.close() }

    try await greet(runtime, pair: pair)
    let close = { (id: Int) in
      runtime.receive(
        connection: pair.connection,
        frame: Data(
          #"{"id":\#(id),"method":"session.close","params":{"cleanupVersion":1,"requireSecureRelock":true,"lockedUseConsole":{"loginId":7,"userId":501},"sessionId":"absent"}}"#
            .utf8))
    }
    close(2)
    let failedData = try await readFrame(pair.client)
    let failed = try XCTUnwrap(
      JSONSerialization.jsonObject(with: failedData) as? [String: Any])
    XCTAssertEqual((failed["error"] as? [String: Any])?["code"] as? String, "failed")
    let failedRecoveryCount = await lockedUse.recoveryCount()
    XCTAssertEqual(failedRecoveryCount, 1)

    await lockedUse.setRecoverySucceeds(true)
    close(3)
    let securedData = try await readFrame(pair.client)
    let secured = try XCTUnwrap(
      JSONSerialization.jsonObject(with: securedData) as? [String: Any])
    XCTAssertEqual(
      (secured["result"] as? [String: Any])?["cleanupConfirmed"] as? Bool, true)
    let securedRecoveryCount = await lockedUse.recoveryCount()
    XCTAssertEqual(securedRecoveryCount, 2)
  }

  @MainActor
  func testSuccessorCloseRejectsALockedDifferentConsole() async throws {
    let lockedUse = BlockingLockedUseRuntime(recoverySucceeds: true)
    let runtime = HelperRuntime(
      helperVersion: "test", peerRequirement: .sameUser,
      permissions: { PermissionsState(accessibility: .granted, screenRecording: .granted) },
      ownerInputAccess: { (true, true) }, terminate: { XCTFail("Unexpected helper exit") },
      lockedUse: lockedUse)
    defer { runtime.stop() }
    let pair = try SocketPair(id: 417)
    defer { pair.close() }

    try await greet(runtime, pair: pair)
    runtime.receive(
      connection: pair.connection,
      frame: Data(
        #"{"id":2,"method":"session.close","params":{"cleanupVersion":1,"requireSecureRelock":true,"lockedUseConsole":{"loginId":8,"userId":501},"sessionId":"absent"}}"#
          .utf8))
    let responseData = try await readFrame(pair.client)
    let response = try XCTUnwrap(
      JSONSerialization.jsonObject(with: responseData) as? [String: Any])
    XCTAssertEqual((response["error"] as? [String: Any])?["code"] as? String, "failed")
    let recoveryCount = await lockedUse.recoveryCount()
    XCTAssertEqual(recoveryCount, 1)
  }

  @MainActor
  func testLostSecureCloseReplyUsesSameProcessTombstone() async throws {
    let lockedUse = BlockingLockedUseRuntime(recoverySucceeds: false)
    let runtime = HelperRuntime(
      helperVersion: "test", peerRequirement: .sameUser,
      permissions: { PermissionsState(accessibility: .granted, screenRecording: .granted) },
      ownerInputAccess: { (true, true) }, terminate: { XCTFail("Unexpected helper exit") },
      lockedUse: lockedUse)
    defer { runtime.stop() }
    let pair = try SocketPair(id: 416)
    defer { pair.close() }

    try await openLockedSession(runtime, pair: pair, lockedUse: lockedUse)
    for id in [3, 4] {
      runtime.receive(
        connection: pair.connection,
        frame: Data(
          #"{"id":\#(id),"method":"session.close","params":{"cleanupVersion":1,"requireSecureRelock":true,"lockedUseConsole":{"loginId":7,"userId":501},"sessionId":"locked-session"}}"#
            .utf8))
      let responseData = try await readFrame(pair.client)
      let response = try XCTUnwrap(
        JSONSerialization.jsonObject(with: responseData) as? [String: Any])
      XCTAssertEqual(
        (response["result"] as? [String: Any])?["cleanupConfirmed"] as? Bool, true)
    }
    let recoveryCount = await lockedUse.recoveryCount()
    XCTAssertEqual(recoveryCount, 0)
  }

  @MainActor
  func testAPassIsIdleOnlyWithNoSessionOpeningOrCleanup() async throws {
    let lockedUse = BlockingLockedUseRuntime(blockEnd: true)
    let runtime = HelperRuntime(
      helperVersion: "test", peerRequirement: .sameUser,
      permissions: { PermissionsState(accessibility: .granted, screenRecording: .granted) },
      ownerInputAccess: { (true, true) }, terminate: { XCTFail("Unexpected helper exit") },
      lockedUse: lockedUse)
    defer { runtime.stop() }
    let pair = try SocketPair(id: 419)
    defer { pair.close() }
    func pass() async -> Bool? {
      await runtime.refreshLockedUse()?.value
      return await lockedUse.idlePasses.last
    }

    try await greet(runtime, pair: pair)
    let connected = await pass()
    XCTAssertEqual(connected, true)
    runtime.receive(
      connection: pair.connection,
      frame: Data(
        #"{"id":2,"method":"session.open","params":{"allowLockedUse":true,"cleanupVersion":1,"sessionId":"locked-session","threadTitle":null,"runId":"run_00000000-0000-4000-8000-000000000009"}}"#
          .utf8))
    await lockedUse.waitUntilPreparing()
    let opening = await pass()
    XCTAssertEqual(opening, false)
    await lockedUse.releasePreparation()
    _ = try await readFrame(pair.client)
    let open = await pass()
    XCTAssertEqual(open, false)

    runtime.connectionClosed(pair.connection)
    await lockedUse.waitUntilEnding()
    let cleaning = await pass()
    XCTAssertEqual(cleaning, false)
    await lockedUse.releaseEnd()
    await lockedUse.waitUntilEnded()
    var settled = await pass()
    for _ in 0..<200 where settled != true {
      try await Task.sleep(for: .milliseconds(5))
      settled = await pass()
    }
    XCTAssertEqual(settled, true)
  }

  @MainActor
  func testHelloAndAvailabilityEventsTrackLockedUseAvailability() async throws {
    let lockedUse = BlockingLockedUseRuntime(initialAvailable: false)
    let runtime = HelperRuntime(
      helperVersion: "test", peerRequirement: .sameUser,
      permissions: { PermissionsState(accessibility: .granted, screenRecording: .granted) },
      ownerInputAccess: { (true, true) }, terminate: { XCTFail("Unexpected helper exit") },
      lockedUse: lockedUse)
    defer { runtime.stop() }
    let pair = try SocketPair(id: 418)
    defer { pair.close() }

    runtime.receive(
      connection: pair.connection,
      frame: Data(
        #"{"id":1,"method":"hello","params":{"clientVersion":"test","protocolVersion":13,"lockedUseVersion":1}}"#
          .utf8))
    let helloFrame = try await readFrame(pair.client)
    let hello = try XCTUnwrap(JSONSerialization.jsonObject(with: helloFrame) as? [String: Any])
    let result = try XCTUnwrap(hello["result"] as? [String: Any])
    XCTAssertEqual(result["lockedUseAvailable"] as? Bool, false)
    await Task.yield()

    runtime.publishLockedUseAvailability(true)
    let eventFrame = try await readFrame(pair.client)
    let event = try XCTUnwrap(JSONSerialization.jsonObject(with: eventFrame) as? [String: Any])
    XCTAssertEqual(event["event"] as? String, "locked-use.availability")
    XCTAssertEqual((event["params"] as? [String: Any])?["available"] as? Bool, true)
  }

  /// Nothing is sent to the helper and nobody calls it: its own five-second pass must notice that a
  /// lease no longer holds, close the session, lock the screen again and say what is available.
  @MainActor
  func testOwnPassEndsALapsedLeaseAndReportsAvailabilityWithoutARequest() async throws {
    let lockedUse = BlockingLockedUseRuntime()
    let runtime = HelperRuntime(
      helperVersion: "test", peerRequirement: .sameUser,
      permissions: { PermissionsState(accessibility: .granted, screenRecording: .granted) },
      ownerInputAccess: { (true, true) }, terminate: { XCTFail("Unexpected helper exit") },
      lockedUse: lockedUse)
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("cu-\(UUID().uuidString.prefix(8))", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer {
      runtime.stop()
      try? FileManager.default.removeItem(at: directory)
    }
    try runtime.start(socketURL: directory.appendingPathComponent("s"))
    let pair = try SocketPair(id: 419)
    defer { pair.close() }
    try await openLockedSession(runtime, pair: pair, lockedUse: lockedUse)
    XCTAssertNotNil(runtime.registry.sessions["locked-session"])

    await lockedUse.lapse()
    let deadline = ContinuousClock.now.advanced(by: .seconds(8))
    while ContinuousClock.now < deadline {
      if runtime.registry.sessions["locked-session"] == nil, await lockedUse.endCount() > 0 { break }
      try await Task.sleep(for: .milliseconds(50))
    }
    XCTAssertNil(runtime.registry.sessions["locked-session"])
    let ends = await lockedUse.endCount()
    XCTAssertGreaterThan(ends, 0, "The screen was left unlocked.")

    var events: [[String: Any]] = []
    while frameIsReady(pair.client) {
      let frame = try await readFrame(pair.client)
      if let event = try JSONSerialization.jsonObject(with: frame) as? [String: Any] {
        events.append(event)
      }
    }
    let availability = events.last { $0["event"] as? String == "locked-use.availability" }
    XCTAssertEqual((availability?["params"] as? [String: Any])?["available"] as? Bool, false)
  }

  @MainActor
  private func openLockedSession(
    _ runtime: HelperRuntime, pair: SocketPair, lockedUse: BlockingLockedUseRuntime
  ) async throws {
    try await greet(runtime, pair: pair)
    runtime.receive(
      connection: pair.connection,
      frame: Data(
        #"{"id":2,"method":"session.open","params":{"allowLockedUse":true,"cleanupVersion":1,"sessionId":"locked-session","threadTitle":null,"runId":"run_00000000-0000-4000-8000-000000000009"}}"#
          .utf8))
    await lockedUse.waitUntilPreparing()
    await lockedUse.releasePreparation()
    let openedData = try await readFrame(pair.client)
    let opened = try XCTUnwrap(
      JSONSerialization.jsonObject(with: openedData) as? [String: Any])
    XCTAssertEqual((opened["result"] as? [String: Any])?["lockedUse"] as? Bool, true)
    let result = try XCTUnwrap(opened["result"] as? [String: Any])
    let openedConsole = try XCTUnwrap(result["lockedUseConsole"] as? [String: Any])
    XCTAssertEqual((openedConsole["loginId"] as? NSNumber)?.uint32Value, 7)
    XCTAssertEqual((openedConsole["userId"] as? NSNumber)?.uint32Value, 501)
  }

  @MainActor
  private func greet(_ runtime: HelperRuntime, pair: SocketPair) async throws {
    runtime.receive(
      connection: pair.connection,
      frame: Data(
        #"{"id":1,"method":"hello","params":{"clientVersion":"test","protocolVersion":13,"lockedUseVersion":1}}"#
          .utf8))
    let frame = try await readFrame(pair.client)
    let hello = try XCTUnwrap(JSONSerialization.jsonObject(with: frame) as? [String: Any])
    let capabilities = try XCTUnwrap(hello["result"] as? [String: Any])
    let login = try XCTUnwrap(capabilities["lockedUseConsole"] as? [String: Int])
    XCTAssertEqual(login, ["loginId": 7, "userId": 501])
    await Task.yield()
  }
}

private actor BlockingLockedUseRuntime: LockedUseRuntimeServing {
  private enum Failure: Error { case relock }
  private let console = LockedUseConsoleSession(userID: 501, loginID: 7)
  nonisolated var login: LockedUseConsoleSession? { console }
  nonisolated let initialAvailable: Bool

  nonisolated let accessFence = LockedUseAccessFence()
  private let blockEnd: Bool
  private let failEnd: Bool
  private let failPreparation: Bool
  private let blockPermits: Bool
  private var recoverySucceeds: Bool
  private var recoveries = 0
  private(set) var idlePasses: [Bool] = []
  private var preparing = false
  private var preparations = 0
  private var preparation: CheckedContinuation<Void, Never>?
  private var ending = false
  private var endContinuation: CheckedContinuation<Void, Never>?
  private var ended = 0
  private var lapsed = false
  private var permitting = false
  private var permitsContinuation: CheckedContinuation<Void, Never>?

  init(
    blockEnd: Bool = false, failEnd: Bool = false, blockPermits: Bool = false,
    failPreparation: Bool = false, recoverySucceeds: Bool = false,
    initialAvailable: Bool = true
  ) {
    self.initialAvailable = initialAvailable
    self.blockEnd = blockEnd
    self.failEnd = failEnd
    self.blockPermits = blockPermits
    self.failPreparation = failPreparation
    self.recoverySucceeds = recoverySucceeds
  }

  func prepareIfLocked(
    runID: String?, sessionID: String, negotiated: Bool, gate: LockedUsePreparationGate
  ) async throws -> LockedUseLease? {
    preparations += 1
    preparing = true
    await withCheckedContinuation { preparation = $0 }
    if failPreparation { throw LockedUseError.relockFailed }
    return LockedUseLease(
      id: UUID(), turn: LockedUseTurn(runID: runID ?? "", turnID: sessionID),
      console: console,
      expiresAt: ContinuousClock.now.advanced(by: .seconds(60)), episodeID: UUID())
  }

  func permits(sessionID: String, lease: LockedUseLease?) async -> Bool {
    permitting = true
    if blockPermits { await withCheckedContinuation { permitsContinuation = $0 } }
    return !lapsed
  }
  func availability() async -> Bool { !lapsed }
  /// The lease ran out or the person came back: nothing is permitted under it any more.
  func lapse() { lapsed = true }
  func cleanupConfirmed(sessionID: String) async -> Bool { ended > 0 && !failEnd }
  func cleanupConsole(sessionID: String) async -> LockedUseConsoleSession? { console }
  func secureAfterServiceLoss(
    sessionID: String, expectedConsole: LockedUseConsoleSession
  ) async -> Bool {
    recoveries += 1
    return recoverySucceeds && expectedConsole == console
  }
  func refresh(idle: Bool) async -> Bool {
    idlePasses.append(idle)
    return true
  }

  func end(sessionID: String, lease: LockedUseLease) async throws {
    ending = true
    if blockEnd { await withCheckedContinuation { endContinuation = $0 } }
    ended += 1
    if failEnd { throw Failure.relock }
  }

  func waitUntilPreparing() async {
    while !preparing { await Task.yield() }
  }

  func releasePreparation() {
    preparation?.resume()
    preparation = nil
  }

  func waitUntilEnded() async {
    while ended == 0 { await Task.yield() }
  }

  func waitUntilEnding() async {
    while !ending { await Task.yield() }
  }

  func releaseEnd() {
    endContinuation?.resume()
    endContinuation = nil
  }

  func waitUntilPermitting() async {
    while !permitting { await Task.yield() }
  }

  func releasePermits() {
    permitsContinuation?.resume()
    permitsContinuation = nil
  }

  func endCount() -> Int { ended }
  func prepareCount() -> Int { preparations }
  func recoveryCount() -> Int { recoveries }
  func setRecoverySucceeds(_ value: Bool) { recoverySucceeds = value }
}

private struct SocketPair {
  let connection: IPCConnection
  let client: Int32

  init(id: Int) throws {
    var descriptors: [Int32] = [0, 0]
    guard socketpair(AF_UNIX, SOCK_STREAM, 0, &descriptors) == 0 else {
      throw POSIXError(.init(rawValue: errno) ?? .EIO)
    }
    connection = IPCConnection(
      id: id, fileDescriptor: descriptors[0], onFrame: { _, _ in }, onClose: { _ in })
    client = descriptors[1]
    connection.resume()
  }

  func close() {
    connection.close()
    Darwin.close(client)
  }
}

private func readFrame(_ descriptor: Int32) async throws -> Data {
  try await withCheckedThrowingContinuation { continuation in
    DispatchQueue.global().async {
      do {
        let header = try readExactly(descriptor, count: 4)
        let length = header.withUnsafeBytes { raw -> Int in
          let bytes = raw.bindMemory(to: UInt8.self)
          return (Int(bytes[0]) << 24) | (Int(bytes[1]) << 16) | (Int(bytes[2]) << 8)
            | Int(bytes[3])
        }
        continuation.resume(returning: try readExactly(descriptor, count: length))
      } catch {
        continuation.resume(throwing: error)
      }
    }
  }
}

private func readExactly(_ descriptor: Int32, count: Int) throws -> Data {
  var result = Data()
  var bytes = [UInt8](repeating: 0, count: count)
  while result.count < count {
    let readCount = bytes.withUnsafeMutableBytes { raw in
      Darwin.read(descriptor, raw.baseAddress, count - result.count)
    }
    if readCount < 0, errno == EINTR { continue }
    guard readCount > 0 else { throw POSIXError(.init(rawValue: errno) ?? .ECONNRESET) }
    result.append(bytes, count: readCount)
  }
  return result
}

private func frameIsReady(_ descriptor: Int32) -> Bool {
  var byte: UInt8 = 0
  return Darwin.recv(descriptor, &byte, 1, MSG_PEEK | MSG_DONTWAIT) > 0
}
