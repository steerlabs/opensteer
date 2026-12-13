import Foundation

public struct LockedUseAuthorizationAttempt: Sendable, Equatable {
  public let id: UUID
  public let lease: LockedUseLease
}

public enum LockedUseAuthorizationOutcome: Sendable {
  case failed
  case unlockConfirmed
}

/// The coordinator owns one broker at a time on its actor. Consumption only
/// grants admission to a single attempt. The authorization service still owns
/// authentication and must enforce revocation through the guardian lease.
struct LockedUseAuthorizationBroker {
  let attempt: LockedUseAuthorizationAttempt
  let deadline: ContinuousClock.Instant
  private(set) var consumed = false

  init(lease: LockedUseLease, deadline: ContinuousClock.Instant) {
    attempt = LockedUseAuthorizationAttempt(id: UUID(), lease: lease)
    self.deadline = deadline
  }

  mutating func consume(
    id: UUID, leaseID: UUID, console: LockedUseConsoleSession, now: ContinuousClock.Instant
  ) -> Bool {
    guard !consumed, now < deadline, id == attempt.id, leaseID == attempt.lease.id,
      console == attempt.lease.console
    else { return false }
    consumed = true
    return true
  }

  func confirmsUnlock(at now: ContinuousClock.Instant) -> Bool {
    consumed && now < deadline
  }
}
