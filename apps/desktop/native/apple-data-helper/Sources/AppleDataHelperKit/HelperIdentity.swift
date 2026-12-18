import Foundation
import MacOSSigning
import os

/// Who this helper is and where it lives. `OPENSTEER_DEV_TRUST` is compiled in
/// by `scripts/build-apple-data-helper.ts`; nothing reads it at run time.
public enum HelperIdentity {
  public static let executableName = "Opensteer Apple Data"
  public static let subsystem = "com.opensteer.data"

  public static var development: Bool {
    #if OPENSTEER_DEV_TRUST
      true
    #else
      false
    #endif
  }

  public static var bundleIdentifier: String {
    development ? "com.opensteer.data.dev" : "com.opensteer.data"
  }

  /// The app's release, which a plugin session reports as its server version.
  static var version: String {
    Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.0.0"
  }

  private static var support: URL {
    FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(
      "Library/Application Support/Opensteer", isDirectory: true)
  }

  public static var root: URL {
    support.appendingPathComponent(
      development ? "Apple Data (Development)" : "Apple Data", isDirectory: true)
  }

  public static var application: URL {
    root.appendingPathComponent("\(executableName).app", isDirectory: true)
  }

  static var socket: URL { root.appendingPathComponent("ipc.sock") }
  static var instanceLock: URL { root.appendingPathComponent("helper.lock") }
  static var sendRecords: URL { root.appendingPathComponent("imessage-sends.json") }

  /// Where the sends were recorded while Opensteer Computer Use served the
  /// iMessage channel.
  static var earlierSendRecords: URL {
    support.appendingPathComponent("Computer Use/imessage-sends.json")
  }

  /// What the process serving the socket must be: this helper.
  public static var helperRule: PeerRule? { rule(identifier: bundleIdentifier) }

  /// Who may connect to the socket: the desktop app.
  static var desktopRule: PeerRule? { rule(identifier: "com.opensteer.opensteer") }

  private static func rule(identifier: String) -> PeerRule? {
    #if OPENSTEER_DEV_TRUST
      return .sameUser
    #else
      return MacCodeIdentity.requirement(
        teamId: MacCodeIdentity.ownTeamId(), identifiers: [identifier]
      ).map(PeerRule.codeRequirement)
    #endif
  }
}

/// Nothing here ever logs a name, an address, a message or a file: counts,
/// codes and what the process itself is doing are what a line may carry.
enum Log {
  static let lifecycle = Logger(subsystem: HelperIdentity.subsystem, category: "lifecycle")
  static let permissions = Logger(subsystem: HelperIdentity.subsystem, category: "permissions")
}
