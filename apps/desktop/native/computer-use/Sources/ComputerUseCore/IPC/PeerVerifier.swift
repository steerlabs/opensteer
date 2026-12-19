import MacOSSigning

/// Invariant 2: the helper trusts one peer, **by audit token**. Verification
/// runs on the accepted socket before the first frame — including `hello` — is
/// read, and a peer that fails it is closed without a response, because an
/// answer is itself information.
///
/// The audit token, not the pid, is what identifies the peer: a pid can be
/// reused between the moment the kernel reports it and the moment the code is
/// looked up, and the token names the exact process the socket came from.
public struct PeerVerifier: Sendable {
  private let mode: PeerRequirementMode

  public init(mode: PeerRequirementMode) {
    self.mode = mode
  }

  public func verify(fileDescriptor: Int32) -> Bool {
    switch mode {
    case .refuse: return false
    case .sameUser: return verify(fileDescriptor, rule: .sameUser)
    case .codeRequirement(let text): return verify(fileDescriptor, rule: .codeRequirement(text))
    }
  }

  private func verify(_ fileDescriptor: Int32, rule: PeerRule) -> Bool {
    MacOSSigning.PeerVerifier(rule: rule, subsystem: Log.subsystem)
      .verify(fileDescriptor: fileDescriptor)
  }
}

/// The desktop's reverse check of the already-connected helper socket. The
/// requirement is compiled here and the descriptor is inherited, so neither a
/// path nor a requirement string can be supplied by the process being checked.
public enum HelperPeerVerifier {
  public static let inheritedSocketDescriptor: Int32 = 3
  /// The released helper, and only the released helper: Apple's anchor, the
  /// Developer ID intermediate (`1.2.840.113635.100.6.2.6`) and a Developer
  /// ID Application leaf (`1.2.840.113635.100.6.1.13`) of Opensteer's team.
  /// Without the two markers any certificate of the team would pass —
  /// including an Apple Development one any team member's Mac holds.
  public static var releaseRequirement: String? {
    MacCodeIdentity.requirement(teamId: MacCodeIdentity.ownTeamId(), identifiers: ["com.opensteer.computer-use"])
  }

  static func policy(teamId: String?) -> PeerRequirementMode {
    guard let text = MacCodeIdentity.requirement(teamId: teamId, identifiers: ["com.opensteer.computer-use"])
    else { return .refuse }
    return .codeRequirement(text)
  }

  public static func verifyInheritedSocket() -> Bool {
    #if OPENSTEER_DEV_TRUST
    let mode: PeerRequirementMode = .sameUser
    #else
    let mode = policy(teamId: MacCodeIdentity.ownTeamId())
    #endif
    return PeerVerifier(mode: mode).verify(fileDescriptor: inheritedSocketDescriptor)
  }
}
