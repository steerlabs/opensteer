public enum LockedUseGuardianControlInterruption: Equatable, Sendable {
  case exit
  case relock
}

public enum LockedUseGuardianControlPolicy {
  /// Before `ready`, no authorization can have been triggered and there is no
  /// lease to recover. Once a lease is accepted, every control failure must
  /// retain the cover and independently recover the expected locked console.
  public static func interruption(started: Bool) -> LockedUseGuardianControlInterruption {
    started ? .relock : .exit
  }
}
