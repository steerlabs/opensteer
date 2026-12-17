import Darwin
import Foundation
import LockedUseCore
import MacOSSigning
import Security

private let rightName = "system.login.screensaver"
private let fallbackMechanism = "use-login-window-ui"
private let pluginBundleName = "OpensteerLockedUseAuthorizationPlugin.bundle"
private let pluginIdentifier = "com.opensteer.computer-use.authorization-plugin"
private let installedPlugin = URL(
  fileURLWithPath:
    "/Library/Security/SecurityAgentPlugins/\(pluginBundleName)")

private typealias Status = LockedUseInstallerStatus

private enum ToolError: Error, CustomStringConvertible {
  case message(String)

  var description: String {
    switch self {
    case .message(let text): return text
    }
  }
}

private struct AuthorizationRight {
  var dictionary: [String: Any]
  var branches: [String]

  init(reading name: String = rightName) throws {
    var value: CFDictionary?
    let status = name.withCString { AuthorizationRightGet($0, &value) }
    guard status == errAuthorizationSuccess, let dictionary = value
    else { throw ToolError.message("The screen-unlock authorization rule could not be read.") }
    guard let decoded = dictionary as? [String: Any],
      decoded["class"] as? String == "rule",
      let branches = Self.branches(in: decoded), !branches.isEmpty
    else {
      throw ToolError.message("This Mac uses an unsupported screen-unlock authorization policy.")
    }
    if let kOfN = decoded["k-of-n"],
      !LockedUseAuthorizationValue.isIntegerOne(kOfN)
    {
      throw ToolError.message("This Mac uses an unsupported screen-unlock authorization policy.")
    }
    self.dictionary = decoded
    self.branches = branches
  }

  mutating func install() throws {
    try transform {
      try LockedUseAuthorizationRule.installing(
        before: fallbackMechanism, inPropertyList: $0)
    }
  }

  mutating func uninstall() throws {
    try transform { try LockedUseAuthorizationRule.removing(fromPropertyList: $0) }
    guard !branches.isEmpty else {
      throw ToolError.message("Removing Locked Use would leave no screen-unlock rule.")
    }
  }

  private mutating func transform(_ operation: (Data) throws -> Data) throws {
    let source = try PropertyListSerialization.data(
      fromPropertyList: dictionary, format: .binary, options: 0)
    let transformed = try operation(source)
    guard
      let decoded = try PropertyListSerialization.propertyList(
        from: transformed, options: [], format: nil) as? [String: Any],
      let rules = Self.branches(in: decoded)
    else { throw ToolError.message("The authorization rule transformation was invalid.") }
    dictionary = decoded
    branches = rules
  }

  private static func branches(in dictionary: [String: Any]) -> [String]? {
    if let rule = dictionary["rule"] as? String, !rule.isEmpty { return [rule] }
    if let rules = dictionary["rule"] as? [String], !rules.isEmpty { return rules }
    return nil
  }
}

private enum AuthorizationBranch {
  static let name = LockedUseAuthorizationRule.delegate

  static var definition: [String: Any] {
    [
      "class": "evaluate-mechanisms",
      "comment":
        "Screen-unlock branch that asks Opensteer whether an active Locked Use authorization is pending.",
      "mechanisms": [LockedUseAuthorizationRule.mechanism],
      "shared": true,
      "tries": 1,
      "version": 1,
    ]
  }

  static func read() throws -> [String: Any]? {
    var value: CFDictionary?
    let status = name.withCString { AuthorizationRightGet($0, &value) }
    if status == errAuthorizationDenied { return nil }
    guard status == errAuthorizationSuccess, let value,
      let dictionary = value as? [String: Any]
    else { throw ToolError.message("The Locked Use authorization branch could not be read.") }
    return dictionary
  }

  static func matches(_ dictionary: [String: Any]) -> Bool {
    matches(dictionary, mechanisms: [LockedUseAuthorizationRule.mechanism])
  }

  static func matchesOwned(_ dictionary: [String: Any]) -> Bool {
    matches(dictionary, mechanisms: [LockedUseAuthorizationRule.mechanism])
      || matches(dictionary, mechanisms: [LockedUseAuthorizationRule.legacyMechanism])
  }

  private static func matches(_ dictionary: [String: Any], mechanisms: [String]) -> Bool {
    dictionary["class"] as? String == "evaluate-mechanisms"
      && dictionary["mechanisms"] as? [String] == mechanisms
      && dictionary["shared"].map(LockedUseAuthorizationValue.isBooleanTrue) == true
      && dictionary["tries"].map(LockedUseAuthorizationValue.isIntegerOne) == true
      && dictionary["version"].map(LockedUseAuthorizationValue.isIntegerOne) == true
  }

