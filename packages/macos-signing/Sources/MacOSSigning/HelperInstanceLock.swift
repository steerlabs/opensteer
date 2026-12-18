import Darwin
import Foundation

/// The kernel lock one running instance of a helper holds for its whole life,
/// so only one ever serves the socket. The file is never removed: unlinking a
/// locked file would let the next instance lock a new one beside it.
public enum HelperInstanceLock {
  public enum Failure: Error, Equatable {
    case unavailable
  }

  /// Waits up to `wait` for an instance on its way out. The descriptor it
  /// answers holds the lock until it is closed or the process ends.
  public static func acquire(at url: URL, wait: TimeInterval) throws -> Int32 {
    let descriptor = Darwin.open(url.path, O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard descriptor >= 0 else { throw Failure.unavailable }
    let deadline = ProcessInfo.processInfo.systemUptime + max(0, wait)
    while flock(descriptor, LOCK_EX | LOCK_NB) != 0 {
      let code = errno
      let remaining = deadline - ProcessInfo.processInfo.systemUptime
      guard code == EWOULDBLOCK || code == EINTR, remaining > 0 else {
        Darwin.close(descriptor)
        throw Failure.unavailable
      }
      Thread.sleep(forTimeInterval: min(0.1, remaining))
    }
    return descriptor
  }
}
