import Foundation
import XCTest

@testable import LockedUseCore

final class LockedUseCoordinatorTests: XCTestCase {
  func testRequiresOptInServiceAndMatchingLockedConsole() async throws {
    let fixture = Fixture()
    await expect(.disabled) { _ = try await fixture.begin() }
    await fixture.coordinator.setPolicy(.enabled)
    await expect(.serviceUnavailable) { _ = try await fixture.begin() }
    await fixture.coordinator.setServiceAvailable(true)
    await expect(.consoleUnavailable) { _ = try await fixture.begin() }
    await fixture.coordinator.consoleLocked(fixture.session)
    await expect(.consoleUnavailable) {
      _ = try await fixture.coordinator.beginTurn(fixture.scope, in: fixture.otherSession)
    }
    let calls = await fixture.guardian.calls
    XCTAssertTrue(calls.isEmpty)
  }

  func testCoordinatorRestartWhileLockedRequiresVerifiedManualUnlockOfThatConsole() async throws {
    let fixture = Fixture()
    await fixture.coordinator.setPolicy(.enabled)
    await fixture.coordinator.setServiceAvailable(true)
    await fixture.coordinator.consoleLocked(fixture.session)
    await expect(.suppressed(.manualUnlockRequired)) { _ = try await fixture.begin() }

    await fixture.coordinator.consoleUnlockedByPerson(in: fixture.otherSession)
    await fixture.coordinator.consoleLocked(fixture.session)
    await expect(.suppressed(.manualUnlockRequired)) { _ = try await fixture.begin() }

    await fixture.coordinator.consoleUnlockedByPerson(in: fixture.session)
    await fixture.coordinator.consoleLocked(fixture.session)
    let lease = try await fixture.begin()
    try await fixture.coordinator.endTurn(lease)
  }

  func testGuardianReadyBeforeAuthorizationAndTurnEndRelocks() async throws {
    let fixture = Fixture()
    await fixture.enable()
    let lease = try await fixture.begin()
    XCTAssertEqual(lease.turn, fixture.scope)
    XCTAssertEqual(lease.console, fixture.session)
    await fixture.assertStatus(.ready)
    await fixture.assertPermitsUse(lease, false)

    let attempt = try await fixture.coordinator.issueAuthorization(for: lease)
    await fixture.assertStatus(.authorizing)
    await expect(.invalidLease) { _ = try await fixture.coordinator.issueAuthorization(for: lease) }
    await fixture.assertConsumption(attempt, true)
    await fixture.assertPermitsUse(lease, false)

    try await fixture.coordinator.finishAuthorization(attempt, outcome: .unlockConfirmed)
    await fixture.assertStatus(.active)
    await fixture.assertPermitsUse(lease, true)
    XCTAssertTrue(fixture.coordinator.authorityFence.permits(lease))
    await fixture.assertConsumption(attempt, false)

    try await fixture.coordinator.endTurn(lease)
    try await fixture.coordinator.endTurn(lease)
    await fixture.assertPermitsUse(lease, false)
    XCTAssertFalse(fixture.coordinator.authorityFence.permits(lease))
    await fixture.assertStatus(.idle, remaining: 3)
    let calls = await fixture.guardian.calls
    XCTAssertEqual(calls, [.guardianStart(lease), .relock(lease)])
  }

