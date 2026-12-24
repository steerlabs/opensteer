import Darwin
import Foundation
import XCTest

@testable import ComputerUseCore
@testable import LockedUseCore

final class LockedUseIdleCheckTests: XCTestCase {
  func testAnIdleHourVerifiesSignaturesFourTimesAndReadsTheRuleOnEveryPass() async throws {
    let fixture = try Fixture()
    for _ in 0..<720 {
      try await fixture.assertAvailable(true)
      fixture.clock.advance(by: .seconds(5))
    }
    XCTAssertEqual(fixture.qualification.fullChecks, 4)
    XCTAssertEqual(fixture.qualification.ruleReads, 716)
  }

  func testTrustThatEndsWithNoFileChangedIsNoticedWithinTheRecheckInterval() async throws {
    let fixture = try Fixture()
    try await fixture.assertAvailable(true)
    fixture.qualification.signed = false
    fixture.clock.advance(by: LockedUseRuntime.recheckInterval - .seconds(1))
    try await fixture.assertAvailable(true)
    fixture.clock.advance(by: .seconds(1))
    try await fixture.assertAvailable(false)
  }

  func testEveryLockIsVerifiedInFullOnce() async throws {
    let fixture = try Fixture()
    try await fixture.assertAvailable(true)
    for lock in 1...3 {
      fixture.console.set(.locked(fixture.session))
      for _ in 0..<5 { try await fixture.assertAvailable(true) }
      XCTAssertEqual(fixture.qualification.fullChecks, 1 + lock)
      fixture.console.set(.unlocked(fixture.session))
      for _ in 0..<5 { try await fixture.assertAvailable(true) }
      XCTAssertEqual(fixture.qualification.fullChecks, 1 + lock)
    }
    fixture.console.set(.locked(fixture.session))
    fixture.qualification.signed = false
    try await fixture.assertAvailable(false)
  }

  func testAChangedOrMissingBundleTurnsAvailabilityOffInTheNextPass() async throws {
    let fixture = try Fixture()
    try await fixture.assertAvailable(true)
    try fixture.rewriteUnnoticeably()
    fixture.qualification.signed = false
    try await fixture.assertAvailable(false)
    let checks = fixture.qualification.fullChecks
    try await fixture.assertAvailable(false)
    XCTAssertEqual(
      fixture.qualification.fullChecks, checks + 1, "A failure must be checked again on every pass")

    fixture.qualification.signed = true
    try await fixture.assertAvailable(true)
    try FileManager.default.removeItem(at: fixture.bundle)
    fixture.qualification.signed = false
    try await fixture.assertAvailable(false)
  }

  func testARewriteThatRestoresTheModificationTimeStillDiffers() throws {
    let fixture = try Fixture()
    let before = try XCTUnwrap(LockedUseBundleFiles(bundles: [fixture.bundle]))
    let (old, new) = try fixture.rewriteUnnoticeably()
    XCTAssertEqual(new.st_mtimespec.tv_sec, old.st_mtimespec.tv_sec)
    XCTAssertEqual(new.st_mtimespec.tv_nsec, old.st_mtimespec.tv_nsec)
    XCTAssertEqual(new.st_ino, old.st_ino)
    XCTAssertEqual(new.st_size, old.st_size)
    XCTAssertNotEqual(LockedUseBundleFiles(bundles: [fixture.bundle]), before)
  }

  func testAFileThatChangesDuringTheFullCheckIsVerifiedAgain() async throws {
    let fixture = try Fixture()
    fixture.qualification.duringCheck = { _ = try? fixture.rewriteUnnoticeably() }
    try await fixture.assertAvailable(true)
    fixture.qualification.duringCheck = {}
    fixture.qualification.signed = false
    try await fixture.assertAvailable(false)
  }

