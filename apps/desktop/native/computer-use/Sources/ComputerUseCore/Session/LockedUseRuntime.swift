import Foundation
import LockedUseCore

enum LockedUseRuntimeError: Error, Sendable {
  case unavailable
  case runRequired
  case negotiationRequired
  case busy
  case consoleChanged
  case authorizationFailed
  case leaseEnded

  var userMessage: String {
    switch self {
    case .unavailable:
      return "Locked Use is not available in this signed Opensteer installation."
    case .runRequired:
      return "Locked Use requires an authenticated Run on this Mac."
    case .negotiationRequired:
      return "This Opensteer connection did not negotiate Locked Use."
    case .busy:
      return "Another Run is already using this Mac with Locked Use."
    case .consoleChanged:
      return "The Mac's console session changed before Locked Use could start."
    case .authorizationFailed:
      return "macOS did not authorize Locked Use. Unlock this Mac to continue."
    case .leaseEnded:
      return "This Locked Use lease ended and the Mac was secured again."
    }
  }
}

/// Order cancellation with the start of the authorization window. A close
/// that wins this lock prevents even a short-lived pending authorization.
final class LockedUsePreparationGate: @unchecked Sendable {
  private let lock = NSLock()
  private var cancelled = false

  func cancel() {
    lock.lock()
    cancelled = true
    lock.unlock()
  }

  func check() throws {
    lock.lock()
    defer { lock.unlock() }
    if cancelled { throw CancellationError() }
  }

  func performIfActive<Result>(_ operation: () throws -> Result) throws -> Result {
    lock.lock()
    defer { lock.unlock() }
    if cancelled { throw CancellationError() }
    return try operation()
  }

  var isCancelled: Bool {
    lock.lock()
    defer { lock.unlock() }
    return cancelled
  }
}

protocol LockedUseRuntimeServing: Sendable {
  var accessFence: LockedUseAccessFence { get }
  var login: LockedUseConsoleSession? { get }
  var initialAvailable: Bool { get }
  func availability() async -> Bool
  func prepareIfLocked(
    runID: String?, sessionID: String, negotiated: Bool, gate: LockedUsePreparationGate
  ) async throws -> LockedUseLease?
  func permits(sessionID: String, lease: LockedUseLease?) async -> Bool
  func end(sessionID: String, lease: LockedUseLease) async throws
  func cleanupConfirmed(sessionID: String) async -> Bool
  func cleanupConsole(sessionID: String) async -> LockedUseConsoleSession?
  /// Lock-only recovery for a cleanup whose original helper process vanished.
  func secureAfterServiceLoss(
    sessionID: String, expectedConsole: LockedUseConsoleSession
  ) async -> Bool
  /// The helper's periodic pass; returns the availability it found. `idle` says that the helper has
  /// no session, no session opening and no cleanup outstanding.
  func refresh(idle: Bool) async -> Bool
}

extension LockedUseRuntimeServing {
  var initialAvailable: Bool { true }
  func availability() async -> Bool { true }
  func cleanupConsole(sessionID _: String) async -> LockedUseConsoleSession? { nil }
  func secureAfterServiceLoss(
    sessionID _: String, expectedConsole _: LockedUseConsoleSession
  ) async -> Bool { false }
}

enum LockedUseRecoveryLock {
  static func secure(
    expectedConsole: LockedUseConsoleSession,
    console: any LockedUseConsoleObserving,
    requestLock: @escaping @Sendable () -> Void,
    sleep: @escaping @Sendable (Duration) async -> Void = { duration in
      try? await Task.sleep(for: duration)
    }
  ) async -> Bool {
    switch console.snapshot() {
    case .locked(let observed):
      return observed == expectedConsole
    case .unlocked(let observed):
      guard observed == expectedConsole else { return false }
    case .unavailable:
      return false
    }
    requestLock()
    for _ in 0..<50 {
      switch console.snapshot() {
      case .locked(let observed):
        return observed == expectedConsole
      case .unlocked(let observed):
        guard observed == expectedConsole else { return false }
      case .unavailable:
        return false
      }
      await sleep(.milliseconds(100))
    }
    return false
  }
}

