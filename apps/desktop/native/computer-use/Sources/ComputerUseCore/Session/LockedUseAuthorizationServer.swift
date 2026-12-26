import Darwin
import Foundation
import LockedUseCore
import MacOSSigning

protocol LockedUseAuthorizationArming: Sendable {
  func arm(_ attempt: LockedUseAuthorizationAttempt)
  /// Disarms one attempt, or whichever is armed.
  func disarm(_ attempt: LockedUseAuthorizationAttempt?)
}

/// The only process accepted here is Apple's authorization host. Even that
/// peer receives one bit for one currently armed attempt; it cannot name a
/// lease, replay an old lease, or turn availability into authority.
final class LockedUseAuthorizationServer: LockedUseAuthorizationArming, @unchecked Sendable {
  static let directoryPath = "/tmp/com.opensteer.locked-use"
  static let socketPath = directoryPath + "/authorization.sock"
  private static let request = Data("OPENSTEER_LOCKED_USE_V1\n".utf8)
  private static let allow = Data("ALLOW\n".utf8)
  private static let deny = Data("DENY\n".utf8)
  private static let authorizationHostRequirement =
    "anchor apple and ("
    + "identifier \"com.apple.SecurityAgent\" or "
    + "identifier \"com.apple.SecurityAgentHelper.arm64\" or "
    + "identifier \"com.apple.SecurityAgentHelper.x86_64\" or "
    + "identifier \"com.apple.authorizationhost\" or "
    + "identifier \"com.apple.authorizationhosthelper.arm64\" or "
    + "identifier \"com.apple.authorizationhosthelper.x86_64\" or "
    + "identifier \"com.apple.LocalAuthenticationRemoteService\")"

  private struct Armed {
    let attempt: LockedUseAuthorizationAttempt
    let console: LockedUseConsoleSession
  }

  private let coordinator: LockedUseCoordinator
  // macOS runs its authorization hosts as a user of their own.
  private let verifier = MacOSSigning.PeerVerifier(
    rule: .codeRequirement(authorizationHostRequirement),
    subsystem: "com.opensteer.computer-use.locked-use.authorization", user: nil)
  private let queue = DispatchQueue(
    label: "com.opensteer.computer-use.locked-use.authorization", qos: .userInitiated)
  private let lock = NSLock()
  private var armed: Armed?
  private var source: DispatchSourceRead?
  private var descriptor: Int32 = -1

  init(coordinator: LockedUseCoordinator) throws {
    self.coordinator = coordinator
    try Self.prepareDirectory()
    try Self.removeOwnedStaleSocket()

    let socket = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
    guard socket >= 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
    descriptor = socket
    do {
      var noSignal: Int32 = 1
      _ = setsockopt(
        socket, SOL_SOCKET, SO_NOSIGPIPE, &noSignal,
        socklen_t(MemoryLayout<Int32>.size))
      let flags = fcntl(socket, F_GETFL)
      guard flags >= 0, fcntl(socket, F_SETFL, flags | O_NONBLOCK) == 0 else {
        throw POSIXError(.init(rawValue: errno) ?? .EIO)
      }
      var address = sockaddr_un()
      address.sun_family = sa_family_t(AF_UNIX)
      let path = Array(Self.socketPath.utf8CString)
      guard path.count <= MemoryLayout.size(ofValue: address.sun_path) else {
        throw POSIXError(.ENAMETOOLONG)
      }
      withUnsafeMutableBytes(of: &address.sun_path) { raw in
        raw.initializeMemory(as: UInt8.self, repeating: 0)
        path.withUnsafeBytes { source in raw.copyBytes(from: source) }
      }
      let bound = withUnsafePointer(to: &address) { pointer in
        pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
          Darwin.bind(socket, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
        }
      }
      guard bound == 0, chmod(Self.socketPath, 0o666) == 0,
        Darwin.listen(socket, 4) == 0
      else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
    } catch {
      Darwin.close(socket)
      descriptor = -1
      _ = unlink(Self.socketPath)
      throw error
    }

    let source = DispatchSource.makeReadSource(fileDescriptor: socket, queue: queue)
    source.setEventHandler { [weak self] in self?.acceptAvailable() }
    self.source = source
    source.resume()
  }

  deinit { stop() }

  func arm(_ attempt: LockedUseAuthorizationAttempt) {
    lock.lock()
    armed = Armed(attempt: attempt, console: attempt.lease.console)
    lock.unlock()
  }