  func testBothSignedBundlesAreCompared() throws {
    let guardian = try Fixture()
    let plugin = try Fixture()
    var qualification = LockedUseQualification(
      guardianExecutable: guardian.bundle.appendingPathComponent("Contents/MacOS/plugin"),
      guardianRequirement: "", pluginRequirement: "", expectedPluginRevision: "")
    XCTAssertEqual(qualification.plugin, LockedUseQualification.pluginURL)
    qualification.plugin = plugin.bundle
    for (name, fixture) in [("guardian", guardian), ("plug-in", plugin)] {
      var before = try XCTUnwrap(qualification.files())
      try fixture.rewriteUnnoticeably()
      XCTAssertNotEqual(qualification.files(), before, name)
      before = try XCTUnwrap(qualification.files())
      try Data().write(to: fixture.bundle.appendingPathComponent("Contents/Info.plist"))
      XCTAssertNotEqual(qualification.files(), before, "\(name): only its executable is compared")
    }
    try FileManager.default.removeItem(at: guardian.bundle)
    XCTAssertNil(qualification.files())
  }

  func testARemovedAuthorizationRuleTurnsAvailabilityOffInTheNextPass() async throws {
    let fixture = try Fixture()
    try await fixture.assertAvailable(true)
    fixture.qualification.rule = false
    try await fixture.assertAvailable(false)
    fixture.qualification.rule = true
    try await fixture.assertAvailable(true)
    XCTAssertEqual(fixture.qualification.fullChecks, 1)
  }

