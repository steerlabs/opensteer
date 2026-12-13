import Darwin
import Foundation

/// Installs a staged item without first removing a working installation.
///
/// Both URLs must share a filesystem. When a destination already exists,
/// `RENAME_SWAP` either exchanges the two names atomically or leaves both names
/// unchanged. The caller may therefore retry or repair without losing the
/// previous installation.
public enum LockedUseFileReplacement {
  public static func install(staged: URL, at destination: URL) throws {
    try install(staged: staged, at: destination, fileManager: .default) { source, target in
      let result = source.path.withCString { sourcePath in
        target.path.withCString { targetPath in
          renameatx_np(
            AT_FDCWD,
            sourcePath,
            AT_FDCWD,
            targetPath,
            UInt32(RENAME_SWAP))
        }
      }
      guard result == 0 else {
        throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
      }
    }
  }

  typealias AtomicSwap = (URL, URL) throws -> Void

  static func install(
    staged: URL,
    at destination: URL,
    fileManager: FileManager,
    atomicSwap: AtomicSwap
  ) throws {
    guard fileManager.fileExists(atPath: destination.path) else {
      try fileManager.moveItem(at: staged, to: destination)
      return
    }

    try atomicSwap(staged, destination)
    // After the swap, the old installation is at the staging URL. Its cleanup
    // is not part of the commit and must not turn a successful replacement into
    // a reported installation failure.
    try? fileManager.removeItem(at: staged)
  }
}