  static func install(authorization: AuthorizationRef) throws -> Bool {
    if let existing = try read() {
      if matches(existing) { return false }
      guard matchesOwned(existing) else {
        throw ToolError.message(
          "An unrecognized authorization rule occupies the Locked Use branch name.")
      }
      // Upgrade an earlier pre-release mechanism name in place.
      let status = name.withCString {
        AuthorizationRightSet(authorization, $0, definition as CFDictionary, nil, nil, nil)
      }
      guard status == errAuthorizationSuccess, let upgraded = try read(), matches(upgraded) else {
        throw ToolError.message("macOS refused the Locked Use authorization branch update.")
      }
      return false
    }
    let status = name.withCString {
      AuthorizationRightSet(authorization, $0, definition as CFDictionary, nil, nil, nil)
    }
    guard status == errAuthorizationSuccess, let installed = try read(), matches(installed) else {
      throw ToolError.message("macOS refused the Locked Use authorization branch.")
    }
    return true
  }

  static func remove(authorization: AuthorizationRef) throws {
    guard let existing = try read() else { return }
    guard matchesOwned(existing) else {
      throw ToolError.message(
        "The Locked Use authorization branch is not owned by this installation.")
    }
    let status = name.withCString { AuthorizationRightRemove(authorization, $0) }
    guard status == errAuthorizationSuccess, try read() == nil else {
      throw ToolError.message("macOS refused to remove the Locked Use authorization branch.")
    }
  }
}

private func ownTeam() throws -> String {
  guard let team = MacCodeIdentity.ownTeamId() else {
    throw ToolError.message("The Locked Use installer tool is not Developer ID signed.")
  }
  return team
}

private func validatesPlugin(_ url: URL, team: String) -> Bool {
  guard
    let requirementText = MacCodeIdentity.requirement(
      teamId: team, identifiers: [pluginIdentifier])
  else { return false }
  var code: SecStaticCode?
  guard SecStaticCodeCreateWithPath(url as CFURL, [], &code) == errSecSuccess, let code else {
    return false
  }
  var requirement: SecRequirement?
  guard
    SecRequirementCreateWithString(requirementText as CFString, [], &requirement) == errSecSuccess,
    let requirement
  else { return false }
  return SecStaticCodeCheckValidity(
    code, SecCSFlags(rawValue: kSecCSCheckAllArchitectures), requirement)
    == errSecSuccess
}

private func validatedResourceDirectory(_ resourceDirectory: String) throws -> URL {
  guard let executableURL = Bundle.main.executableURL else {
    throw ToolError.message("The Locked Use installer tool location could not be verified.")
  }
  let expected = executableURL.resolvingSymlinksInPath().deletingLastPathComponent()
    .standardizedFileURL
  let requested = URL(fileURLWithPath: resourceDirectory, isDirectory: true)
    .resolvingSymlinksInPath().standardizedFileURL
  guard requested.path == expected.path else {
    throw ToolError.message(
      "The Locked Use resource directory does not match the signed installer.")
  }
  return expected
}

private func pluginSource(resourceDirectory: String) throws -> URL {
  try validatedResourceDirectory(resourceDirectory).appendingPathComponent(pluginBundleName)
}

private func writePolicyBackup(_ dictionary: [String: Any]) {
  let supportDir = URL(
    fileURLWithPath: "/Library/Application Support/OpensteerLockedUse", isDirectory: true)
  let backupDir = supportDir.appendingPathComponent("backups", isDirectory: true)
  for dir in [supportDir, backupDir] {
    var info = stat()
    if lstat(dir.path, &info) == 0 {
      guard info.st_mode & S_IFMT == S_IFDIR else { return }
    } else {
      guard mkdir(dir.path, 0o755) == 0 else { return }
    }
    _ = chown(dir.path, 0, 0)
    _ = chmod(dir.path, 0o755)
  }
  let formatter = ISO8601DateFormatter()
  formatter.formatOptions = [.withYear, .withMonth, .withDay, .withTime]
  let stamp = formatter.string(from: Date()).replacingOccurrences(of: ":", with: "")
  let target = backupDir.appendingPathComponent("\(rightName).\(stamp).plist")
  guard
    let data = try? PropertyListSerialization.data(
      fromPropertyList: dictionary, format: .xml, options: 0)
  else { return }
  if (try? data.write(to: target, options: .atomic)) != nil {
    _ = chown(target.path, 0, 0)
    _ = chmod(target.path, 0o644)
  }
}

private func supportedOS() -> Bool {
  let version = ProcessInfo.processInfo.operatingSystemVersion
  return version.majorVersion > 14 || (version.majorVersion == 14 && version.minorVersion >= 4)
}

