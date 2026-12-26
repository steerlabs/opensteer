import Foundation
import XCTest

@testable import ComputerUseCore
@testable import LockedUseCore

final class LockedUseCheckTests: XCTestCase {
  func testAPassChecksOnceAndFollowsWhatItFound() async throws {
    let fixture = Fixture()
    for (pass, signed) in [true, true, false, false, true].enumerated() {
      fixture.qualification.signed = signed
      let available = await fixture.runtime.refresh()
      XCTAssertEqual(available, signed)
      let status = await fixture.coordinator.status
      XCTAssertEqual(status.serviceAvailable, signed)
      XCTAssertEqual(fixture.qualification.checks, pass + 1)
    }
  }

  func testAnOpenIsRefusedOnceTrustEnded() async throws {
    let fixture = Fixture()
    fixture.console.set(.locked(fixture.session))
    let ready = await fixture.runtime.refresh()
    XCTAssertTrue(ready)
    fixture.qualification.signed = false
    do {
      _ = try await fixture.openLease()
      XCTFail("Opened without a valid signature")
    } catch LockedUseRuntimeError.unavailable {}
    XCTAssertTrue(fixture.arming.armed.isEmpty)
    let status = await fixture.coordinator.status
    XCTAssertFalse(status.serviceAvailable)
  }

  @MainActor
  func testNothingOverrulesACheckThatFailsMeanwhile() async throws {
    guard #available(macOS 15, *) else { throw XCTSkip("Needs task executors") }
    let permits: @Sendable (Fixture) async -> Void = { fixture in
      let lease = LockedUseLease(
        id: UUID(), turn: LockedUseTurn(runID: "other", turnID: "other"), console: fixture.session,
        expiresAt: ContinuousClock.now.advanced(by: .seconds(60)), episodeID: UUID())
      _ = await fixture.runtime.permits(sessionID: "other", lease: lease)
    }
    let open: @Sendable (Fixture) async -> Bool = { (try? await $0.openLease()) != nil }

    var overruled = try await interrupt("a pass", by: permits) { _ in
    } operation: { await $0.runtime.refresh() }

    overruled += try await interrupt("an open", by: permits) { fixture in
      _ = await fixture.runtime.refresh()
      fixture.console.set(.locked(fixture.session))
    } operation: { await open($0) }

    // The service is off already, so the failure that comes last suppresses nothing by itself.
    overruled += try await interrupt("an open whose first check failed", by: permits) { fixture in
      fixture.console.set(.locked(fixture.session))
      fixture.qualification.refusesFirst = true
    } operation: { await open($0) }
    // Asserted once, here: XCTest loses some of the failures that are recorded between the steps.
    XCTAssertEqual(overruled, [])
  }

  /// Runs `operation` once for each moment it is suspended, and ends trust at that moment, where
  /// `interruption` finds out. Whichever of the two gets its turn first, the failure must win.
  /// Returns the moments at which it did not.
  @available(macOS 15, *)
  private func interrupt(
    _ name: String, by interruption: @escaping @Sendable (Fixture) async -> Void,
    prepare: (Fixture) async throws -> Void,
    operation: @escaping @Sendable (Fixture) async -> Bool
  ) async throws -> [String] {
    let alone = Fixture()
    try await prepare(alone)
    guard await operation(alone) else { return ["\(name) fails by itself"] }

    var overruled: [String] = []
    for priority in [TaskPriority.high, .medium] {
      var moment = 0
      while true {
        let fixture = Fixture()
        try await prepare(fixture)
        let steps = Steps(pausingAt: moment) {
          // From here on the coordinator revokes the lease itself.
          if fixture.guardian.started.current { return nil }
          let failures = fixture.qualification.failures
          fixture.qualification.signed = false
          let other = Task(priority: priority) { await interruption(fixture) }
          // It cannot run at all while its actor's next turn is the paused one.
          for _ in 0..<50 where fixture.qualification.failures == failures { usleep(1000) }
          usleep(2000)
          return .init(other: other, failed: fixture.qualification.failures > failures)
        }
        // Awaiting the task would raise it to this test's priority, and `.high` must overtake it.
        let answer = await withCheckedContinuation { answered in
          _ = Task(executorPreference: steps, priority: .medium) {
            answered.resume(returning: await operation(fixture))
          }
        }
        guard let pause = steps.pause else { break }
        await pause.other.value
        let status = await fixture.coordinator.status
        if status.serviceAvailable {
          overruled.append("\(name): service, \(priority) at \(moment)")
        }
        // The last step only hands over an answer that was given before.
        if answer, pause.failed, steps.count > moment + 1 {
          overruled.append("\(name): answer, \(priority) at \(moment)")
        }
        moment += 1
      }
      if moment <= 6 { overruled.append("\(name) was hardly interrupted") }
    }
    return overruled
  }

