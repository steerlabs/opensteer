import CoreGraphics
import Foundation
import LockedUseCore
import Security

enum LockedUseConsoleState: Sendable, Equatable {
  case locked(LockedUseConsoleSession)
  case unlocked(LockedUseConsoleSession)
  case unavailable

  var session: LockedUseConsoleSession? {
    switch self {
    case .locked(let session), .unlocked(let session): return session
    case .unavailable: return nil
    }
  }
}

protocol LockedUseConsoleObserving: Sendable {
  func snapshot() -> LockedUseConsoleState
}

/// A conservative view of the caller's graphical console. The public
/// Security Session id fences fast-user-switching and login replacement; the
/// WindowServer dictionary establishes the user and console state. macOS omits
/// `CGSSessionScreenIsLocked` when the console is unlocked and sets it to
/// boolean `true` when locked; any non-boolean value fails closed as unknown.
struct SystemLockedUseConsoleObserver: LockedUseConsoleObserving {
  func snapshot() -> LockedUseConsoleState {
    var securitySession: SecuritySessionId = noSecuritySession
    var attributes: SessionAttributeBits = []
    guard SessionGetInfo(callerSecuritySession, &securitySession, &attributes) == errSessionSuccess,
      securitySession != noSecuritySession,
      attributes.contains(.sessionHasGraphicAccess),
      !attributes.contains(.sessionIsRemote),
      let values = CGSessionCopyCurrentDictionary() as? [String: Any]
    else { return .unavailable }
    return Self.decode(
      values: values, expectedUserID: UInt32(getuid()), loginID: UInt32(securitySession))
  }

  static func decode(
    values: [String: Any], expectedUserID: UInt32, loginID: UInt32
  ) -> LockedUseConsoleState {
    guard let user = values[kCGSessionUserIDKey as String] as? NSNumber,
      user.uint32Value == expectedUserID,
      values[kCGSessionOnConsoleKey as String] as? Bool == true,
      values[kCGSessionLoginDoneKey as String] as? Bool == true
    else { return .unavailable }

    let locked: Bool
    if let raw = values["CGSSessionScreenIsLocked"] {
      guard let boolean = raw as? NSNumber, CFGetTypeID(boolean) == CFBooleanGetTypeID() else {
        return .unavailable
      }
      locked = CFBooleanGetValue(boolean as CFBoolean)
    } else {
      locked = false
    }

    let session = LockedUseConsoleSession(userID: user.uint32Value, loginID: loginID)
    return locked ? .locked(session) : .unlocked(session)
  }
}