  func testAnOpenVerifiesInFullAndItsFailureEndsTheIdleShortcut() async throws {
    let fixture = try Fixture()
    // A pass has seen the lock, so that only the open can find what ends next: trust, and no file.
    fixture.console.set(.locked(fixture.session))
    try await fixture.assertAvailable(true)
    fixture.qualification.signed = false
    do {
      _ = try await fixture.openLease()
      XCTFail("Opened without a valid signature")
    } catch LockedUseRuntimeError.unavailable {}
    XCTAssertTrue(fixture.arming.armed.isEmpty)
    try await fixture.assertAvailable(false)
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

    var overruled = try await interrupt("a pass", by: permits) { fixture in
      try await fixture.assertAvailable(true)
    } operation: { await $0.runtime.refresh(idle: false) }

    // An idle pass reads only the rule. Its failure counts as much as a full check's.
    let idlePass: @Sendable (Fixture) async -> Void = { _ = await $0.runtime.refresh(idle: true) }
    overruled += try await interrupt("an answer", by: idlePass) { fixture in
      try await fixture.assertAvailable(true)
    } operation: { await $0.runtime.availability() }

    overruled += try await interrupt("an open", by: permits) { fixture in
      try await fixture.assertAvailable(true)
      fixture.console.set(.locked(fixture.session))
    } operation: { await open($0) }

    // The service is off already, so the failure that comes last suppresses nothing by itself.
    overruled += try await interrupt("an open whose first check failed", by: permits) { fixture in
      fixture.console.set(.locked(fixture.session))
      let qualification = fixture.qualification
      qualification.signed = false
      qualification.duringCheck = {
        if qualification.fullChecks == 1, !qualification.ended { qualification.signed = true }
      }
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
    let alone = try Fixture()
    try await prepare(alone)
    guard await operation(alone) else { return ["\(name) fails by itself"] }

    var overruled: [String] = []
    for priority in [TaskPriority.high, .medium] {
      var moment = 0
      while true {
        let fixture = try Fixture()
        try await prepare(fixture)
        let steps = Steps(pausingAt: moment) {
          // From here on the coordinator revokes the lease itself.
          if fixture.guardian.started.current { return nil }
          let failures = fixture.qualification.failures
          fixture.qualification.ended = true
          let other = Task(priority: priority) { await interruption(fixture) }
          // It cannot run at all while its actor's next turn is the paused one.
          for _ in 0..<50 where fixture.qualification.failures == failures { usleep(1000) }
          usleep(2000)
          return .init(other: other, failed: fixture.qualification.failures > failures)
        }
        // Awaiting the task itself would raise it to this test's priority. `.high` must overtake it.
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

  func testALiveLeaseIsVerifiedInFullOnEveryOperationAndPass() async throws {
    let fixture = try Fixture()
    try await fixture.assertAvailable(true)
    fixture.console.set(.locked(fixture.session))
    let opened = try await fixture.openLease()
    let lease = try XCTUnwrap(opened)
    var checks = fixture.qualification.fullChecks
    XCTAssertGreaterThan(checks, 1)
    for _ in 0..<5 {
      let permitted = await fixture.runtime.permits(sessionID: "session", lease: lease)
      XCTAssertTrue(permitted)
      checks += 1
      XCTAssertEqual(fixture.qualification.fullChecks, checks)
    }
    // Even a pass that believes the helper idle: the reservation decides.
    _ = await fixture.runtime.refresh(idle: true)
    XCTAssertEqual(fixture.qualification.fullChecks, checks + 1)

    fixture.qualification.signed = false
    let permitted = await fixture.runtime.permits(sessionID: "session", lease: lease)
    XCTAssertFalse(permitted)
  }

  /// A pass can wait many seconds for a relock. What it checked before that is no answer after it.
  func testAPassNeverRestoresTheServiceAfterACheckFailedMeanwhile() async throws {
    let fixture = try Fixture()
    try await fixture.assertAvailable(true)
    fixture.console.set(.locked(fixture.session))
    let opened = try await fixture.openLease()
    let lease = try XCTUnwrap(opened)
    await fixture.guardian.fail(times: 1)
    do {
      try await fixture.runtime.end(sessionID: "session", lease: lease)
      XCTFail("The relock did not fail")
    } catch {}

    await fixture.guardian.block()
    async let pass = fixture.runtime.refresh(idle: false)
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

  func testAPassWithASessionVerifiesInFullOnce() async throws {
    let fixture = try Fixture()
    for pass in 1...3 {
      _ = await fixture.runtime.refresh(idle: false)
      XCTAssertEqual(fixture.qualification.fullChecks, pass)
    }
  }

  func testBundleFilesChangeWithEveryFile() throws {
    let fixture = try Fixture()
    let manager = FileManager.default
    let executable = fixture.bundle.appendingPathComponent("Contents/MacOS/plugin")
    var last = try XCTUnwrap(LockedUseBundleFiles(bundles: [fixture.bundle]))
    XCTAssertEqual(last, LockedUseBundleFiles(bundles: [fixture.bundle]))
    func assertChanged(_ what: String, _ change: () throws -> Void) throws {
      try change()
      let next = try XCTUnwrap(LockedUseBundleFiles(bundles: [fixture.bundle]))
      XCTAssertNotEqual(next, last, what)
      last = next
    }
    try assertChanged("replaced by a rename") {
      let staged = fixture.root.appendingPathComponent("staged")
      try manager.copyItem(at: executable, to: staged)
      _ = try manager.replaceItemAt(executable, withItemAt: staged)
    }
    try assertChanged("added") {
      try Data().write(to: fixture.bundle.appendingPathComponent("Contents/extra"))
    }
    try assertChanged("removed") {
      try manager.removeItem(at: fixture.bundle.appendingPathComponent("Contents/extra"))
    }
    try assertChanged("mode") {
      try manager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: executable.path)
    }
    try assertChanged("another bundle in its place") {
      let copy = fixture.root.appendingPathComponent("copy.bundle")
      try manager.copyItem(at: fixture.bundle, to: copy)
      try manager.removeItem(at: fixture.bundle)
      try manager.moveItem(at: copy, to: fixture.bundle)
    }
    try manager.removeItem(at: fixture.bundle)
    XCTAssertNil(LockedUseBundleFiles(bundles: [fixture.bundle]))
  }
}

private struct Fixture {
  let session = LockedUseConsoleSession(userID: 501, loginID: 7)
  let root: URL
  let bundle: URL
  let qualification: FakeQualification
  let console: FakeConsole
  let arming: FakeArming
  let coordinator: LockedUseCoordinator
  let guardian = TestGuardian()
  let clock = TestClock()
  let runtime: LockedUseRuntime

  init() throws {
    root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    bundle = root.appendingPathComponent("Plugin.bundle")
    let executables = bundle.appendingPathComponent("Contents/MacOS")
    try FileManager.default.createDirectory(at: executables, withIntermediateDirectories: true)
    try Data("good".utf8).write(to: executables.appendingPathComponent("plugin"))
    qualification = FakeQualification(bundle: bundle, root: root)
    console = FakeConsole(.unlocked(session))
    coordinator = LockedUseCoordinator(guardian: guardian)
    arming = FakeArming(coordinator: coordinator, console: console)
    runtime = LockedUseRuntime(
      qualification: qualification, console: console, coordinator: coordinator, server: arming,
      unlockTrigger: FakeTrigger(), requestRecoveryLock: {}, now: { [clock] in clock.now })
  }

  /// Other content of the same size in the same file, with the modification time put back.
  @discardableResult
  func rewriteUnnoticeably() throws -> (before: stat, after: stat) {
    let path = bundle.appendingPathComponent("Contents/MacOS/plugin").path
    var before = stat()
    var after = stat()
    let file = open(path, O_WRONLY)
    defer { Darwin.close(file) }
    guard file >= 0, fstat(file, &before) == 0, pwrite(file, "BAD!", 4, 0) == 4,
      utimensat(AT_FDCWD, path, [before.st_atimespec, before.st_mtimespec], 0) == 0,
      stat(path, &after) == 0
    else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
    return (before, after)
  }

  func openLease() async throws -> LockedUseLease? {
    try await runtime.prepareIfLocked(
      runID: "run", sessionID: "session", negotiated: true, gate: LockedUsePreparationGate())
  }

  func assertAvailable(
    _ expected: Bool, file: StaticString = #filePath, line: UInt = #line
  ) async throws {
    let available = await runtime.refresh(idle: true)
    XCTAssertEqual(available, expected, file: file, line: line)
  }
}

/// Reads real files; only the signatures and the rule are pretended.
private final class FakeQualification: LockedUseQualifying, @unchecked Sendable {
  private struct State {
    var signed = true
    var rule = true
    var fullChecks = 0
    var ruleReads = 0
    var failures = 0
    var ended = false
    var duringCheck: @Sendable () -> Void = {}

    mutating func answer(_ passed: Bool) -> Bool {
      let passed = passed && !ended
      if !passed { failures += 1 }
      return passed
    }
  }
  private let state = Locked(State())
  private let bundle: URL
  private let root: URL
  var signed: Bool {
    get { state.current.signed }
    set { state.withLock { $0.signed = newValue } }
  }
  var rule: Bool {
    get { state.current.rule }
    set { state.withLock { $0.rule = newValue } }
  }
  var duringCheck: @Sendable () -> Void {
    get { state.current.duringCheck }
    set { state.withLock { $0.duringCheck = newValue } }
  }
  /// Ends trust and the rule for good.
  var ended: Bool {
    get { state.current.ended }
    set { state.withLock { $0.ended = newValue } }
  }
  var failures: Int { state.current.failures }
  var fullChecks: Int { state.current.fullChecks }
  var ruleReads: Int { state.current.ruleReads }

  init(bundle: URL, root: URL) {
    self.bundle = bundle
    self.root = root
  }
  deinit { try? FileManager.default.removeItem(at: root) }

  func isCurrent() -> Bool {
    duringCheck()
    return state.withLock {
      $0.fullChecks += 1
      return $0.answer($0.signed && $0.rule)
    }
  }
  func files() -> LockedUseBundleFiles? { LockedUseBundleFiles(bundles: [bundle]) }
  func ruleIsInstalled() -> Bool {
    state.withLock {
      $0.ruleReads += 1
      return $0.answer($0.rule)
    }
  }
}

private final class TestClock: Sendable {
  private let instant = Locked(ContinuousClock.now)
  var now: ContinuousClock.Instant { instant.current }
  func advance(by duration: Duration) { instant.withLock { $0 += duration } }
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
