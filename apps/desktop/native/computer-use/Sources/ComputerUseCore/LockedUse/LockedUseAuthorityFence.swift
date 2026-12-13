import Foundation

/// A synchronous view of the coordinator's active lease. GUI event delivery,
/// encoders and socket queues cannot await the coordinator actor at their final
/// mutation boundary, so revocation is published here before relock begins.
public final class LockedUseAuthorityFence: @unchecked Sendable {
  private let lock = NSLock()
  private let now: @Sendable () -> ContinuousClock.Instant
  private var lease: LockedUseLease?

  public init(now: @escaping @Sendable () -> ContinuousClock.Instant = { ContinuousClock.now }) {
    self.now = now
  }

  public func permits(_ candidate: LockedUseLease) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard lease == candidate else { return false }
    return now() < candidate.expiresAt
  }

  func activate(_ lease: LockedUseLease) {
    lock.lock()
    self.lease = lease
    lock.unlock()
  }

  func revoke(_ lease: LockedUseLease) {
    lock.lock()
    if self.lease == lease { self.lease = nil }
    lock.unlock()
  }
}