  func testExclusiveLeaseDuringStartupAndConcurrentCleanup() async throws {
    let startGate = Gate()
    let relockGate = Gate()
    let fixture = Fixture(startGate: startGate, relockGate: relockGate)
    await fixture.enable()
    let beginning = Task { try await fixture.begin() }
    await fixture.guardian.startCalled.wait()
    await fixture.assertStatus(.startingGuardian, remaining: 3)
    await expect(.busy) { _ = try await fixture.beginAnotherTurn() }
    let calls = await fixture.guardian.calls
    guard case .guardianStart(let startingLease)? = calls.first else {
      return XCTFail("Missing startup")
    }
    await expect(.invalidLease) {
      _ = try await fixture.coordinator.issueAuthorization(for: startingLease)
    }

    await startGate.open()
    let lease = try await beginning.value
    let firstEnd = Task { try await fixture.coordinator.endTurn(lease) }
    await fixture.guardian.relockCalled.wait()
    let secondEnd = Task { try await fixture.coordinator.endTurn(lease) }
    await fixture.assertStatus(.relocking)
    await expect(.busy) { _ = try await fixture.beginAnotherTurn() }
    await relockGate.open()
    try await firstEnd.value
    try await secondEnd.value
    let completedCalls = await fixture.guardian.calls
    XCTAssertEqual(completedCalls, [.guardianStart(lease), .relock(lease)])
  }

  func testOnlyMatchingConsoleLeaseAndAttemptCanConsumeAndOnlyOneWins() async throws {
    let fixture = Fixture()
    await fixture.enable()
    let lease = try await fixture.begin()
    let attempt = try await fixture.coordinator.issueAuthorization(for: lease)
    await fixture.assertConsumption(attempt, false, id: UUID())
    await fixture.assertConsumption(attempt, false, leaseID: UUID())
    await fixture.assertConsumption(attempt, false, console: fixture.otherSession)
    let reusedUser = LockedUseConsoleSession(userID: fixture.session.userID, loginID: 99)
    await fixture.assertConsumption(attempt, false, console: reusedUser)

    let winners = await withTaskGroup(of: Bool.self, returning: Int.self) { group in
      for _ in 0..<20 {
        group.addTask { await fixture.consume(attempt) }
      }
      var count = 0
      for await result in group where result { count += 1 }
      return count
    }
    XCTAssertEqual(winners, 1)
    try await fixture.coordinator.endTurn(lease)
  }

  func testStaleAuthorizationAndLeaseCannotAffectAnotherTurn() async throws {
    let fixture = Fixture()
    await fixture.enable()
    let first = try await fixture.begin()
    let old = try await fixture.coordinator.issueAuthorization(for: first)
    try await fixture.coordinator.finishAuthorization(old, outcome: .failed)

    let second = try await fixture.beginAnotherTurn()
    let current = try await fixture.coordinator.issueAuthorization(for: second)
    try await fixture.coordinator.endTurn(first)
    await fixture.guardian.signal(.lost, for: first)
    await fixture.assertStatus(.authorizing, remaining: 2)
    await fixture.assertConsumption(old, false)
    await expect(.invalidAttempt) {
      try await fixture.coordinator.finishAuthorization(old, outcome: .unlockConfirmed)
    }
    await fixture.assertConsumption(current, true)
    try await fixture.coordinator.finishAuthorization(current, outcome: .unlockConfirmed)
    try await fixture.coordinator.endTurn(second)
  }

  func testUnconsumedConfirmationRelocksAndSuppressesEpisode() async throws {
    let fixture = Fixture()
    await fixture.enable()
    let lease = try await fixture.begin()
    let attempt = try await fixture.coordinator.issueAuthorization(for: lease)
    await expect(.invalidAttempt) {
      try await fixture.coordinator.finishAuthorization(attempt, outcome: .unlockConfirmed)
    }
    await fixture.assertStatus(.idle, suppression: .unverifiedUnlock, remaining: 2)
    await fixture.assertPermitsUse(lease, false)
    await fixture.assertConsumption(attempt, false)
  }

  func testConsumptionAtExpiryIsRejectedBeforeTimerRuns() async throws {
    let fixture = Fixture()
    await fixture.enable()
    let lease = try await fixture.begin()
    let attempt = try await fixture.coordinator.issueAuthorization(for: lease)
    fixture.time.advance(by: LockedUsePolicy.authorizationLifetime)
    await fixture.assertConsumption(attempt, false)
    try await fixture.coordinator.endTurn(lease)
    await fixture.assertStatus(.idle, remaining: 2)
  }