/// Bridges the pure lease state machine to the signed macOS components. This
/// actor is the sole owner of the active session id. WindowServer saying
/// "unlocked" is never sufficient: every GUI call also needs the matching
/// coordinator lease.
actor LockedUseRuntime {
  nonisolated static let version = 1

  private struct Active: Sendable {
    let sessionID: String
    let lease: LockedUseLease
  }

  private enum Reservation: Sendable {
    case authorizing(sessionID: String, console: LockedUseConsoleSession)
    case active(Active)
    case cleaning(sessionID: String, console: LockedUseConsoleSession)
    case recovering(sessionID: String, console: LockedUseConsoleSession)
  }

  /// How long an idle helper goes by a full check. Trust can end without any file changing.
  static let recheckInterval: Duration = .seconds(15 * 60)

  /// An answer about the installation, and how many checks had failed when it was given.
  private struct Check {
    let passed: Bool
    let failures: Int
  }
  /// What an idle pass last verified in full, when, and whether the console was locked then.
  private struct Verified {
    let files: LockedUseBundleFiles
    let at: ContinuousClock.Instant
    var locked: Bool
  }

  private let qualification: any LockedUseQualifying
  private let now: @Sendable () -> ContinuousClock.Instant
  private var verified: Verified?
  private var failedChecks = 0
  private let console: any LockedUseConsoleObserving
  private let unlockTrigger: any LockedUseUnlockTriggering
  private let requestRecoveryLock: @Sendable () -> Void
  private let coordinator: LockedUseCoordinator
  private let server: any LockedUseAuthorizationArming
  private let initialSnapshot: LockedUseConsoleState
  nonisolated var login: LockedUseConsoleSession? { initialSnapshot.session }
  nonisolated var initialAvailable: Bool {
    if case .unlocked = initialSnapshot { return true }
    return false
  }
  private var lastSnapshot: LockedUseConsoleState
  private var seeded = false
  private var reservation: Reservation?
  private var reservationEpoch = UUID()
  private var displayAwakeAssertion: LockedUseDisplayAwakeAssertion?
  nonisolated let accessFence: LockedUseAccessFence

  static func current(bundle: Bundle = .main) -> LockedUseRuntime? {
    guard let qualification = LockedUseQualification.current(bundle: bundle) else { return nil }
    let console = SystemLockedUseConsoleObserver()
    let guardian = LockedUseGuardianProcess(
      executable: qualification.guardianExecutable,
      requirement: qualification.guardianRequirement,
      console: console)
    let coordinator = LockedUseCoordinator(guardian: guardian)
    guard let server = try? LockedUseAuthorizationServer(coordinator: coordinator) else {
      return nil
    }
    return LockedUseRuntime(
      qualification: qualification, console: console,
      coordinator: coordinator, server: server,
      unlockTrigger: SystemLockedUseUnlockTrigger(),
      requestRecoveryLock: { LockedUseSystemLock.request() })
  }

  init(
    qualification: any LockedUseQualifying,
    console: any LockedUseConsoleObserving,
    coordinator: LockedUseCoordinator,
    server: any LockedUseAuthorizationArming,
    unlockTrigger: any LockedUseUnlockTriggering = SystemLockedUseUnlockTrigger(),
    requestRecoveryLock: @escaping @Sendable () -> Void = { LockedUseSystemLock.request() },
    now: @escaping @Sendable () -> ContinuousClock.Instant = { ContinuousClock.now }
  ) {
    self.qualification = qualification
    self.now = now
    self.console = console
    self.unlockTrigger = unlockTrigger
    self.requestRecoveryLock = requestRecoveryLock
    self.coordinator = coordinator
    self.server = server
    accessFence = LockedUseAccessFence(authorityFence: coordinator.authorityFence)
    let snapshot = console.snapshot()
    initialSnapshot = snapshot
    lastSnapshot = snapshot
  }

  /// Returns nil for the ordinary already-unlocked path. A locked path is
  /// exclusive, bound to both Run and helper session, and does not return
  /// until macOS independently reports that exact console unlocked.
  func prepareIfLocked(
    runID: String?, sessionID: String, negotiated: Bool, gate: LockedUsePreparationGate
  ) async throws -> LockedUseLease? {
    try gate.check()
    let state = await synchronize()
    try gate.check()
    switch state {
    case .unlocked:
      guard reservation == nil else { throw LockedUseRuntimeError.busy }
      return nil
    case .unavailable:
      throw LockedUseRuntimeError.consoleChanged
    case .locked(let session):
      guard session == login else { throw LockedUseRuntimeError.consoleChanged }
      guard negotiated else { throw LockedUseRuntimeError.negotiationRequired }
      guard let runID, !runID.isEmpty else { throw LockedUseRuntimeError.runRequired }
      let qualified = check()
      guard qualified.passed else {
        await coordinator.setServiceAvailable(false)
        throw LockedUseRuntimeError.unavailable
      }
      guard reservation == nil else { throw LockedUseRuntimeError.busy }

      setReservation(.authorizing(sessionID: sessionID, console: session))
      let lease: LockedUseLease
      do {
        try gate.check()
        await coordinator.setPolicy(.enabled)
        try gate.check()
        if holds(qualified) { await coordinator.setServiceAvailable(true) }
        guard holds(qualified) else {
          await coordinator.setServiceAvailable(false)
          throw LockedUseRuntimeError.unavailable
        }
        try gate.check()
        lease = try await coordinator.beginTurn(
          LockedUseTurn(runID: runID, turnID: sessionID), in: session)
      } catch {
        setReservation(
          (error as? LockedUseError) == .relockFailed
            ? .cleaning(sessionID: sessionID, console: session) : nil)
        throw error
      }

      do {
        try gate.check()
        displayAwakeAssertion = unlockTrigger.acquireDisplayAwakeAssertion()
        let prepared = try await unlockTrigger.preparePasswordField(
          expectedConsole: session, console: console, gate: gate)
        let attempt = try await coordinator.issueAuthorization(for: lease)
        defer { server.disarm(attempt) }
        guard prepared else { throw LockedUseRuntimeError.authorizationFailed }
        let submitted = try await unlockTrigger.submitReturn(
          expectedConsole: session, console: console, gate: gate,
          armAuthorization: { [server] in server.arm(attempt) })
        guard submitted else { throw LockedUseRuntimeError.authorizationFailed }
        let unlocked = try await waitForUnlock(of: session, gate: gate)
        guard unlocked else { throw LockedUseRuntimeError.authorizationFailed }
        try gate.check()
        try await coordinator.finishAuthorization(attempt, outcome: .unlockConfirmed)
        try gate.check()
        setReservation(.active(Active(sessionID: sessionID, lease: lease)))
        lastSnapshot = .unlocked(session)
        return lease
      } catch {
        let authorizationError = error
        do {
          // Keep the reservation authorizing until the guardian or emergency
          // path independently confirms secure relock. A failed cleanup is a
          // distinct reservation which refresh owns; ordinary sessions and
          // owner interfaces stay fenced throughout it.
          try await coordinator.endTurn(lease)
          setReservation(nil)
        } catch {
          setReservation(.cleaning(sessionID: sessionID, console: session))
          throw error
        }
        throw authorizationError
      }
    }
  }

  /// Per-operation admission. A normal session is allowed only when no Locked
  /// Use lease exists and the console is genuinely unlocked. A leased session
  /// needs an exact session/lease match and a live coordinator permit.
  func permits(sessionID: String, lease: LockedUseLease?) async -> Bool {
    if let lease {
      guard check().passed else {
        await coordinator.setServiceAvailable(false)
        return false
      }
      guard case .active(let active) = reservation,
        active.sessionID == sessionID, active.lease == lease
      else { return false }
      switch console.snapshot() {
      case .unlocked(let observed) where observed == lease.console:
        lastSnapshot = .unlocked(observed)
        return await coordinator.permitsUse(for: lease)
      case .locked(let observed) where observed == lease.console:
        lastSnapshot = .locked(observed)
        await coordinator.consoleLocked(observed)
      default:
        lastSnapshot = .unavailable
        await coordinator.consoleUnavailable()
      }
      return false
    }

    guard reservation == nil else { return false }
    guard case .unlocked = await synchronize() else { return false }
    // `synchronize()` crosses actors. A locked open may have reserved the
    // runtime while this call was suspended, so the preflight is not an
    // admission decision.
    return reservation == nil
  }

  func end(sessionID: String, lease: LockedUseLease) async throws {
    guard case .active(let active) = reservation,
      active.sessionID == sessionID, active.lease == lease
    else { return }
    let epoch = reservationEpoch
    server.disarm(nil)
    try await coordinator.endTurn(lease)
    guard epoch == reservationEpoch,
      case .active(let current) = reservation,
      current.sessionID == sessionID, current.lease == lease
    else { return }
    setReservation(nil)
    lastSnapshot = console.snapshot()
  }

  func cleanupConfirmed(sessionID: String) -> Bool {
    switch reservation {
    case .authorizing(let current, _), .cleaning(let current, _),
      .recovering(let current, _):
      return current != sessionID
    case .active(let current):
      return current.sessionID != sessionID
    case nil:
      return true
    }
  }

  func cleanupConsole(sessionID: String) -> LockedUseConsoleSession? {
    switch reservation {
    case .authorizing(let current, let console), .cleaning(let current, let console),
      .recovering(let current, let console):
      return current == sessionID ? console : nil
    case .active(let current):
      return current.sessionID == sessionID ? current.lease.console : nil
    case nil:
      return nil
    }
  }

  /// A replacement helper has no in-memory session or cleanup tombstone from
  /// the process that vanished. It may settle that exact Desktop reservation
  /// only by moving the current console to the secure state and observing the
  /// same console session locked. This path never creates unlock authority.
  func secureAfterServiceLoss(
    sessionID: String, expectedConsole: LockedUseConsoleSession
  ) async -> Bool {
    guard reservation == nil else { return false }
    setReservation(.recovering(sessionID: sessionID, console: expectedConsole))
    let epoch = reservationEpoch
    defer {
      if epoch == reservationEpoch,
        case .recovering(let current, let console) = reservation,
        current == sessionID, console == expectedConsole
      {
        setReservation(nil)
      }
    }

    return await LockedUseRecoveryLock.secure(
      expectedConsole: expectedConsole, console: console, requestLock: requestRecoveryLock)
  }

  /// Whether a new Locked Use turn could start right now (or upon the next
  /// lock of this console). Reflects qualification, suppression, attempt
  /// budget, relock failure, and console identity so Desktop does not
  /// advertise `"locked-available"` when the helper requires a manual unlock.
  func availability() async -> Bool { await availability(check()) }

  private func availability(_ check: Check) async -> Bool {
    guard holds(check), let login else { return false }
    let current = await synchronize(check)
    guard current.session == login else { return false }
    let status = await coordinator.status
    guard status.suppression == nil, status.phase != .relockFailed else { return false }
    if status.console != nil, status.remainingAttempts <= 0 { return false }
    return holds(check)
  }

  /// Keeps manual-unlock episodes and unexpected relocks current even while
  /// no request is arriving. The coordinator and guardian own the safety
  /// transition; this observer never declares an unlock "by person" while an
  /// automatic lease or attempt is present.
  ///
  /// One check answers the whole pass, unless another fails meanwhile: settling a relock can take
  /// many seconds. It is the full one unless nothing is reserved and the helper is idle;
  /// `prepareIfLocked` and `permits` always make their own.
  func refresh(idle: Bool) async -> Bool {
    let check = idle && reservation == nil ? idleCheck() : self.check()
    await settle(check)
    return await availability(check)
  }

  private func settle(_ check: Check) async {
    if check.passed {
      _ = await synchronize(check)
    } else {
      await coordinator.setServiceAvailable(false)
    }
    if (await coordinator.status).phase == .relockFailed {
      // The guardian keeps its cover and lock loop alive after its first
      // bounded failure report. Re-entering cleanup consumes a later
      // `relocked` confirmation (or retries the emergency lock) without a new
      // lease or authorization attempt.
      try? await coordinator.retryRelock()
    }
    if case .active(let active) = reservation {
      let epoch = reservationEpoch
      let permitted = await coordinator.permitsUse(for: active.lease)
      let phase = (await coordinator.status).phase
      guard epoch == reservationEpoch,
        case .active(let current) = reservation,
        current.sessionID == active.sessionID, current.lease == active.lease
      else { return }
      if !permitted, phase == .idle {
        // Cleanup has now independently confirmed the console secure. Release
        // the runtime reservation so the helper can close the matching stale
        // session instead of remaining permanently busy.
        setReservation(nil)
      }
    } else if case .cleaning = reservation {
      let epoch = reservationEpoch
      let phase = (await coordinator.status).phase
      guard epoch == reservationEpoch, case .cleaning = reservation else { return }
      if phase == .idle {
        // A failed authorization never became an active helper session, so no
        // session-close path can release this reservation. Refresh does so only
        // after the same coordinator lease reaches independently confirmed idle.
        setReservation(nil)
      }
    }
  }

  private func setReservation(_ next: Reservation?) {
    switch next {
    case .authorizing?, .cleaning?, .recovering?: accessFence.reserve()
    case .active(let active)?:
      accessFence.activate(sessionID: active.sessionID, lease: active.lease)
    case nil: break
    }
    reservation = next
    reservationEpoch = UUID()
    if next == nil {
      displayAwakeAssertion?.release()
      displayAwakeAssertion = nil
      accessFence.release()
    }
  }

  private func check() -> Check {
    let current = qualification.isCurrent()
    // Whoever found it, an idle pass verifies in full again until that passes.
    if !current { verified = nil }
    return counted(current)
  }

  private func counted(_ passed: Bool) -> Check {
    if !passed { failedChecks += 1 }
    return Check(passed: passed, failures: failedChecks)
  }

  /// Verifying signatures hashes both bundles and asks the system's trust service. An idle pass does
  /// that for files it has not verified, when it first sees the console locked, because a task may
  /// need a lease from then on, and every `recheckInterval`. It always reads the authorization rule.
  private func idleCheck() -> Check {
    let files = qualification.files()
    var locked = false
    if case .locked = console.snapshot() { locked = true }
    if let last = verified, last.files == files, !locked || last.locked,
      now() < last.at + Self.recheckInterval
    {
      verified?.locked = locked
      return counted(qualification.ruleIsInstalled())
    }
    let result = check()
    if result.passed {
      // The files as they were before the check: one that changed during it is verified again.
      verified = files.map { Verified(files: $0, at: now(), locked: locked) }
    }
    return result
  }

  private func holds(_ check: Check) -> Bool {
    check.passed && check.failures == failedChecks
  }

  private func synchronize() async -> LockedUseConsoleState {
    await synchronize(check())
  }

  private func synchronize(_ check: Check) async -> LockedUseConsoleState {
    await coordinator.setPolicy(.enabled)
    let available = holds(check)
    await coordinator.setServiceAvailable(available)
    // A check that failed during that write may have written first.
    if available, !holds(check) { await coordinator.setServiceAvailable(false) }
    if !seeded {
      await record(initialSnapshot)
      seeded = true
    }
    let current = console.snapshot()
    if current != lastSnapshot { await record(current) }
    lastSnapshot = current
    return current
  }

  private func record(_ state: LockedUseConsoleState) async {
    switch state {
    case .locked(let session):
      await coordinator.consoleLocked(session)
    case .unlocked(let session):
      if reservation == nil {
        await coordinator.consoleUnlockedByPerson(in: session)
      }
    case .unavailable:
      await coordinator.consoleUnavailable()
    }
  }

  private func waitForUnlock(
    of expected: LockedUseConsoleSession, gate: LockedUsePreparationGate
  ) async throws -> Bool {
    let deadline = ContinuousClock.now.advanced(by: LockedUsePolicy.authorizationLifetime)
    while ContinuousClock.now < deadline {
      try Task.checkCancellation()
      try gate.check()
      switch console.snapshot() {
      case .unlocked(let session):
        guard session == expected else { throw LockedUseRuntimeError.consoleChanged }
        return true
      case .locked(let session):
        guard session == expected else { throw LockedUseRuntimeError.consoleChanged }
      case .unavailable:
        throw LockedUseRuntimeError.consoleChanged
      }
      try await Task.sleep(for: .milliseconds(50))
    }
    return false
  }
}

extension LockedUseRuntime: LockedUseRuntimeServing {}
