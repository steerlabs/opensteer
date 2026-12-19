import Foundation
import OpensteerAppleData

/// This process's own Full Disk Access, which macOS gives no way to ask for or read: a gated open
/// is the only honest probe. `~/.Trash` exists for every account and only this grant gates it.
enum FullDiskAccess {
  static func state() -> DataGrantState {
    let trash = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".Trash").path
    let descriptor = open(trash, O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
    if descriptor >= 0 {
      close(descriptor)
      return .granted
    }
    return errno == EPERM ? .denied : .unknown
  }
}

/// The grants as a new process of this helper has them: a child of it is the same app to macOS,
/// and sees a switch the person turned on after this one started.
public enum FreshGrants {
  /// The argument that makes the helper print what it was given and quit.
  public static let argument = "--held-grants"
  private static let timeout: TimeInterval = 2

  /// The child's side.
  public static func answer() -> Data {
    (try? JSONEncoder().encode(DataGrantReader.heldByThisProcess())) ?? Data()
  }

  /// Empty when the child could not be started, died, or took too long.
  static func read() async -> Set<DataGrant> {
    // Only the helper app is the same app to macOS as its child; any other
    // process (a test runner) would ask about something else entirely.
    guard Bundle.main.bundleIdentifier == HelperIdentity.bundleIdentifier,
      let executable = Bundle.main.executableURL
    else { return [] }
    return await Blocking.run {
      let process = Process()
      process.executableURL = executable
      process.arguments = [argument]
      let output = Pipe()
      process.standardInput = FileHandle.nullDevice
      process.standardOutput = output
      process.standardError = FileHandle.nullDevice
      let exited = DispatchSemaphore(value: 0)
      process.terminationHandler = { _ in exited.signal() }
      do { try process.run() } catch { return [] }
      guard exited.wait(timeout: .now() + timeout) == .success else {
        process.terminate()
        if exited.wait(timeout: .now() + 0.2) != .success, process.isRunning {
          kill(process.processIdentifier, SIGKILL)
        }
        return []
      }
      guard process.terminationStatus == EXIT_SUCCESS,
        let said = try? output.fileHandleForReading.readToEnd()
      else { return [] }
      return (try? JSONDecoder().decode(Set<DataGrant>.self, from: said)) ?? []
    }
  }
}

/// Grants the person switched on in System Settings after this process started.
///
/// macOS applies them to a process from its next launch: until then this one
/// stays refused however long the switch has been on. A refusal therefore asks
/// a fresh child, once a second at most; a child that holds the grant means
/// this process is the only thing still without it, so the helper restarts as
/// soon as nothing is under way. Until it has, the grant reads as this process
/// has it — denied — so nothing reports success before a read can succeed.
actor GrantsAfterLaunch {
  static let shared = GrantsAfterLaunch(fresh: FreshGrants.read)

  private let readFresh: @Sendable () async -> Set<DataGrant>
  private let interval: TimeInterval
  private let now: @Sendable () -> Date
  private var last: (at: Date, held: Set<DataGrant>)?
  private var reading: Task<Set<DataGrant>, Never>?
  private var found: (@Sendable () -> Void)?
  /// Given, and of no use to this process until it restarts.
  private(set) var awaitingRestart: Set<DataGrant> = []

  init(
    fresh: @escaping @Sendable () async -> Set<DataGrant>,
    interval: TimeInterval = 1,
    now: @escaping @Sendable () -> Date = { Date() }
  ) {
    readFresh = fresh
    self.interval = interval
    self.now = now
  }

  /// Called once, the first time a grant is found to have arrived after launch.
  func whenFound(_ handler: @escaping @Sendable () -> Void) {
    found = handler
    if !awaitingRestart.isEmpty { handler() }
  }

  /// Looks for a grant this process was just refused.
  func look(for grant: DataGrant) async {
    guard !awaitingRestart.contains(grant), await held().contains(grant) else { return }
    // Another read may have found one while this one waited on the child.
    if awaitingRestart.isEmpty { found?() }
    awaitingRestart.insert(grant)
  }

  private func held() async -> Set<DataGrant> {
    if let reading { return await reading.value }
    if let last, now().timeIntervalSince(last.at) < interval { return last.held }
    let readFresh = self.readFresh
    let task = Task { await readFresh() }
    reading = task
    let held = await task.value
    reading = nil
    last = (now(), held)
    return held
  }
}
