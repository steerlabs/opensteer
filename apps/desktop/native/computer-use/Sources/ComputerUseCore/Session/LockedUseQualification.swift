import Foundation
import LockedUseCore
import MacOSSigning
import Security

protocol LockedUseQualifying: Sendable {
  /// Everything, signatures included. The only answer that may precede a lease or its use.
  func isCurrent() -> Bool
  /// What the signatures were verified on; nil when either bundle is missing or unreadable.
  func files() -> LockedUseBundleFiles?
  func ruleIsInstalled() -> Bool
}

/// Identity, size and times of every file in the signed bundles.
///
/// A writer can set a file's modification time back, but not its status change time. A write through
/// a memory map shows only once it is flushed, and a symbolic link is compared, not what it names.
/// This is no substitute for a signature: it lets an idle helper keep advertising what it last
/// verified, for a while. That gives nothing to someone who can write these files. The plug-in's
/// belong to root, who can edit the authorization rule itself. The guardian's belong to the user,
/// and a changed guardian fails the full check that precedes every lease.
struct LockedUseBundleFiles: Equatable, Sendable {
  private struct File: Equatable {
    let path: String
    let device: dev_t
    let inode: ino_t
    let mode: mode_t
    let size: off_t
    let modified: [Int]
    let changed: [Int]

    init?(_ url: URL) {
      var information = stat()
      guard lstat(url.path, &information) == 0 else { return nil }
      path = url.path
      device = information.st_dev
      inode = information.st_ino
      mode = information.st_mode
      size = information.st_size
      modified = [information.st_mtimespec.tv_sec, information.st_mtimespec.tv_nsec]
      changed = [information.st_ctimespec.tv_sec, information.st_ctimespec.tv_nsec]
    }
  }
  private let files: [File]

  init?(bundles: [URL]) {
    var files: [File] = []
    for bundle in bundles {
      guard let paths = try? FileManager.default.subpathsOfDirectory(atPath: bundle.path) else {
        return nil
      }
      for path in [""] + paths.sorted() {
        guard let file = File(path.isEmpty ? bundle : bundle.appendingPathComponent(path)) else {
          return nil
        }
        files.append(file)
      }
    }
    self.files = files
  }
}

struct LockedUseQualification: LockedUseQualifying {
  static let guardianIdentifier = "com.opensteer.computer-use.guardian"
  static let pluginIdentifier = "com.opensteer.computer-use.authorization-plugin"
  static let pluginURL = URL(
    fileURLWithPath:
      "/Library/Security/SecurityAgentPlugins/OpensteerLockedUseAuthorizationPlugin.bundle")

  let guardianExecutable: URL
  let guardianRequirement: String
  private let pluginRequirement: String
  private let expectedPluginRevision: String

  static func current(bundle: Bundle = .main) -> LockedUseQualification? {
    let version = ProcessInfo.processInfo.operatingSystemVersion
    guard version.majorVersion > 14 || (version.majorVersion == 14 && version.minorVersion >= 4),
      let team = MacCodeIdentity.ownTeamId(),
      let guardianRequirement = MacCodeIdentity.requirement(
        teamId: team, identifiers: [guardianIdentifier]),
      let pluginRequirement = MacCodeIdentity.requirement(
        teamId: team, identifiers: [pluginIdentifier]),
      let expectedPluginRevision = LockedUsePluginRevision.validated(
        bundle.object(forInfoDictionaryKey: LockedUsePluginRevision.infoKey))
    else { return nil }
    let guardian = bundle.bundleURL.appendingPathComponent(
      "Contents/Helpers/Opensteer Locked Use Guardian.app/Contents/MacOS/Opensteer Locked Use Guardian"
    )
    let qualification = LockedUseQualification(
      guardianExecutable: guardian, guardianRequirement: guardianRequirement,
      pluginRequirement: pluginRequirement, expectedPluginRevision: expectedPluginRevision)
    return qualification.isCurrent() ? qualification : nil
  }

  /// Installation is mutable system state. A successful hello is a discovery
  /// hint, not an authorization decision, so every new lease rechecks the
  /// signed nested guardian, installed plug-in, OS floor and complete rule.
  func isCurrent() -> Bool {
    let version = ProcessInfo.processInfo.operatingSystemVersion
    return (version.majorVersion > 14 || (version.majorVersion == 14 && version.minorVersion >= 4))
      && Self.validates(guardianExecutable, requirement: guardianRequirement)
      && Self.validates(Self.pluginURL, requirement: pluginRequirement)
      && LockedUsePluginRevision.read(bundleAt: Self.pluginURL) == expectedPluginRevision
      && ruleIsInstalled()
  }

  func files() -> LockedUseBundleFiles? {
    LockedUseBundleFiles(bundles: Self.bundles(guardianExecutable: guardianExecutable))
  }

  /// Every bundle whose signature `isCurrent` verifies.
  static func bundles(guardianExecutable: URL) -> [URL] {
    // Contents/MacOS/<executable>, inside the guardian's own bundle.
    let guardian = guardianExecutable.deletingLastPathComponent().deletingLastPathComponent()
      .deletingLastPathComponent()
    return [guardian, pluginURL]
  }

  private static func validates(_ url: URL, requirement text: String) -> Bool {
    var code: SecStaticCode?
    guard SecStaticCodeCreateWithPath(url as CFURL, [], &code) == errSecSuccess, let code else {
      return false
    }
    var requirement: SecRequirement?
    guard SecRequirementCreateWithString(text as CFString, [], &requirement) == errSecSuccess,
      let requirement
    else { return false }
    return SecStaticCodeCheckValidity(
      code, SecCSFlags(rawValue: kSecCSCheckAllArchitectures), requirement) == errSecSuccess
  }

  func ruleIsInstalled() -> Bool {
    guard let values = Self.authorizationRight(named: "system.login.screensaver"),
      values["class"] as? String == "rule",
      values["k-of-n"].map(LockedUseAuthorizationValue.isIntegerOne) == true,
      let rules = values["rule"] as? [String],
      let branch = rules.firstIndex(of: LockedUseAuthorizationRule.delegate),
      let fallback = rules.firstIndex(of: "use-login-window-ui"),
      rules.filter({ $0 == LockedUseAuthorizationRule.delegate }).count == 1,
      branch < fallback,
      let delegate = Self.authorizationRight(named: LockedUseAuthorizationRule.delegate),
      delegate["class"] as? String == "evaluate-mechanisms",
      delegate["mechanisms"] as? [String] == [LockedUseAuthorizationRule.mechanism],
      delegate["shared"].map(LockedUseAuthorizationValue.isBooleanTrue) == true,
      delegate["tries"].map(LockedUseAuthorizationValue.isIntegerOne) == true,
      delegate["version"].map(LockedUseAuthorizationValue.isIntegerOne) == true
    else { return false }
    return true
  }

  private static func authorizationRight(named name: String) -> [String: Any]? {
    var definition: CFDictionary?
    let status = name.withCString { AuthorizationRightGet($0, &definition) }
    guard status == errAuthorizationSuccess else { return nil }
    return definition as? [String: Any]
  }
}