  func testConsumptionJustBeforeExpiryCannotConfirmAtDeadline() async throws {
    let fixture = Fixture()
    await fixture.enable()
    let lease = try await fixture.begin()
    let attempt = try await fixture.coordinator.issueAuthorization(for: lease)
    fixture.time.advance(by: LockedUsePolicy.authorizationLifetime - .nanoseconds(1))
    await fixture.assertConsumption(attempt, true)
    fixture.time.advance(by: .nanoseconds(1))
    await expect(.invalidAttempt) {
      try await fixture.coordinator.finishAuthorization(attempt, outcome: .unlockConfirmed)
    }
    await fixture.assertStatus(.idle, remaining: 2)
    await fixture.assertPermitsUse(lease, false)
  }

  func testExpiryRelocksWithoutAnyFurtherAuthorizationRequests() async throws {
    let timer = Gate()
    let relockGate = Gate()
    let fixture = Fixture(relockGate: relockGate, timer: timer)
    await fixture.enable()
    let lease = try await fixture.begin()
    let attempt = try await fixture.coordinator.issueAuthorization(for: lease)
    await fixture.assertConsumption(attempt, true)
    fixture.time.advance(by: LockedUsePolicy.authorizationLifetime)
    await timer.open()
    await fixture.guardian.relockCalled.wait()
    await fixture.assertStatus(.relocking, remaining: 2)
    await fixture.assertConsumption(attempt, false)
    await relockGate.open()
    try await fixture.coordinator.endTurn(lease)
  }

  func testActiveLeaseExpiresAndRelocksWithoutTurnEnd() async throws {
    let timer = Gate()
    let relockGate = Gate()
    let fixture = Fixture(relockGate: relockGate, timer: timer)
    await fixture.enable()
    let lease = try await fixture.activate()
    fixture.time.advance(by: LockedUsePolicy.activeLeaseLifetime)
    XCTAssertFalse(
      fixture.coordinator.authorityFence.permits(lease),
      "The synchronous delivery fence must enforce expiry before its actor timer runs.")
    await timer.open()
    await fixture.guardian.relockCalled.wait()
    await fixture.assertStatus(.relocking, remaining: 3)
    await fixture.assertPermitsUse(lease, false)
    await relockGate.open()
    try await fixture.coordinator.endTurn(lease)
  }

  func testSuccessfulTurnsNeitherSpendNorResetFailedAttemptBudget() async throws {
    let fixture = Fixture()
    await fixture.enable()
    let first = try await fixture.begin()
    let attempt = try await fixture.coordinator.issueAuthorization(for: first)
    try await fixture.coordinator.finishAuthorization(attempt, outcome: .failed)
    for _ in 0...LockedUsePolicy.maxAttemptsPerLockedEpisode {
      let lease = try await fixture.activate()
      try await fixture.coordinator.endTurn(lease)
      await fixture.coordinator.consoleLocked(fixture.session)
      await fixture.assertStatus(.idle, remaining: 2)
    }
  }

  func testEpisodeBudgetCountsAbandonedAttemptsAndSurvivesRelockAndPolicyToggle() async throws {
    let fixture = Fixture()
    await fixture.enable()
    for _ in 0..<LockedUsePolicy.maxAttemptsPerLockedEpisode {
      let lease = try await fixture.begin()
      _ = try await fixture.coordinator.issueAuthorization(for: lease)
      try await fixture.coordinator.endTurn(lease)
      await fixture.coordinator.consoleLocked(fixture.session)
    }
    await fixture.coordinator.setPolicy(.disabled)
    await fixture.coordinator.setPolicy(.enabled)
    await fixture.assertStatus(.idle, remaining: 0)
    await expect(.attemptLimitReached) { _ = try await fixture.beginAnotherTurn() }

    await fixture.coordinator.consoleUnlockedByPerson(in: fixture.session)
    await expect(.consoleUnavailable) { _ = try await fixture.begin() }
    await fixture.coordinator.consoleLocked(fixture.session)
    await fixture.assertStatus(.idle, remaining: 3)
    let renewed = try await fixture.begin()
    try await fixture.coordinator.endTurn(renewed)
  }

