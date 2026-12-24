import Darwin
import Foundation
import MacOSSigning
import os

/// Which plugin this process is and where it lives, all from its signed bundle identifier.
/// `OPENSTEER_DEV_TRUST` is compiled in by `scripts/mac-plugins/build.ts`; nothing reads it at run
/// time.
public struct PluginAppIdentity: Sendable {
  /// `pluginAppBundlePrefix` in `packages/protocol`.
  static let prefix = "com.opensteer.plugin."
  /// The oldest Opensteer these apps answer: the first release whose packaged app takes no
  /// source-build setting. No app is built for release with a number that has not shipped
  /// (`scripts/mac-plugins/safe-caller.ts`), and `docs/releases.md` says when it changes.
  static let minimumDesktopVersion = "0.2.99"

  public let bundleIdentifier: String
  /// `systemHome`, spelled without a link, so that every path opened below it can refuse one.
  public let home: URL
  private let plugins: URL

  init?(bundleIdentifier: String?, home: URL = PluginAppIdentity.systemHome) {
    guard let bundleIdentifier, bundleIdentifier.hasPrefix(Self.prefix),
      bundleIdentifier.count > Self.prefix.count
    else { return nil }
    self.bundleIdentifier = bundleIdentifier
    self.home = home
    plugins = home.appendingPathComponent(
      "Library/Application Support/Opensteer/Plugins", isDirectory: true)
  }

  /// This app's own, or nil outside one: a test runner has no plugin to be.
  public static let current = PluginAppIdentity(bundleIdentifier: Bundle.main.bundleIdentifier)

  /// This person's home folder, from macOS. Foundation's follows the environment, which is whoever
  /// starts the app's to choose.
  public static var systemHome: URL {
    guard let person = getpwuid(getuid()), let real = realpath(person.pointee.pw_dir, nil) else {
      preconditionFailure("This person has no home folder.")
    }
    defer { free(real) }
    return URL(fileURLWithPath: String(cString: real), isDirectory: true)
  }

  /// The plugin's key: `apple-calendar`.
  var id: String { String(bundleIdentifier.dropFirst(Self.prefix.count)) }

  /// Everything this plugin keeps on the Mac, its app included. Removing the plugin removes it.
  public var folder: URL { plugins.appendingPathComponent(bundleIdentifier, isDirectory: true) }

  /// The one folder files cross this app's edge through (`pluginAppFilesFolder` in
  /// `packages/protocol`).
  public var files: URL { folder.appendingPathComponent("Files", isDirectory: true) }

  /// Beside the folders rather than in one: a Unix socket's path has 104 bytes.
  var socket: URL { plugins.appendingPathComponent("\(id).sock") }

  /// Held by the one running instance for its whole life.
  var instanceLock: URL { folder.appendingPathComponent("running.lock") }

  /// Closes both folders, which the desktop made, to everyone else. One reached through a link is
  /// not the desktop's.
  func secureFolders() throws {
    for folder in [plugins, folder] {
      let opened = open(folder.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_CLOEXEC)
      guard opened >= 0 else { throw HelperInstanceLock.Failure.unavailable }
      defer { close(opened) }
      guard fchmod(opened, 0o700) == 0 else { throw HelperInstanceLock.Failure.unavailable }
    }
  }

  /// Who may connect: this user's own Opensteer.
  static var callerRule: PeerRule? {
    #if OPENSTEER_DEV_TRUST
      return .sameUser
    #else
      return MacCodeIdentity.requirement(
        teamId: MacCodeIdentity.ownTeamId(), identifiers: ["com.opensteer.opensteer"],
        minimumVersion: minimumDesktopVersion
      ).map(PeerRule.codeRequirement)
    #endif
  }
}

/// Nothing here ever logs a name, an address, a message or a file: codes, and what the process
/// itself is doing, are what a line may carry.
enum Log {
  static let lifecycle = Logger(
    subsystem: PluginAppIdentity.current?.bundleIdentifier ?? "com.opensteer.plugin",
    category: "lifecycle")
}
