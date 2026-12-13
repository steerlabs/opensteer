import Foundation

public enum LockedUsePolicy: Sendable, Equatable {
  case disabled
  case enabled

  public static let maxAttemptsPerLockedEpisode = 3
  public static let authorizationLifetime: Duration = .seconds(8)
  /// Backstop when a turn-end signal is lost. The guardian enforces the same deadline independently.
  public static let activeLeaseLifetime: Duration = .seconds(15 * 60)
}

/// An authenticated console login session. The observer supplies a fresh ID
/// for each login and keeps it stable across lock and unlock within that login.
public struct LockedUseConsoleSession: Sendable, Equatable, Codable {
  public let userID: UInt32
  /// `SecuritySessionId` from public `SessionGetInfo`, stable for this graphical login.
  public let loginID: UInt32

  public init(userID: UInt32, loginID: UInt32) {
    self.userID = userID
    self.loginID = loginID
  }

  private enum CodingKeys: String, CodingKey {
    case userID = "userId"
    case loginID = "loginId"
  }
}

public struct LockedUseTurn: Sendable, Equatable {
  public let runID: String
  public let turnID: String

  public init(runID: String, turnID: String) {
    self.runID = runID
    self.turnID = turnID
  }
}

public struct LockedUseLease: Sendable, Equatable {
  public let id: UUID
  public let turn: LockedUseTurn
  public let console: LockedUseConsoleSession
  public let expiresAt: ContinuousClock.Instant
  let episodeID: UUID
}

public struct LockedUseStatus: Sendable, Equatable {
  public enum Phase: Sendable, Equatable {
    case idle, startingGuardian, ready, authorizing, active, relocking, relockFailed
  }

  public enum Suppression: Sendable, Equatable {
    case manualUnlockRequired, physicalInput, serviceLost, guardianLost, consoleUnavailable,
      consoleRelocked
    case unverifiedUnlock, relockFailed
  }

  public let policy: LockedUsePolicy
  public let serviceAvailable: Bool
  public let console: LockedUseConsoleSession?
  public let phase: Phase
  public let suppression: Suppression?
  public let remainingAttempts: Int
}

public enum LockedUseError: Error, Sendable, Equatable {
  case disabled, serviceUnavailable, consoleUnavailable, busy, attemptLimitReached
  case suppressed(LockedUseStatus.Suppression)
  case guardianStartFailed, interrupted, invalidLease, invalidAttempt, relockFailed
}

public enum LockedUseGuardianInterruption: Sendable {
  case physicalInput
  case lost
}

public protocol LockedUseGuardian: Sendable {
  /// Returns once protection is established for this lease. The guardian must
  /// fence its own authorization path before reporting an interruption. It must
  /// also enforce lease loss if the coordinator process or connection dies.
  func start(
    _ lease: LockedUseLease,
    onInterruption: @escaping @Sendable (LockedUseGuardianInterruption) async -> Void
  ) async throws

  /// Revokes the lease, including consumed or in-flight authorizations, and
  /// confirms the leased console is secure before releasing protection. This
  /// must be safe after partial startup and safe to retry after an error.
  func relockAndRelease(_ lease: LockedUseLease) async throws
}