private func inspect(resourceDirectory: String) -> Status {
  do {
    guard supportedOS() else {
      return Status(state: "unavailable", detail: "Locked Use requires macOS 14.4 or later.")
    }
    let team = try ownTeam()
    let right = try AuthorizationRight()
    let references = right.branches.filter { $0 == AuthorizationBranch.name }.count
    let branch = try AuthorizationBranch.read()
    let branchValid = branch.map(AuthorizationBranch.matches) ?? false
    let pluginExists = FileManager.default.fileExists(atPath: installedPlugin.path)
    let pluginValid = pluginExists && validatesPlugin(installedPlugin, team: team)
    let source = try pluginSource(resourceDirectory: resourceDirectory)
    let sourceValid = validatesPlugin(source, team: team)
    let sourceRevision = sourceValid ? LockedUsePluginRevision.read(bundleAt: source) : nil
    let installedRevision =
      pluginValid ? LockedUsePluginRevision.read(bundleAt: installedPlugin) : nil
    if references == 0, branch == nil, !pluginExists {
      return Status(
        state: sourceValid ? "disabled" : "unavailable",
        detail: sourceValid
          ? "Locked Use is off."
          : "This build does not contain a valid Locked Use mechanism.")
    }
    guard references == 1, branchValid, pluginValid, sourceValid, sourceRevision != nil else {
      return Status(
        state: "repair-required",
        detail: "Locked Use is only partly installed. Repair or remove it on this Mac.")
    }
    guard installedRevision == sourceRevision else {
      return Status(
        state: "repair-required",
        detail: "This version of Opensteer updates Locked Use. Repair it to keep using it.")
    }
    do {
      _ = try LockedUseAuthorizationRule.installing(
        before: fallbackMechanism, in: right.branches)
      return Status(state: "enabled", detail: "Locked Use is on.")
    } catch {
      return Status(
        state: "repair-required",
        detail: "Locked Use is installed in an unexpected authorization-rule position.")
    }
  } catch {
    return Status(state: "repair-required", detail: String(describing: error))
  }
}

/// The person's one administrator approval is what launched this tool as root.
/// An authorization created by root satisfies `is-root` in `config.modify.` and
/// `config.remove.`, so authd changes the rights database without asking again.
/// The installer's reference would not: authd judges a reference by the process
/// that created it, and admin approval for those rights is never reused, so each
/// rule write would show another prompt.
private func rootAuthorization() throws -> AuthorizationRef {
  guard geteuid() == 0 else {
    throw ToolError.message("Locked Use installation requires administrator authorization.")
  }
  var reference: AuthorizationRef?
  guard AuthorizationCreate(nil, nil, [], &reference) == errAuthorizationSuccess, let reference
  else { throw ToolError.message("macOS could not start the Locked Use authorization.") }
  return reference
}

private func writeRight(_ right: AuthorizationRight, authorization: AuthorizationRef) throws {
  let definition = right.dictionary as CFDictionary
  let status = rightName.withCString {
    AuthorizationRightSet(authorization, $0, definition, nil, nil, nil)
  }
  guard status == errAuthorizationSuccess else {
    throw ToolError.message("macOS refused the screen-unlock authorization-rule change.")
  }
  let confirmed = try AuthorizationRight()
  guard confirmed.branches == right.branches else {
    throw ToolError.message("The screen-unlock authorization rule did not verify after writing.")
  }
}

private func rejectSymbolicLinks(_ root: URL) throws {
  guard
    let enumerator = FileManager.default.enumerator(
      at: root, includingPropertiesForKeys: [.isSymbolicLinkKey],
      options: [])
  else { throw ToolError.message("The Locked Use mechanism could not be inspected.") }
  for case let url as URL in enumerator {
    if try url.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink == true {
      throw ToolError.message("The Locked Use mechanism contains an unsupported symbolic link.")
    }
  }
}

private func secureOwnershipAndModes(_ root: URL) throws {
  var urls = [root]
  guard
    let enumerator = FileManager.default.enumerator(
      at: root, includingPropertiesForKeys: [.isDirectoryKey, .isRegularFileKey],
      options: [])
  else { throw ToolError.message("The Locked Use mechanism could not be secured.") }
  for case let url as URL in enumerator { urls.append(url) }
  for url in urls {
    var information = stat()
    guard lstat(url.path, &information) == 0,
      information.st_mode & S_IFMT == S_IFDIR || information.st_mode & S_IFMT == S_IFREG,
      chown(url.path, 0, 0) == 0
    else { throw ToolError.message("The Locked Use mechanism has unsafe filesystem metadata.") }
    let permissions: mode_t =
      information.st_mode & S_IFMT == S_IFDIR || information.st_mode & 0o111 != 0
      ? 0o755 : 0o644
    guard chmod(url.path, permissions) == 0 else {
      throw ToolError.message("The Locked Use mechanism permissions could not be secured.")
    }
  }
}