  func testEveryOperationOfALeaseChecksAgain() async throws {
    let fixture = Fixture()
    _ = await fixture.runtime.refresh()
    fixture.console.set(.locked(fixture.session))
    let opened = try await fixture.openLease()
    let lease = try XCTUnwrap(opened)
    let checks = fixture.qualification.checks
    for operation in 1...5 {
      let permitted = await fixture.runtime.permits(sessionID: "session", lease: lease)
      XCTAssertTrue(permitted)
      XCTAssertEqual(fixture.qualification.checks, checks + operation)
    }
    fixture.qualification.signed = false
    let permitted = await fixture.runtime.permits(sessionID: "session", lease: lease)
    XCTAssertFalse(permitted)
  }

  /// A pass can wait many seconds for a relock. What it checked before that is no answer after it.
  func testAPassNeverRestoresTheServiceAfterACheckFailedMeanwhile() async throws {
    let fixture = Fixture()
    _ = await fixture.runtime.refresh()
    fixture.console.set(.locked(fixture.session))
    let opened = try await fixture.openLease()
    let lease = try XCTUnwrap(opened)
    await fixture.guardian.fail(times: 1)
    do {
      try await fixture.runtime.end(sessionID: "session", lease: lease)
      XCTFail("The relock did not fail")
    } catch {}

    await fixture.guardian.block()
    async let pass = fixture.runtime.refresh()
    await fixture.guardian.waitUntilBlocked()
    fixture.qualification.signed = false
    let permitted = await fixture.runtime.permits(sessionID: "session", lease: lease)
    XCTAssertFalse(permitted)
    await fixture.guardian.unblock()
    let available = await pass
    XCTAssertFalse(available)
    let status = await fixture.coordinator.status
    XCTAssertFalse(status.serviceAvailable)
  }
}

private struct Fixture {
  let session = LockedUseConsoleSession(userID: 501, loginID: 7)
  let qualification = FakeQualification()
  let console: FakeConsole
  let arming: FakeArming
  let coordinator: LockedUseCoordinator
  let guardian = TestGuardian()
  let runtime: LockedUseRuntime

  init() {
    console = FakeConsole(.unlocked(session))
    coordinator = LockedUseCoordinator(guardian: guardian)
    arming = FakeArming(coordinator: coordinator, console: console)
    runtime = LockedUseRuntime(
      qualification: qualification, console: console, coordinator: coordinator, server: arming,
      unlockTrigger: FakeTrigger(), requestRecoveryLock: {})
  }

  func openLease() async throws -> LockedUseLease? {
    try await runtime.prepareIfLocked(
      runID: "run", sessionID: "session", negotiated: true, gate: LockedUsePreparationGate())
  }
}

private final class FakeQualification: LockedUseQualifying, @unchecked Sendable {
  private let state = Locked((signed: true, refusesFirst: false, checks: 0, failures: 0))
  var signed: Bool {
    get { state.current.signed }
    set { state.withLock { $0.signed = newValue } }
  }
  var refusesFirst: Bool {
    get { state.current.refusesFirst }
    set { state.withLock { $0.refusesFirst = newValue } }
  }
  var checks: Int { state.current.checks }
  var failures: Int { state.current.failures }

