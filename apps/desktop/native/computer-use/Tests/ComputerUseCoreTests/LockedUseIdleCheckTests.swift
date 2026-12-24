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
    let guardian = URL(fileURLWithPath: "/Helper.app/Contents/Helpers/Guardian.app")
    XCTAssertEqual(
      LockedUseQualification.bundles(
        guardianExecutable: guardian.appendingPathComponent("Contents/MacOS/Guardian")
      ).map(\.path),
      [guardian.path, LockedUseQualification.pluginURL.path])

    let first = try Fixture()
    let second = try Fixture()
    let bundles = [first.bundle, second.bundle]
    for fixture in [first, second] {
      let before = try XCTUnwrap(LockedUseBundleFiles(bundles: bundles))
      try fixture.rewriteUnnoticeably()
      XCTAssertNotEqual(LockedUseBundleFiles(bundles: bundles), before)
    }
    try FileManager.default.removeItem(at: second.bundle)
    XCTAssertNil(LockedUseBundleFiles(bundles: bundles))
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
    try await fixture.assertAvailable(true)
    // Trust can end without any file changing.
    fixture.qualification.signed = false
    fixture.console.set(.locked(fixture.session))
    do {
      _ = try await fixture.openLease()
      XCTFail("Opened without a valid signature")
    } catch LockedUseRuntimeError.unavailable {}
    XCTAssertTrue(fixture.arming.armed.isEmpty)
    try await fixture.assertAvailable(false)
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
    var duringCheck: @Sendable () -> Void = {}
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
      return $0.signed && $0.rule
    }
  }
  func files() -> LockedUseBundleFiles? { LockedUseBundleFiles(bundles: [bundle]) }
  func ruleIsInstalled() -> Bool {
    state.withLock {
      $0.ruleReads += 1
      return $0.rule
    }
  }
}

private final class TestClock: Sendable {
  private let instant = Locked(ContinuousClock.now)
  var now: ContinuousClock.Instant { instant.current }
  func advance(by duration: Duration) { instant.withLock { $0 += duration } }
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
  ) async throws {}
  func relockAndRelease(_: LockedUseLease) async throws {
    if blocks { await withCheckedContinuation { blocked = $0 } }
    if failures > 0 {
      failures -= 1
      throw Failure.relock
    }
  }
}
