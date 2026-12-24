import Foundation
import Security

public enum MacCodeIdentity {
  /// A missing, invalid or ad-hoc self signature never supplies release authority.
  public static func ownTeamId() -> String? {
    var code: SecCode?
    guard SecCodeCopySelf([], &code) == errSecSuccess, let code,
      SecCodeCheckValidity(code, [], nil) == errSecSuccess
    else { return nil }
    var staticCode: SecStaticCode?
    guard SecCodeCopyStaticCode(code, [], &staticCode) == errSecSuccess, let staticCode else { return nil }
    var information: CFDictionary?
    guard SecCodeCopySigningInformation(staticCode, SecCSFlags(rawValue: kSecCSSigningInformation), &information) == errSecSuccess,
      let values = information as? [String: Any],
      let flags = values[kSecCodeInfoFlags as String] as? NSNumber,
      flags.uint32Value & 0x00000002 == 0,
      let team = values[kSecCodeInfoTeamIdentifier as String] as? String,
      validTeam(team)
    else { return nil }
    return team
  }

  /// Public for fixture identities in host-safe tests; production passes ownTeamId().
  /// `minimumVersion` is the oldest `CFBundleShortVersionString` that satisfies it, compared as
  /// numbers; `build` is the one `CFBundleVersion` that does.
  public static func requirement(
    teamId: String?, identifiers: [String], minimumVersion: String? = nil, build: String? = nil
  ) -> String? {
    guard let teamId, validTeam(teamId),
      let code = named(identifiers, minimumVersion: minimumVersion, build: build)
    else { return nil }
    return "anchor apple generic "
      + "and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ "
      + "and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ "
      + "and certificate leaf[subject.OU] = \"\(teamId)\" and \(code)"
  }

  /// The same of code whoever signed it, which is all a development build can ask.
  public static func named(
    _ identifiers: [String], minimumVersion: String? = nil, build: String? = nil
  ) -> String? {
    guard !identifiers.isEmpty,
      identifiers.allSatisfy({ $0.range(of: "^[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)+$", options: .regularExpression) != nil })
    else { return nil }
    if let minimumVersion,
      minimumVersion.range(of: "^[0-9]+(?:\\.[0-9]+)*$", options: .regularExpression) == nil
    { return nil }
    if let build, build.range(of: "^[0-9]+$", options: .regularExpression) == nil { return nil }
    let version = (minimumVersion.map { " and info [CFBundleShortVersionString] >= \"\($0)\"" } ?? "")
      + (build.map { " and info [CFBundleVersion] = \"\($0)\"" } ?? "")
    let peers = identifiers.map { "identifier \"\($0)\"" }.joined(separator: " or ")
    return "(\(peers))\(version)"
  }

  private static func validTeam(_ team: String) -> Bool {
    team.range(of: "^[A-Z0-9]{10}$", options: .regularExpression) != nil
  }
}
