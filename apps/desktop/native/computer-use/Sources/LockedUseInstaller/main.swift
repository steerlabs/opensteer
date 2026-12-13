import AuthorizationExecuteShim
import Darwin
import Foundation
import MacOSSigning
import Security

private let toolName = "OpensteerLockedUseInstallerTool"
private let toolIdentifier = "com.opensteer.computer-use.locked-use-installer-tool"
private let maximumOutputBytes = 64 * 1_024

private enum InstallerError: Error, CustomStringConvertible {
  case message(String)
  var description: String {
    switch self {
    case .message(let text): return text
    }
  }
}

private struct Status: Decodable {
  let state: String
  let detail: String?
}

private func resources() throws -> URL {
  guard let url = Bundle.main.resourceURL else {
    throw InstallerError.message("The Locked Use installer has no signed resources.")
  }
  return url
}

private func toolURL() throws -> URL {
  try resources().appendingPathComponent(toolName)
}

private func verifyTool(_ url: URL) throws {
  guard let team = MacCodeIdentity.ownTeamId(),
    let requirementText = MacCodeIdentity.requirement(teamId: team, identifiers: [toolIdentifier])
  else { throw InstallerError.message("The Locked Use installer is not Developer ID signed.") }
  var code: SecStaticCode?
  guard SecStaticCodeCreateWithPath(url as CFURL, [], &code) == errSecSuccess, let code else {
    throw InstallerError.message("The privileged Locked Use tool is missing.")
  }
  var requirement: SecRequirement?
  guard
    SecRequirementCreateWithString(requirementText as CFString, [], &requirement)
      == errSecSuccess, let requirement,
    SecStaticCodeCheckValidity(code, SecCSFlags(rawValue: kSecCSCheckAllArchitectures), requirement)
      == errSecSuccess
  else { throw InstallerError.message("The privileged Locked Use tool has an invalid signature.") }
}

private func validate(_ data: Data) throws -> Data {
  guard data.count <= maximumOutputBytes,
    let status = try? JSONDecoder().decode(Status.self, from: data),
    ["disabled", "enabled", "repair-required", "unavailable"].contains(status.state),
    (status.detail?.count ?? 0) <= 500
  else { throw InstallerError.message("The Locked Use tool returned an unreadable answer.") }
  return data
}

private func status(_ tool: URL, resources: URL) throws -> Data {
  let process = Process()
  let output = Pipe()
  let errors = Pipe()
  process.executableURL = tool
  process.arguments = ["status", resources.path]
  process.standardOutput = output
  process.standardError = errors
  try process.run()
  process.waitUntilExit()
  let stdout = output.fileHandleForReading.readDataToEndOfFile()
  let stderr = errors.fileHandleForReading.readDataToEndOfFile()
  guard process.terminationReason == .exit, process.terminationStatus == 0 else {
    throw InstallerError.message(
      String(data: stderr.prefix(4_096), encoding: .utf8) ?? "Locked Use status failed.")
  }
  return try validate(stdout)
}

private func authorizedChange(_ command: String, tool: URL, resources: URL) throws -> Data {
  var authorization: AuthorizationRef?
  guard AuthorizationCreate(nil, nil, [], &authorization) == errAuthorizationSuccess,
    let authorization
  else { throw InstallerError.message("macOS could not start administrator authorization.") }
  defer { AuthorizationFree(authorization, []) }

  let toolPath = tool.path
  let pathBytes = Array(toolPath.utf8CString)
  let copied = kAuthorizationRightExecute.withCString { rightName in
    pathBytes.withUnsafeBytes { raw -> OSStatus in
      var item = AuthorizationItem(
        name: rightName,
        valueLength: raw.count,
        value: UnsafeMutableRawPointer(mutating: raw.baseAddress), flags: 0)
      return withUnsafeMutablePointer(to: &item) { pointer in
        var rights = AuthorizationRights(count: 1, items: pointer)
        return AuthorizationCopyRights(
          authorization, &rights, nil,
          [.interactionAllowed, .extendRights, .preAuthorize], nil)
      }
    }
  }
  guard copied == errAuthorizationSuccess else {
    if copied == errAuthorizationCanceled {
      throw InstallerError.message("Administrator authorization was cancelled.")
    }
    throw InstallerError.message("macOS refused administrator authorization for Locked Use.")
  }

  let arguments = UnsafeMutablePointer<UnsafeMutablePointer<CChar>?>.allocate(capacity: 3)
  arguments.initialize(repeating: nil, count: 3)
  arguments[0] = strdup(command)
  arguments[1] = strdup(resources.path)
  defer {
    free(arguments[0])
    free(arguments[1])
    arguments.deinitialize(count: 3)
    arguments.deallocate()
  }
  // The administrator prompt can stay open across an app update. Check the
  // executable again after the prompt, immediately before requesting launch.
  try verifyTool(tool)
  var pipe: UnsafeMutablePointer<FILE>?
  let executed = toolPath.withCString { toolPathPointer -> OSStatus in
    OpensteerAuthorizationExecuteWithPrivileges(
      authorization, toolPathPointer, arguments, &pipe)
  }
  guard executed == errAuthorizationSuccess, let pipe else {
    throw InstallerError.message("The privileged Locked Use tool could not start.")
  }
  let descriptor = fileno(pipe)
  let output = FileHandle(fileDescriptor: descriptor, closeOnDealloc: false).readDataToEndOfFile()
  fclose(pipe)
  return try validate(output)
}

do {
  guard CommandLine.arguments.count == 2,
    ["install", "status", "uninstall"].contains(CommandLine.arguments[1])
  else { throw InstallerError.message("Usage: LockedUseInstaller install|status|uninstall") }
  let resourceURL = try resources()
  let tool = try toolURL()
  try verifyTool(tool)
  let answer =
    CommandLine.arguments[1] == "status"
    ? try status(tool, resources: resourceURL)
    : try authorizedChange(CommandLine.arguments[1], tool: tool, resources: resourceURL)
  FileHandle.standardOutput.write(answer)
  if answer.last != 0x0A { FileHandle.standardOutput.write(Data([0x0A])) }
} catch {
  FileHandle.standardError.write(Data("\(error)\n".utf8))
  exit(1)
}
