import Foundation

/// One coordinator per console service, shared across runs. Its console events
/// must come from an ordered, trusted observer. A new coordinator requires a
/// verified user unlock so a restart cannot reset an existing episode's limit.
public actor LockedUseCoordinator {
  public nonisolated let authorityFence: LockedUseAuthorityFence

  struct TimeSource: Sendable {
    var now: @Sendable () -> ContinuousClock.Instant
    var sleepUntil: @Sendable (ContinuousClock.Instant) async throws -> Void

    static let continuous = Self(
      now: { ContinuousClock.now },
      sleepUntil: { try await ContinuousClock().sleep(until: $0) }
    )
  }

  private struct Episode {
    let id = UUID()
    let console: LockedUseConsoleSession
    var failedAttempts = 0
    var suppression: LockedUseStatus.Suppression?
  }

  private struct Turn {
    enum State {
      case starting(Task<Void, Error>)
      case ready
      case authorizing(LockedUseAuthorizationBroker, expiry: Task<Void, Never>)
      case active(expiry: Task<Void, Never>)
      case relocking(Task<Bool, Never>)
      case relockFailed

      var phase: LockedUseStatus.Phase {
        switch self {
        case .starting: return .startingGuardian
        case .ready: return .ready
        case .authorizing: return .authorizing
        case .active: return .active
        case .relocking: return .relocking
        case .relockFailed: return .relockFailed
        }
      }
    }

    let lease: LockedUseLease
    var state: State
  }

  private let guardian: any LockedUseGuardian
  private let time: TimeSource
  private var policy = LockedUsePolicy.disabled
  private var serviceAvailable = false
  private var manuallyUnlockedConsole: LockedUseConsoleSession?
  private var console: LockedUseConsoleSession?
  private var episode: Episode?
  private var turn: Turn?

  public init(guardian: any LockedUseGuardian) {
    self.init(guardian: guardian, time: .continuous)
  }

  init(guardian: any LockedUseGuardian, time: TimeSource) {
    self.guardian = guardian
    self.time = time
    authorityFence = LockedUseAuthorityFence(now: time.now)
  }

  public var status: LockedUseStatus {
    LockedUseStatus(
      policy: policy, serviceAvailable: serviceAvailable, console: console,
      phase: turn?.state.phase ?? .idle, suppression: episode?.suppression,
      remainingAttempts: episode.map {
        LockedUsePolicy.maxAttemptsPerLockedEpisode - $0.failedAttempts
      }
        ?? 0
    )
  }

  public func setPolicy(_ policy: LockedUsePolicy) {
    self.policy = policy
    if policy == .disabled { relock() }
  }

  public func setServiceAvailable(_ available: Bool) {
    if serviceAvailable && !available {
      suppress(.serviceLost)
      relock()
    }
    serviceAvailable = available
  }

  /// Records the initial verified lock or a subsequent lock transition.
  public func consoleLocked(_ session: LockedUseConsoleSession) {
    if let episode, episode.console != session {
      consoleUnavailable()
      return
    }
    if episode == nil {
      let suppression: LockedUseStatus.Suppression? =
        manuallyUnlockedConsole == session ? nil : .manualUnlockRequired
      episode = Episode(console: session, suppression: suppression)
    }
    console = session
    switch turn?.state {
    case .authorizing?, .active?:
      suppress(.consoleRelocked)
      relock()
    default: break
    }
  }

  public func consoleUnavailable() {
    console = nil
    suppress(.consoleUnavailable)
    relock()
  }

  /// Only an independently verified user unlock ends an episode. Guardian
  /// unlock and relock, reconnects and repeated lock observations preserve it.
  public func consoleUnlockedByPerson(in session: LockedUseConsoleSession) {
    manuallyUnlockedConsole = session
    console = nil
    episode = nil
    relock()
  }

  public func physicalInput(in session: LockedUseConsoleSession) {
    guard episode?.console == session else { return }
    suppress(.physicalInput)
    relock()
  }

  public func beginTurn(_ scope: LockedUseTurn, in session: LockedUseConsoleSession) async throws
    -> LockedUseLease
  {
    try Task.checkCancellation()
    guard policy == .enabled else { throw LockedUseError.disabled }
    guard serviceAvailable else { throw LockedUseError.serviceUnavailable }
    guard let episode, console == session else { throw LockedUseError.consoleUnavailable }
    if case .relockFailed? = turn?.state { throw LockedUseError.relockFailed }
    guard turn == nil else { throw LockedUseError.busy }
    if let reason = episode.suppression { throw LockedUseError.suppressed(reason) }
    guard episode.failedAttempts < LockedUsePolicy.maxAttemptsPerLockedEpisode else {
      throw LockedUseError.attemptLimitReached
    }

    let lease = LockedUseLease(
      id: UUID(), turn: scope, console: session,
      expiresAt: time.now().advanced(by: LockedUsePolicy.activeLeaseLifetime), episodeID: episode.id
    )
    let startup = Task { [guardian, weak self] in
      try await guardian.start(lease) { [weak self] interruption in
        await self?.guardianInterrupted(lease, by: interruption)
      }
    }
    turn = Turn(lease: lease, state: .starting(startup))
    let result = await withTaskCancellationHandler {
      await startup.result
    } onCancel: {
      Task { await self.stop(lease) }
    }

    if Task.isCancelled {
      try await endTurn(lease)
      throw CancellationError()
    }
    guard turn?.lease == lease, case .starting? = turn?.state else {
      try await endTurn(lease)
      throw LockedUseError.interrupted
    }
    guard case .success = result else {
      suppress(.guardianLost)
      try await endTurn(lease)
      throw LockedUseError.guardianStartFailed
    }
    turn?.state = .ready
    return lease
  }

  /// A lease can issue one attempt. A retry requires completing cleanup and
  /// acquiring a fresh lease. Only attempts that leave authorization without
  /// a verified unlock count against this episode.
  public func issueAuthorization(for lease: LockedUseLease) throws -> LockedUseAuthorizationAttempt
  {
    guard turn?.lease == lease, case .ready? = turn?.state else {
      throw LockedUseError.invalidLease
    }
    let deadline = time.now().advanced(by: LockedUsePolicy.authorizationLifetime)
    let broker = LockedUseAuthorizationBroker(lease: lease, deadline: deadline)
    let attempt = broker.attempt
    let expiry = Task { [time, weak self] in
      // A failed timer also closes the attempt. The broker checks the deadline
      // on every request even when this task has yet to run.
      try? await time.sleepUntil(deadline)
      guard !Task.isCancelled else { return }
      await self?.authorizationExpired(attempt)
    }
    turn?.state = .authorizing(broker, expiry: expiry)
    return attempt
  }

  /// Called by the authenticated authorization transport with independently
  /// verified console identity.
  public func consumeAuthorization(id: UUID, leaseID: UUID, console: LockedUseConsoleSession)
    -> Bool
  {
    guard case .authorizing(var broker, let expiry)? = turn?.state else { return false }
    let now = time.now()
    guard now < broker.deadline else {
      relock()
      return false
    }
    guard broker.consume(id: id, leaseID: leaseID, console: console, now: now) else { return false }
    turn?.state = .authorizing(broker, expiry: expiry)
    return true
  }

  /// Unlock confirmation must come from the trusted service after observing
  /// the leased console. A consumed attempt alone never enables computer use.
  public func finishAuthorization(
    _ attempt: LockedUseAuthorizationAttempt, outcome: LockedUseAuthorizationOutcome
  ) async throws {
    guard case .authorizing(let broker, let expiry)? = turn?.state, broker.attempt == attempt else {
      throw LockedUseError.invalidAttempt
    }
    switch outcome {
    case .failed:
      try await endTurn(attempt.lease)
    case .unlockConfirmed:
      if broker.confirmsUnlock(at: time.now()) {
        expiry.cancel()
        let lease = attempt.lease
        let activeExpiry = Task { [time, weak self] in
          try? await time.sleepUntil(lease.expiresAt)
          guard !Task.isCancelled else { return }
          await self?.leaseExpired(lease)
        }
        turn?.state = .active(expiry: activeExpiry)
        authorityFence.activate(lease)
      } else {
        if !broker.consumed { suppress(.unverifiedUnlock) }
        try await endTurn(attempt.lease)
        throw LockedUseError.invalidAttempt
      }
    }
  }

  public func permitsUse(for lease: LockedUseLease) -> Bool {
    guard turn?.lease == lease, case .active? = turn?.state else { return false }
    guard time.now() < lease.expiresAt else {
      relock()
      return false
    }
    return true
  }

  public func endTurn(_ lease: LockedUseLease) async throws {
    guard turn?.lease == lease else { return }
    if case .relockFailed? = turn?.state { throw LockedUseError.relockFailed }
    try await waitForRelock(relock())
  }

  public func retryRelock() async throws {
    switch turn?.state {
    case .relockFailed?, .relocking?: try await waitForRelock(relock(retrying: true))
    default: break
    }
  }

  private func guardianInterrupted(_ lease: LockedUseLease, by event: LockedUseGuardianInterruption)
  {
    guard turn?.lease == lease else { return }
    if episode?.id == lease.episodeID {
      switch event {
      case .physicalInput: suppress(.physicalInput)
      case .lost: suppress(.guardianLost)
      }
    }
    relock()
  }

  private func authorizationExpired(_ attempt: LockedUseAuthorizationAttempt) {
    guard case .authorizing(let broker, _)? = turn?.state, broker.attempt == attempt else { return }
    relock()
  }

  private func leaseExpired(_ lease: LockedUseLease) {
    guard turn?.lease == lease, case .active? = turn?.state else { return }
    relock()
  }

  private func stop(_ lease: LockedUseLease) {
    if turn?.lease == lease { relock() }
  }

  private func suppress(_ reason: LockedUseStatus.Suppression) {
    if episode?.suppression == nil { episode?.suppression = reason }
  }

  @discardableResult
  private func relock(retrying: Bool = false) -> Task<Bool, Never>? {
    guard let turn else { return nil }
    // Revoke event and media delivery synchronously before any guardian or
    // coordinator await. Confirmed relock still owns reservation cleanup.
    authorityFence.revoke(turn.lease)
    let startup: Task<Void, Error>?
    switch turn.state {
    case .relocking(let cleanup): return cleanup
    case .relockFailed where !retrying: return nil
    case .starting(let task):
      task.cancel()
      startup = task
    case .authorizing(_, let expiry):
      if episode?.id == turn.lease.episodeID { episode?.failedAttempts += 1 }
      expiry.cancel()
      startup = nil
    case .active(let expiry):
      expiry.cancel()
      startup = nil
    default: startup = nil
    }

    let lease = turn.lease
    let cleanup = Task {
      // Startup can partially install protection. Keep the lease reserved and
      // wait for startup to settle before cleaning up those resources.
      _ = await startup?.result
      do {
        try await guardian.relockAndRelease(lease)
        self.turn = nil
        return true
      } catch {
        if episode?.id == lease.episodeID { suppress(.relockFailed) }
        self.turn?.state = .relockFailed
        return false
      }
    }
    self.turn?.state = .relocking(cleanup)
    return cleanup
  }

  private func waitForRelock(_ cleanup: Task<Bool, Never>?) async throws {
    if let cleanup, !(await cleanup.value) { throw LockedUseError.relockFailed }
  }
}
