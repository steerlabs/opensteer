import Foundation

/// What macOS tells a process started now.
///
/// A running one keeps hearing what held when it started: Screen Recording always, and from macOS
/// 27.3 Accessibility too. So the helper asks a process of its own, the same signed executable,
/// which answers and is gone.
public enum FreshPermissions {
  public static let argument = "--permissions"
  static let timeout: TimeInterval = 3

  /// The child's side: its own answer, as `PermissionsState` is encoded everywhere else.
  public static func answer() -> Data {
    (try? JSONEncoder().encode(Permissions.current())) ?? Data()
  }

  /// Nil when the child could not be started, died, or took too long.
  public static func read() async -> PermissionsState? {
    guard let executable = Bundle.main.executableURL else { return nil }
    return await read(executable: executable, arguments: [argument])
  }

  static func read(
    executable: URL, arguments: [String], timeout: TimeInterval = timeout
  ) async -> PermissionsState? {
    await withCheckedContinuation { continuation in
      let process = Process()
      let output = Pipe()
      let once = ResumeOnce(continuation)
      process.executableURL = executable
      process.arguments = arguments
      process.standardInput = FileHandle.nullDevice
      process.standardOutput = output
      process.standardError = FileHandle.nullDevice
      process.terminationHandler = { process in
        // Far less than a pipe holds, so it is all there once the child has gone.
        let data = try? output.fileHandleForReading.readToEnd()
        once.resume(
          process.terminationStatus == EXIT_SUCCESS
            ? data.flatMap { try? JSONDecoder().decode(PermissionsState.self, from: $0) } : nil)
      }
      do {
        try process.run()
      } catch {
        process.terminationHandler = nil
        once.resume(nil)
        return
      }
      DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + timeout) {
        guard process.isRunning else { return }
        process.terminate()
        once.resume(nil)
        let pid = process.processIdentifier
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 0.2) {
          if process.isRunning { kill(pid, SIGKILL) }
        }
      }
    }
  }
}

private final class ResumeOnce<Value: Sendable>: @unchecked Sendable {
  private let lock = NSLock()
  private var continuation: CheckedContinuation<Value, Never>?

  init(_ continuation: CheckedContinuation<Value, Never>) {
    self.continuation = continuation
  }

  func resume(_ value: Value) {
    let waiting = lock.withLock { () -> CheckedContinuation<Value, Never>? in
      defer { continuation = nil }
      return continuation
    }
    waiting?.resume(returning: value)
  }
}