  func testPhysicalInputDuringStartupFencesLeaseThenCleansUp() async throws {
    let gate = Gate()
    let fixture = Fixture(startGate: gate)
    await fixture.enable()
    let task = Task { try await fixture.begin() }
    await fixture.guardian.startCalled.wait()
    await fixture.guardian.signal(.physicalInput)
    await fixture.assertStatus(.relocking, suppression: .physicalInput, remaining: 3)
    let beforeStartupSettles = await fixture.guardian.calls
    XCTAssertEqual(beforeStartupSettles.count, 1)
    await gate.open()
    await expect(.interrupted) { _ = try await task.value }
    await fixture.assertStatus(.idle, suppression: .physicalInput, remaining: 3)
    await expect(.suppressed(.physicalInput)) { _ = try await fixture.begin() }
  }

  func testPhysicalInputRevokesConsumedAndActiveLeasesAndPersistsUntilManualUnlock() async throws {
    for confirm in [false, true] {
      let fixture = Fixture(relockGate: Gate())
      await fixture.enable()
      let lease = try await fixture.begin()
      let attempt = try await fixture.coordinator.issueAuthorization(for: lease)
      await fixture.assertConsumption(attempt, true)
      if confirm {
        try await fixture.coordinator.finishAuthorization(attempt, outcome: .unlockConfirmed)
        XCTAssertTrue(fixture.coordinator.authorityFence.permits(lease))
      }

      await fixture.coordinator.physicalInput(in: fixture.otherSession)
      await fixture.assertStatus(confirm ? .active : .authorizing)
      await fixture.guardian.signal(.physicalInput, for: lease)
      await fixture.assertStatus(.relocking, suppression: .physicalInput)
      XCTAssertFalse(fixture.coordinator.authorityFence.permits(lease))
      await fixture.assertConsumption(attempt, false)
      await fixture.assertPermitsUse(lease, false)
      await expect(.invalidAttempt) {
        try await fixture.coordinator.finishAuthorization(attempt, outcome: .unlockConfirmed)
      }
      await fixture.guardian.releaseRelock()
      try await fixture.coordinator.endTurn(lease)
      await fixture.coordinator.consoleLocked(fixture.session)
      await expect(.suppressed(.physicalInput)) { _ = try await fixture.beginAnotherTurn() }

      await fixture.coordinator.consoleUnlockedByPerson(in: fixture.session)
      await fixture.coordinator.consoleLocked(fixture.session)
      let next = try await fixture.begin()
      try await fixture.coordinator.endTurn(next)
    }
  }

  func testPhysicalInputBeforeAnyLeaseSuppressesTheEpisode() async throws {
    let fixture = Fixture()
    await fixture.enable()
    await fixture.coordinator.physicalInput(in: fixture.session)
    await expect(.suppressed(.physicalInput)) { _ = try await fixture.begin() }
    let calls = await fixture.guardian.calls
    XCTAssertTrue(calls.isEmpty)
  }

  func testGuardianAndServiceLossRelockAndLatchFirstSuppression() async throws {
    for guardianLostFirst in [false, true] {
      let fixture = Fixture(relockGate: Gate())
      await fixture.enable()
      let lease = try await fixture.activate()
      if guardianLostFirst {
        await fixture.guardian.signal(.lost, for: lease)
        await fixture.coordinator.setServiceAvailable(false)
      } else {
        await fixture.coordinator.setServiceAvailable(false)
        await fixture.guardian.signal(.lost, for: lease)
      }

      let reason: LockedUseStatus.Suppression = guardianLostFirst ? .guardianLost : .serviceLost
      await fixture.assertPermitsUse(lease, false)
      await fixture.assertStatus(.relocking, suppression: reason)
      await fixture.guardian.releaseRelock()
      try await fixture.coordinator.endTurn(lease)
      await expect(.serviceUnavailable) { _ = try await fixture.begin() }
      await fixture.coordinator.setServiceAvailable(true)
      await fixture.coordinator.consoleLocked(fixture.session)
      await expect(.suppressed(reason)) { _ = try await fixture.begin() }
    }
  }