  func isCurrent() -> Bool {
    state.withLock {
      $0.checks += 1
      let passed = $0.signed && !($0.refusesFirst && $0.checks == 1)
      if !passed { $0.failures += 1 }
      return passed
    }
  }
}

/// Runs a task one step at a time, so that something else can happen between any two of them.
@available(macOS 15, *)
private final class Steps: TaskExecutor {
  struct Pause {
    let other: Task<Void, Never>
    let failed: Bool
  }
  private let queue = DispatchQueue(label: "com.opensteer.locked-use.steps")
  private let state = Locked((count: 0, pause: Pause?.none))
  private let moment: Int
  private let interrupt: @Sendable () -> Pause?
  var count: Int { state.current.count }
  var pause: Pause? { state.current.pause }

  init(pausingAt moment: Int, _ interrupt: @escaping @Sendable () -> Pause?) {
    self.moment = moment
    self.interrupt = interrupt
  }

  func enqueue(_ job: UnownedJob) {
    queue.async { [self] in
      if count == moment {
        let pause = interrupt()
        state.withLock { $0.pause = pause }
      }
      state.withLock { $0.count += 1 }
      job.runSynchronously(on: asUnownedTaskExecutor())
    }
  }
}

private final class FakeConsole: LockedUseConsoleObserving {
  private let state: Locked<LockedUseConsoleState>
  init(_ initial: LockedUseConsoleState) { state = Locked(initial) }
  func set(_ next: LockedUseConsoleState) { state.withLock { $0 = next } }
  func snapshot() -> LockedUseConsoleState { state.current }
}

/// macOS asking for the armed attempt, and unlocking once it is allowed.
private final class FakeArming: LockedUseAuthorizationArming {
  private let attempts = Locked<[LockedUseAuthorizationAttempt]>([])
  private let coordinator: LockedUseCoordinator
  private let console: FakeConsole
  var armed: [LockedUseAuthorizationAttempt] { attempts.current }
  init(coordinator: LockedUseCoordinator, console: FakeConsole) {
    self.coordinator = coordinator
    self.console = console
  }
  func arm(_ attempt: LockedUseAuthorizationAttempt) {
    attempts.withLock { $0.append(attempt) }
    Task {
      if await coordinator.consumeAuthorization(
        id: attempt.id, leaseID: attempt.lease.id, console: attempt.lease.console)
      {
        console.set(.unlocked(attempt.lease.console))
      }
    }
  }
  func disarm(_: LockedUseAuthorizationAttempt?) {}
}

private struct FakeTrigger: LockedUseUnlockTriggering {
  func acquireDisplayAwakeAssertion() -> LockedUseDisplayAwakeAssertion? { nil }
  func preparePasswordField(
    expectedConsole _: LockedUseConsoleSession, console _: any LockedUseConsoleObserving,
    gate _: LockedUsePreparationGate
  ) async throws -> Bool { true }
  func submitReturn(
    expectedConsole _: LockedUseConsoleSession, console _: any LockedUseConsoleObserving,
    gate _: LockedUsePreparationGate, armAuthorization: @escaping @Sendable () throws -> Void
  ) async throws -> Bool {
    try armAuthorization()
    return true
  }
}

private actor TestGuardian: LockedUseGuardian {
  private enum Failure: Error { case relock }
  private var failures = 0
  private var blocks = false
  private var blocked: CheckedContinuation<Void, Never>?
  nonisolated let started = Locked(false)

  func fail(times: Int) { failures = times }
  func block() { blocks = true }
  func waitUntilBlocked() async { while blocked == nil { await Task.yield() } }
  func unblock() {
    blocks = false
    blocked?.resume()
    blocked = nil
  }

  func start(
    _: LockedUseLease,
    onInterruption _: @escaping @Sendable (LockedUseGuardianInterruption) async -> Void
  ) async throws { started.withLock { $0 = true } }
  func relockAndRelease(_: LockedUseLease) async throws {
    if blocks { await withCheckedContinuation { blocked = $0 } }
    if failures > 0 {
      failures -= 1
      throw Failure.relock
    }
  }
}
