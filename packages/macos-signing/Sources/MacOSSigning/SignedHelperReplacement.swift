import AppKit
import Darwin
import Foundation

/// The narrow surface used to stop the canonical broker before its bundle is
/// replaced. Retaining the `NSRunningApplication` keeps the application's
/// identity stable while its state changes.
@MainActor
public protocol ReplacementRunningApplication: AnyObject {
  var bundleURL: URL? { get }
  var executableURL: URL? { get }
  var isTerminated: Bool { get }
  var processIdentifier: pid_t { get }
  func terminate() -> Bool
}

extension NSRunningApplication: ReplacementRunningApplication {}

/// Kernel identity of one file. Paths are not identities: a case-insensitive
/// volume may report another spelling of the same item.
public struct ReplacementFileIdentity: Equatable {
  public let device: dev_t
  public let inode: ino_t
  public init(device: dev_t, inode: ino_t) { self.device = device; self.inode = inode }
}

/// `--prepare-replacement`, run by the desktop from the copy of the new broker
/// sealed inside its own bundle before it swaps the installed bundle in.
///
/// It takes no path, pid or requirement from the caller. Only a running
/// broker at this user's canonical path for this build, which passes the
/// compiled check, is asked to quit, and success waits until it has.
@MainActor
public enum SignedHelperReplacement {
  public static let argument = "--prepare-replacement"
  nonisolated public static let gracefulTimeout: TimeInterval = 5
  nonisolated public static let pollInterval: TimeInterval = 0.05


  public static func prepare(bundleIdentifier: String, canonicalBundle: URL, executableName: String, rule: PeerRule) -> Bool {
    prepare(applications: NSRunningApplication.runningApplications(withBundleIdentifier: bundleIdentifier),
      canonicalBundle: canonicalBundle, canonicalExecutable: canonicalBundle.appendingPathComponent("Contents/MacOS/" + executableName),
      currentProcessIdentifier: getpid(), validates: validator(rule, for: bundleIdentifier))
  }

  public static func prepare(
    applications: [any ReplacementRunningApplication],
    canonicalBundle bundleURL: URL,
    canonicalExecutable executableURL: URL,
    currentProcessIdentifier: pid_t,
    timeout: TimeInterval = gracefulTimeout,
    pollInterval: TimeInterval = pollInterval,
    identifies: @MainActor (URL) -> ReplacementFileIdentity? = fileIdentity,
    validates: (any ReplacementRunningApplication) -> Bool
  ) -> Bool {
    guard let canonicalBundle = identity(bundleURL, using: identifies),
      let canonicalExecutable = identity(executableURL, using: identifies)
    else {
      // Nothing is installed there, so nothing there can be running.
      return applications.allSatisfy { $0.isTerminated || $0.processIdentifier == currentProcessIdentifier }
    }
    let active = applications.filter { !$0.isTerminated && $0.processIdentifier != currentProcessIdentifier }
    var candidates: [any ReplacementRunningApplication] = []
    for application in active {
      guard let bundle = identity(application.bundleURL, using: identifies),
        let executable = identity(application.executableURL, using: identifies)
      else { return false }
      if bundle != canonicalBundle && executable != canonicalExecutable { continue }
      candidates.append(application)
    }
    guard
      candidates.allSatisfy({
        identity($0.bundleURL, using: identifies) == canonicalBundle
          && identity($0.executableURL, using: identifies) == canonicalExecutable && validates($0)
      })
    else { return false }

    return end(candidates, timeout: timeout, pollInterval: pollInterval)
  }

  /// Asks every running copy of one app to quit, wherever each was started from, and waits until it
  /// has. A process that carries the identifier and not the signature is nobody's to stop: with
  /// `leavingNone` it is a refusal, before any other is asked, and otherwise it is passed over.
  public static func quit(
    bundleIdentifier: String, rule: PeerRule, leavingNone: Bool, timeout: TimeInterval
  ) -> Bool {
    quit(
      leavingNone: leavingNone, timeout: timeout,
      running: { NSRunningApplication.runningApplications(withBundleIdentifier: bundleIdentifier) },
      validates: validator(rule, for: bundleIdentifier))
  }

  static func quit(
    leavingNone: Bool, timeout: TimeInterval,
    running: () -> [any ReplacementRunningApplication],
    validates: (any ReplacementRunningApplication) -> Bool
  ) -> Bool {
    let active = running().filter { !$0.isTerminated }
    let ours = active.filter { validates($0) }
    if leavingNone, ours.count < active.count { return false }
    guard end(ours, timeout: timeout, pollInterval: pollInterval) else { return false }
    // Looked for again: another may have started meanwhile.
    return !leavingNone || running().allSatisfy { $0.isTerminated }
  }

  private static func validator(_ rule: PeerRule, for bundleIdentifier: String)
    -> (any ReplacementRunningApplication) -> Bool
  {
    let verifier = PeerVerifier(rule: rule, subsystem: bundleIdentifier)
    return { verifier.verify(processIdentifier: $0.processIdentifier) }
  }

  private static func end(
    _ applications: [any ReplacementRunningApplication], timeout: TimeInterval,
    pollInterval: TimeInterval
  ) -> Bool {
    for application in applications where !application.isTerminated {
      if !application.terminate(), !application.isTerminated { return false }
    }
    let deadline = Date().addingTimeInterval(max(0, timeout))
    while applications.contains(where: { !$0.isTerminated }) {
      guard Date() < deadline else { return false }
      RunLoop.current.run(until: min(deadline, Date().addingTimeInterval(max(0.001, pollInterval))))
    }
    return true
  }

  private static func identity(
    _ url: URL?, using identifies: @MainActor (URL) -> ReplacementFileIdentity?
  ) -> ReplacementFileIdentity? {
    guard let url else { return nil }
    return identifies(url.standardizedFileURL)
  }

  public static func fileIdentity(_ url: URL) -> ReplacementFileIdentity? {
    var information = stat()
    let descriptor = url.withUnsafeFileSystemRepresentation { path -> Int32 in
      guard let path else { return -1 }
      return Darwin.open(path, O_RDONLY | O_CLOEXEC)
    }
    guard descriptor >= 0 else { return nil }
    defer { Darwin.close(descriptor) }
    guard Darwin.fstat(descriptor, &information) == 0 else { return nil }
    return ReplacementFileIdentity(device: information.st_dev, inode: information.st_ino)
  }
}