  func disarm(_ attempt: LockedUseAuthorizationAttempt?) {
    lock.lock()
    if attempt == nil || armed?.attempt == attempt { armed = nil }
    lock.unlock()
  }

  func stop() {
    lock.lock()
    armed = nil
    let source = self.source
    self.source = nil
    let socket = descriptor
    descriptor = -1
    lock.unlock()
    source?.cancel()
    if socket >= 0 { Darwin.close(socket) }
    Self.unlinkOwnedSocket()
  }

  private func acceptAvailable() {
    while true {
      let accepted = Darwin.accept(descriptor, nil, nil)
      if accepted < 0 {
        if errno == EINTR { continue }
        return
      }
      queue.async { [weak self] in self?.serve(accepted) }
    }
  }

  private func serve(_ socket: Int32) {
    defer { Darwin.close(socket) }
    var timeout = timeval(tv_sec: 1, tv_usec: 0)
    _ = setsockopt(
      socket, SOL_SOCKET, SO_RCVTIMEO, &timeout,
      socklen_t(MemoryLayout<timeval>.size))
    _ = setsockopt(
      socket, SOL_SOCKET, SO_SNDTIMEO, &timeout,
      socklen_t(MemoryLayout<timeval>.size))
    // Fail closed immediately when no unlock attempt is armed so ordinary
    // manual and Touch ID unlocks never pay code-signature verification latency.
    lock.lock()
    let current = armed
    lock.unlock()
    guard let current else {
      Self.write(Self.deny, to: socket)
      return
    }
    guard verifier.verify(fileDescriptor: socket), Self.readRequest(socket) else {
      Self.write(Self.deny, to: socket)
      return
    }
    let semaphore = DispatchSemaphore(value: 0)
    let allowed = Locked<Bool>(false)
    Task {
      let result = await coordinator.consumeAuthorization(
        id: current.attempt.id, leaseID: current.attempt.lease.id,
        console: current.console)
      allowed.withLock { $0 = result }
      semaphore.signal()
    }
    guard semaphore.wait(timeout: .now() + .seconds(1)) == .success else {
      Self.write(Self.deny, to: socket)
      return
    }
    Self.write(allowed.current ? Self.allow : Self.deny, to: socket)
  }

  private static func readRequest(_ socket: Int32) -> Bool {
    var bytes = [UInt8](repeating: 0, count: 64)
    var count = 0
    while count < bytes.count {
      let readCount = bytes.withUnsafeMutableBytes { raw in
        Darwin.read(socket, raw.baseAddress?.advanced(by: count), raw.count - count)
      }
      if readCount > 0 {
        count += readCount
        if bytes[..<count].contains(0x0A) { break }
        continue
      }
      if readCount < 0, errno == EINTR { continue }
      return false
    }
    return Data(bytes[..<count]) == request
  }

  private static func write(_ data: Data, to socket: Int32) {
    data.withUnsafeBytes { raw in
      guard let base = raw.baseAddress else { return }
      var offset = 0
      while offset < raw.count {
        let written = Darwin.send(
          socket, base.advanced(by: offset), raw.count - offset, MSG_NOSIGNAL)
        if written < 0, errno == EINTR { continue }
        guard written > 0 else { return }
        offset += written
      }
    }
  }

  private static func prepareDirectory() throws {
    var information = stat()
    if lstat(directoryPath, &information) == 0 {
      guard information.st_mode & S_IFMT == S_IFDIR, information.st_uid == getuid() else {
        throw POSIXError(.EACCES)
      }
    } else {
      guard errno == ENOENT, mkdir(directoryPath, 0o755) == 0 else {
        throw POSIXError(.init(rawValue: errno) ?? .EIO)
      }
    }
    guard chmod(directoryPath, 0o755) == 0 else {
      throw POSIXError(.init(rawValue: errno) ?? .EIO)
    }
  }

  private static func removeOwnedStaleSocket() throws {
    var information = stat()
    guard lstat(socketPath, &information) == 0 else {
      if errno == ENOENT { return }
      throw POSIXError(.init(rawValue: errno) ?? .EIO)
    }
    guard information.st_mode & S_IFMT == S_IFSOCK, information.st_uid == getuid(),
      unlink(socketPath) == 0
    else { throw POSIXError(.EACCES) }
  }

  private static func unlinkOwnedSocket() {
    var information = stat()
    guard lstat(socketPath, &information) == 0,
      information.st_mode & S_IFMT == S_IFSOCK, information.st_uid == getuid()
    else { return }
    _ = unlink(socketPath)
  }
}