  func testDisablingPolicyRevokesAnOutstandingAttempt() async throws {
    let fixture = Fixture(relockGate: Gate())
    await fixture.enable()
    let lease = try await fixture.begin()
    let attempt = try await fixture.coordinator.issueAuthorization(for: lease)
    await fixture.coordinator.setPolicy(.disabled)
    await fixture.assertConsumption(attempt, false)
    await fixture.assertStatus(.relocking, remaining: 2)
    await fixture.guardian.releaseRelock()
    try await fixture.coordinator.endTurn(lease)
    await expect(.disabled) { _ = try await fixture.begin() }
  }

  func testConsoleChangeOrUnexpectedRelockRevokesActiveUse() async throws {
    for consoleChanged in [false, true] {
      let fixture = Fixture()
      await fixture.enable()
      let lease = try await fixture.activate()
      await fixture.coordinator.consoleLocked(
        consoleChanged ? fixture.otherSession : fixture.session)
      await fixture.assertPermitsUse(lease, false)
      try await fixture.coordinator.endTurn(lease)
      if consoleChanged {
        await expect(.consoleUnavailable) { _ = try await fixture.begin() }
        await fixture.coordinator.consoleLocked(fixture.session)
        await expect(.suppressed(.consoleUnavailable)) { _ = try await fixture.begin() }
      } else {
        await expect(.suppressed(.consoleRelocked)) { _ = try await fixture.begin() }
      }
    }
  }

  func testRelockDuringAuthorizationRejectsLateConfirmation() async throws {
    let fixture = Fixture()
    await fixture.enable()
    let lease = try await fixture.begin()
    let attempt = try await fixture.coordinator.issueAuthorization(for: lease)
    await fixture.assertConsumption(attempt, true)
    await fixture.coordinator.consoleLocked(fixture.session)
    await expect(.invalidAttempt) {
      try await fixture.coordinator.finishAuthorization(attempt, outcome: .unlockConfirmed)
    }
    try await fixture.coordinator.endTurn(lease)
    await fixture.assertStatus(.idle, suppression: .consoleRelocked)
  }

  func testStartupFailureStillRelocksAndConsumesNoAttempts() async throws {
    let fixture = Fixture(failStart: true)
    await fixture.enable()
    await expect(.guardianStartFailed) { _ = try await fixture.begin() }
    await fixture.assertStatus(.idle, suppression: .guardianLost, remaining: 3)
    let calls = await fixture.guardian.calls
    guard case .guardianStart(let lease)? = calls.first else {
      return XCTFail("Missing startup")
    }
    XCTAssertEqual(calls, [.guardianStart(lease), .relock(lease)])
  }

  func testPartialStartupAndFailedCleanupKeepLeaseReservedAcrossEpisodes() async throws {
    let fixture = Fixture(failStart: true, relockFailures: 1)
    await fixture.enable()
    await expect(.relockFailed) { _ = try await fixture.begin() }
    await fixture.assertStatus(.relockFailed, suppression: .guardianLost, remaining: 3)

    await fixture.coordinator.consoleUnlockedByPerson(in: fixture.session)
    await fixture.coordinator.consoleLocked(fixture.session)
    await expect(.relockFailed) { _ = try await fixture.beginAnotherTurn() }
    try await fixture.coordinator.retryRelock()
    await fixture.assertStatus(.idle, remaining: 3)
  }