private func installPlugin(from source: URL, team: String) throws {
  guard validatesPlugin(source, team: team) else {
    throw ToolError.message("The bundled Locked Use mechanism has an invalid signature.")
  }
  try rejectSymbolicLinks(source)
  let parent = installedPlugin.deletingLastPathComponent()
  let staging = parent.appendingPathComponent(".opensteer-locked-use-\(UUID().uuidString)")
  defer { try? FileManager.default.removeItem(at: staging) }
  try FileManager.default.copyItem(at: source, to: staging)
  try secureOwnershipAndModes(staging)
  guard validatesPlugin(staging, team: team) else {
    throw ToolError.message("The copied Locked Use mechanism failed signature verification.")
  }
  if FileManager.default.fileExists(atPath: installedPlugin.path) {
    guard validatesPlugin(installedPlugin, team: team) else {
      throw ToolError.message(
        "An unrecognized item already occupies the Locked Use mechanism path.")
    }
  }
  try LockedUseFileReplacement.install(staged: staging, at: installedPlugin)
}

private func install(resourceDirectory: String) throws -> Status {
  guard supportedOS() else { throw ToolError.message("Locked Use requires macOS 14.4 or later.") }
  let authorization = try rootAuthorization()
  defer { AuthorizationFree(authorization, []) }
  let team = try ownTeam()
  let original = try AuthorizationRight()
  var right = original
  try right.install()
  let source = try pluginSource(resourceDirectory: resourceDirectory)
  try installPlugin(from: source, team: team)
  if !original.branches.contains(AuthorizationBranch.name) {
    writePolicyBackup(original.dictionary)
  }
  let createdBranch = try AuthorizationBranch.install(authorization: authorization)
  let latest = try AuthorizationRight()
  guard (latest.dictionary as NSDictionary).isEqual(to: original.dictionary) else {
    throw ToolError.message("The Mac’s login policy changed during installation.")
  }
  do {
    try writeRight(right, authorization: authorization)
    let result = inspect(resourceDirectory: resourceDirectory)
    guard result.state == "enabled" else {
      throw ToolError.message(result.detail)
    }
    return result
  } catch {
    let observed = try? AuthorizationRight()
    switch LockedUseAuthorizationRule.rollback(
      original: original.branches, proposed: right.branches, observed: observed?.branches)
    {
    case .keep: throw error
    case .restoreOriginal:
      // Revert only our entry on the latest copy, preserving unrelated keys.
      guard var restored = observed else { throw error }
      try restored.uninstall()
      try writeRight(restored, authorization: authorization)
    case .removeDelegate: break
    }
    if createdBranch, try !AuthorizationRight().branches.contains(AuthorizationBranch.name) {
      try AuthorizationBranch.remove(authorization: authorization)
    }
    throw error
  }
}

private func uninstall(resourceDirectory: String) throws -> Status {
  guard supportedOS() else { throw ToolError.message("Locked Use requires macOS 14.4 or later.") }
  let authorization = try rootAuthorization()
  defer { AuthorizationFree(authorization, []) }
  let team = try ownTeam()
  var right = try AuthorizationRight()
  try right.uninstall()
  try writeRight(right, authorization: authorization)
  // Never remove bytes while any current policy still references them.
  let confirmed = try AuthorizationRight()
  guard !confirmed.branches.contains(AuthorizationBranch.name) else {
    throw ToolError.message("The Locked Use rule is still active, so its branch was kept.")
  }
  try AuthorizationBranch.remove(authorization: authorization)
  if FileManager.default.fileExists(atPath: installedPlugin.path) {
    guard validatesPlugin(installedPlugin, team: team) else {
      throw ToolError.message("The installed Locked Use mechanism has an unrecognized signature.")
    }
    try FileManager.default.removeItem(at: installedPlugin)
  }
  return inspect(resourceDirectory: resourceDirectory)
}

private func emit(_ status: Status) {
  guard let data = try? JSONEncoder().encode(status) else { exit(70) }
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write(Data([0x0A]))
}

do {
  let arguments = CommandLine.arguments
  guard arguments.count == 3, ["install", "status", "uninstall"].contains(arguments[1]) else {
    throw ToolError.message(
      "Usage: LockedUseInstallerTool install|status|uninstall RESOURCE_DIRECTORY")
  }
  switch arguments[1] {
  case "status": emit(inspect(resourceDirectory: arguments[2]))
  case "install": emit(try install(resourceDirectory: arguments[2]))
  default: emit(try uninstall(resourceDirectory: arguments[2]))
  }
} catch {
  FileHandle.standardError.write(Data("\(error)\n".utf8))
  exit(1)
}
