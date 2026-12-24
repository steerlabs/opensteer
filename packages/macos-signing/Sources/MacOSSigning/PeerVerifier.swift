import Darwin
import Foundation
import Security

/// Who may be on the other end of a socket. The value a build uses is
/// compiled into the executable by `build-passwords-broker.ts`; nothing
/// reads it from a file, a default or the environment at run time.
public enum PeerRule: Sendable, Equatable {
  /// A code-signing requirement, checked against the peer's audit token, of a process running as
  /// this same user: another person signed in on this Mac runs the same signed app.
  case codeRequirement(String)
  /// A development build: any process running as this same user.
  case sameUser
}

/// Checks a connected Unix socket's peer before a byte is read from it.
///
/// The audit token, not the pid, identifies the peer: a pid can be reused
/// between the moment the kernel reports it and the moment its code is
/// looked up, and the token names the exact process the socket came from.
public struct PeerVerifier: Sendable {
  /// `SOL_LOCAL`, `LOCAL_PEERCRED` and `LOCAL_PEERTOKEN` from `<sys/un.h>`,
  /// spelled out so a change in how Darwin's macros import cannot silently
  /// change which option this asks for.
  private static let solLocal: Int32 = 0
  private static let localPeerCred: Int32 = 0x001
  private static let localPeerToken: Int32 = 0x006

  private let log: HelperIPCLog
  public let rule: PeerRule
  private let user: uid_t?

  /// `user` is who the peer must run as. It is nil only for a part of macOS that runs as a user of
  /// its own, where the code requirement alone says who it is.
  public init(rule: PeerRule, subsystem: String = "com.opensteer.passwords", user: uid_t? = getuid()) {
    log = HelperIPCLog(subsystem: subsystem)
    self.rule = rule
    self.user = user
  }

  public func verify(fileDescriptor: Int32) -> Bool {
    if let user, !runs(fileDescriptor, as: user) { return false }
    switch rule {
    case .sameUser: return user != nil
    case .codeRequirement(let text): return satisfies(fileDescriptor, requirement: text)
    }
  }

  /// The same of a running process, by the audit token macOS has for it now: what is checked is that
  /// one process and the program it runs, never another that took its pid.
  public func verify(processIdentifier: pid_t) -> Bool {
    guard let token = Self.token(of: processIdentifier) else {
      log.peer.error("Could not read a process's audit token.")
      return false
    }
    if let user, token.val.1 != user { return false }
    switch rule {
    case .sameUser: return user != nil
    case .codeRequirement(let text): return satisfies(token, requirement: text)
    }
  }

  static func token(of processIdentifier: pid_t) -> audit_token_t? {
    var name = mach_port_name_t()
    guard task_name_for_pid(mach_task_self_, processIdentifier, &name) == KERN_SUCCESS else { return nil }
    defer { mach_port_deallocate(mach_task_self_, name) }
    var token = audit_token_t()
    let words = MemoryLayout<audit_token_t>.size / MemoryLayout<integer_t>.size
    var count = mach_msg_type_number_t(words)
    let status = withUnsafeMutablePointer(to: &token) { pointer in
      pointer.withMemoryRebound(to: integer_t.self, capacity: words) {
        task_info(name, task_flavor_t(TASK_AUDIT_TOKEN), $0, &count)
      }
    }
    return status == KERN_SUCCESS ? token : nil
  }

  private func runs(_ descriptor: Int32, as user: uid_t) -> Bool {
    var credentials = xucred()
    var size = socklen_t(MemoryLayout<xucred>.size)
    let status = withUnsafeMutablePointer(to: &credentials) { pointer in
      getsockopt(descriptor, Self.solLocal, Self.localPeerCred, pointer, &size)
    }
    guard status == 0, credentials.cr_version == UInt32(XUCRED_VERSION) else {
      log.peer.error("Could not read the peer's credentials.")
      return false
    }
    guard credentials.cr_uid == user else {
      log.peer.error("Refused a connection from another user.")
      return false
    }
    return true
  }

  private func satisfies(_ descriptor: Int32, requirement text: String) -> Bool {
    var token = audit_token_t()
    var size = socklen_t(MemoryLayout<audit_token_t>.size)
    let status = withUnsafeMutablePointer(to: &token) { pointer in
      getsockopt(descriptor, Self.solLocal, Self.localPeerToken, pointer, &size)
    }
    guard status == 0, size == socklen_t(MemoryLayout<audit_token_t>.size) else {
      log.peer.error("Could not read the peer's audit token.")
      return false
    }
    return satisfies(token, requirement: text)
  }

  private func satisfies(_ token: audit_token_t, requirement text: String) -> Bool {
    let tokenData = withUnsafeBytes(of: token) { Data($0) }
    let attributes = [kSecGuestAttributeAudit: tokenData as CFData] as CFDictionary
    var guest: SecCode?
    guard SecCodeCopyGuestWithAttributes(nil, attributes, [], &guest) == errSecSuccess, let guest else {
      log.peer.error("Refused a peer whose code could not be identified.")
      return false
    }
    var requirement: SecRequirement?
    guard SecRequirementCreateWithString(text as CFString, [], &requirement) == errSecSuccess, let requirement else {
      // A requirement the broker cannot compile is a broken build; it refuses
      // every peer rather than accepting any.
      log.peer.fault("The compiled peer requirement is not a valid requirement string.")
      return false
    }
    guard SecCodeCheckValidity(guest, [], requirement) == errSecSuccess else {
      log.peer.error("Refused a peer that does not satisfy the requirement.")
      return false
    }
    return true
  }
}

/// `--verify-peer`: the desktop's reverse check. The desktop connects to the
/// broker's socket and runs the broker sealed inside its own app with that
/// connection as descriptor 3; this exits 0 only when the process serving the
/// socket is this build's broker. Neither a path nor a requirement can be
/// supplied by the process being checked.
public enum InheritedSocketVerifier {
  public static let argument = "--verify-peer"
  public static let descriptor: Int32 = 3

  public static func verify(rule: PeerRule, descriptor: Int32 = descriptor, subsystem: String = "com.opensteer.passwords") -> Bool {
    let log = HelperIPCLog(subsystem: subsystem)
    var information = stat()
    guard fstat(descriptor, &information) == 0, information.st_mode & S_IFMT == S_IFSOCK else {
      log.peer.error("The inherited descriptor is not a socket.")
      return false
    }
    return PeerVerifier(rule: rule, subsystem: subsystem).verify(fileDescriptor: descriptor)
  }
}