  func testRelockFailureFencesNextTurnUntilExplicitCleanupRetry() async throws {
    let fixture = Fixture(relockFailures: 2)
    await fixture.enable()
    let lease = try await fixture.activate()
    await expect(.relockFailed) { try await fixture.coordinator.endTurn(lease) }
    await fixture.assertStatus(.relockFailed, suppression: .relockFailed)
    await fixture.assertPermitsUse(lease, false)
    await expect(.relockFailed) { _ = try await fixture.beginAnotherTurn() }
    await expect(.relockFailed) { try await fixture.coordinator.retryRelock() }
    try await fixture.coordinator.retryRelock()
    await fixture.assertStatus(.idle, suppression: .relockFailed)
    await expect(.suppressed(.relockFailed)) { _ = try await fixture.beginAnotherTurn() }
    let calls = await fixture.guardian.calls
    XCTAssertEqual(
      calls, [.guardianStart(lease), .relock(lease), .relock(lease), .relock(lease)])
  }

  func testCancellingStartupRelocksEvenIfGuardianReturnsSuccess() async throws {
    let gate = Gate()
    let fixture = Fixture(startGate: gate)
    await fixture.enable()
    let task = Task { try await fixture.begin() }
    await fixture.guardian.startCalled.wait()
    task.cancel()
    await gate.open()
    do {
      _ = try await task.value
      XCTFail("Cancelled startup returned a lease")
    } catch is CancellationError {
      await fixture.assertStatus(.idle, remaining: 3)
    }
    let calls = await fixture.guardian.calls
    guard case .guardianStart(let lease)? = calls.first else {
      return XCTFail("Missing startup")
    }
    XCTAssertEqual(calls, [.guardianStart(lease), .relock(lease)])
  }

  private func expect(
    _ error: LockedUseError, file: StaticString = #filePath, line: UInt = #line,
    _ work: () async throws -> Void
  ) async {
    do {
      try await work()
      XCTFail("Expected \(error)", file: file, line: line)
    } catch let actual {
      XCTAssertEqual(actual as? LockedUseError, error, file: file, line: line)
    }
  }
}

private struct Fixture: Sendable {
  let scope = LockedUseTurn(runID: "run", turnID: "turn")
  let session = LockedUseConsoleSession(userID: 501, loginID: 41)
  let otherSession = LockedUseConsoleSession(userID: 502, loginID: 42)
  let guardian: FakeGuardian
  let time: TestTime
  let coordinator: LockedUseCoordinator

  init(
    startGate: Gate? = nil, relockGate: Gate? = nil, timer: Gate? = nil,
    failStart: Bool = false, relockFailures: Int = 0
  ) {
    guardian = FakeGuardian(
      startGate: startGate, relockGate: relockGate,
      failStart: failStart, relockFailures: relockFailures)
    time = TestTime(timer: timer)
    coordinator = LockedUseCoordinator(guardian: guardian, time: time.source)
  }

  func enable() async {
    await coordinator.setPolicy(.enabled)
    await coordinator.setServiceAvailable(true)
    await coordinator.consoleUnlockedByPerson(in: session)
    await coordinator.consoleLocked(session)
  }

  func begin() async throws -> LockedUseLease {
    try await coordinator.beginTurn(scope, in: session)
  }

  func beginAnotherTurn() async throws -> LockedUseLease {
    try await coordinator.beginTurn(LockedUseTurn(runID: "other-run", turnID: "next"), in: session)
  }

  func activate() async throws -> LockedUseLease {
    let lease = try await begin()
    let attempt = try await coordinator.issueAuthorization(for: lease)
    await assertConsumption(attempt, true)
    try await coordinator.finishAuthorization(attempt, outcome: .unlockConfirmed)
    return lease
  }

  func consume(
    _ attempt: LockedUseAuthorizationAttempt, id: UUID? = nil,
    leaseID: UUID? = nil, console: LockedUseConsoleSession? = nil
  ) async -> Bool {
    await coordinator.consumeAuthorization(
      id: id ?? attempt.id, leaseID: leaseID ?? attempt.lease.id, console: console ?? session)
  }

