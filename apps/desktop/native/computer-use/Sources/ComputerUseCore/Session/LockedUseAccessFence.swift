import Foundation
import LockedUseCore

/// Synchronous authority shared by the helper control plane, GUI delivery and
/// autonomous video queues. Actor-only state is insufficient at those final
/// mutation boundaries.
final class LockedUseAccessFence: @unchecked Sendable {
  private enum State: Sendable {
    case ordinary
    case reserved
    case active(sessionID: String, lease: LockedUseLease)
  }

  private let state = Locked<State>(.ordinary)
  private let authorityFence: LockedUseAuthorityFence?

  init(authorityFence: LockedUseAuthorityFence? = nil) {
    self.authorityFence = authorityFence
  }

  var allowsOwnerAccess: Bool {
    state.withLock {
      if case .ordinary = $0 { return true }
      return false
    }
  }

  /// Runs one synchronous owner-side effect under the same lock that changes
  /// the reservation. A Locked Use reservation therefore happens wholly
  /// before or after the effect, never between its final check and delivery.
  func performOwnerOperation<Result>(_ operation: () throws -> Result) rethrows -> Result? {
    try state.withLock { current in
      guard case .ordinary = current else { return nil }
      return try operation()
    }
  }

  func permitsSession(sessionID: String, lease: LockedUseLease?) -> Bool {
    state.withLock { current in
      switch current {
      case .ordinary:
        return lease == nil
      case .reserved:
        return false
      case .active(let expectedSessionID, let expectedLease):
        guard sessionID == expectedSessionID, lease == expectedLease else { return false }
        return authorityFence?.permits(expectedLease) ?? true
      }
    }
  }

  func reserve() {
    state.withLock { $0 = .reserved }
  }

  func activate(sessionID: String, lease: LockedUseLease) {
    state.withLock { $0 = .active(sessionID: sessionID, lease: lease) }
  }

  func release() {
    state.withLock { $0 = .ordinary }
  }
}