  func assertConsumption(
    _ attempt: LockedUseAuthorizationAttempt, _ expected: Bool, id: UUID? = nil,
    leaseID: UUID? = nil, console: LockedUseConsoleSession? = nil,
    file: StaticString = #filePath, line: UInt = #line
  ) async {
    let actual = await consume(attempt, id: id, leaseID: leaseID, console: console)
    XCTAssertEqual(actual, expected, file: file, line: line)
  }

  func assertPermitsUse(
    _ lease: LockedUseLease, _ expected: Bool,
    file: StaticString = #filePath, line: UInt = #line
  ) async {
    let actual = await coordinator.permitsUse(for: lease)
    XCTAssertEqual(actual, expected, file: file, line: line)
  }

  func assertStatus(
    _ phase: LockedUseStatus.Phase, suppression: LockedUseStatus.Suppression? = nil,
    remaining: Int? = nil, file: StaticString = #filePath, line: UInt = #line
  ) async {
    let status = await coordinator.status
    XCTAssertEqual(status.phase, phase, file: file, line: line)
    XCTAssertEqual(status.suppression, suppression, file: file, line: line)
    if let remaining { XCTAssertEqual(status.remainingAttempts, remaining, file: file, line: line) }
  }
}

private actor FakeGuardian: LockedUseGuardian {
  enum Call: Equatable {
    case guardianStart(LockedUseLease)
    case relock(LockedUseLease)
  }

  private enum Failure: Error { case simulated }
  private(set) var calls: [Call] = []
  let startCalled = Gate()
  let relockCalled = Gate()
  private let startGate: Gate?
  private let relockGate: Gate?
  private let failStart: Bool
  private var relockFailures: Int
  private var handlers: [UUID: @Sendable (LockedUseGuardianInterruption) async -> Void] = [:]
  private var lastLease: LockedUseLease?

  init(startGate: Gate?, relockGate: Gate?, failStart: Bool, relockFailures: Int) {
    self.startGate = startGate
    self.relockGate = relockGate
    self.failStart = failStart
    self.relockFailures = relockFailures
  }

  func start(
    _ lease: LockedUseLease,
    onInterruption: @escaping @Sendable (LockedUseGuardianInterruption) async -> Void
  ) async throws {
    calls.append(.guardianStart(lease))
    lastLease = lease
    handlers[lease.id] = onInterruption
    await startCalled.open()
    await startGate?.wait()
    if failStart { throw Failure.simulated }
  }

  func relockAndRelease(_ lease: LockedUseLease) async throws {
    calls.append(.relock(lease))
    await relockCalled.open()
    await relockGate?.wait()
    if relockFailures > 0 {
      relockFailures -= 1
      throw Failure.simulated
    }
  }

  func signal(_ event: LockedUseGuardianInterruption, for lease: LockedUseLease? = nil) async {
    guard let lease = lease ?? lastLease else { return }
    await handlers[lease.id]?(event)
  }

  func releaseRelock() async { await relockGate?.open() }
}

private actor Gate {
  private var isOpen = false
  private var waiters: [CheckedContinuation<Void, Never>] = []

  func wait() async {
    guard !isOpen else { return }
    await withCheckedContinuation { waiters.append($0) }
  }

  func open() {
    isOpen = true
    for waiter in waiters { waiter.resume() }
    waiters.removeAll()
  }
}

private final class TestTime: @unchecked Sendable {
  private let lock = NSLock()
  private var now = ContinuousClock.now
  private let timer: Gate?

  init(timer: Gate?) { self.timer = timer }

  var source: LockedUseCoordinator.TimeSource {
    .init(
      now: { self.lock.withLock { self.now } },
      sleepUntil: { [timer] _ in
        if let timer { await timer.wait() } else { try await Task.sleep(for: .seconds(3600)) }
      })
  }

  func advance(by duration: Duration) {
    lock.withLock { now = now.advanced(by: duration) }
  }
}
