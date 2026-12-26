import CoreGraphics
import Darwin
import Foundation
import LockedUseCore
import MacOSSigning

private struct LockedUseGuardianCommand: Encodable {
  let command: String
  var leaseID: String? = nil
  var leaseDurationMs: Int? = nil
  var parentPID: Int32? = nil
  var console: LockedUseConsoleSession? = nil
}

private struct LockedUseGuardianEvent: Decodable, Sendable {
  let event: String
  let reason: String?
  let console: LockedUseConsoleSession?
}

private enum LockedUseGuardianProcessError: Error {
  case busy, launchFailed, invalidPeer, invalidEvent, closed, timedOut, relockFailed
}

/// Owns the bidirectional descriptor inherited by one guardian process. Reads,
/// writes, waiters and teardown all run on one queue, so a late event cannot
/// satisfy a later lease.
private final class LockedUseGuardianChannel: @unchecked Sendable {
  private struct Waiter {
    let accepted: Set<String>
    let continuation: CheckedContinuation<LockedUseGuardianEvent, Error>
  }

  let descriptor: Int32
  private let queue = DispatchQueue(
    label: "com.opensteer.computer-use.locked-use.guardian", qos: .userInitiated)
  private let queueIdentity = DispatchSpecificKey<Bool>()
  private var source: DispatchSourceRead?
  private var buffer = Data()
  private var waiters: [UUID: Waiter] = [:]
  private var remembered: [String: LockedUseGuardianEvent] = [:]
  private var closed = false
  private var expectedClose = false
  private var interruption: (@Sendable (LockedUseGuardianInterruption) async -> Void)?

  init(
    descriptor: Int32,
    interruption: @escaping @Sendable (LockedUseGuardianInterruption) async -> Void,
    onDescriptorClosed: (@Sendable (Int32) -> Void)? = nil
  ) {
    self.descriptor = descriptor
    self.interruption = interruption
    queue.setSpecific(key: queueIdentity, value: true)
    var noSignal: Int32 = 1
    _ = setsockopt(
      descriptor, SOL_SOCKET, SO_NOSIGPIPE, &noSignal,
      socklen_t(MemoryLayout<Int32>.size))
    let source = DispatchSource.makeReadSource(fileDescriptor: descriptor, queue: queue)
    source.setEventHandler { [weak self] in self?.readAvailable() }
    source.setCancelHandler {
      Darwin.close(descriptor)
      onDescriptorClosed?(descriptor)
    }
    self.source = source
    source.resume()
  }

  deinit { close(expected: true) }

  func waitForBoot() async throws {
    _ = try await wait(for: ["booted"], timeout: 5)
  }

  func start(_ command: LockedUseGuardianCommand) async throws {
    _ = try await send(command, waitingFor: ["ready"], timeout: 5)
  }

  func relock(expectedConsole: LockedUseConsoleSession) async throws {
    let event = try await send(
      LockedUseGuardianCommand(command: "relock"),
      waitingFor: ["relocked", "relock-failed"], timeout: 7)
    if event.event != "relocked" || event.console != expectedConsole {
      throw LockedUseGuardianProcessError.relockFailed
    }
  }

  /// Peer inspection uses the live socket, so it shares the same serial
  /// lifetime as reads, writes and teardown. A close either finishes before
  /// this begins (and inspection is refused) or waits until inspection ends.
  func verifyPeer(requirement: String) throws -> Bool {
    try inspectDescriptor { descriptor in
      MacOSSigning.PeerVerifier(
        rule: .codeRequirement(requirement),
        subsystem: "com.opensteer.computer-use.locked-use.guardian"
      ).verify(fileDescriptor: descriptor)
    }
  }

  func close(expected: Bool) {
    if DispatchQueue.getSpecific(key: queueIdentity) == true {
      finish(expected: expected)
    } else {
      queue.sync { finish(expected: expected) }
    }
  }

  private func inspectDescriptor(
    _ operation: @escaping @Sendable (Int32) -> Bool
  ) throws -> Bool {
    let inspect = {
      guard !self.closed else { throw LockedUseGuardianProcessError.closed }
      return operation(self.descriptor)
    }
    if DispatchQueue.getSpecific(key: queueIdentity) == true { return try inspect() }
    return try queue.sync(execute: inspect)
  }

  #if DEBUG
    func verifyForTesting(
      _ operation: @escaping @Sendable (Int32) -> Bool
    ) throws -> Bool {
      try inspectDescriptor(operation)
    }
  #endif

  private func send(
    _ command: LockedUseGuardianCommand, waitingFor events: Set<String>, timeout: TimeInterval
  ) async throws -> LockedUseGuardianEvent {
    var encoded = try JSONEncoder().encode(command)
    encoded.append(0x0A)
    let data = encoded
    return try await withCheckedThrowingContinuation { continuation in
      queue.async { [weak self] in
        guard let self, !closed else {
          continuation.resume(throwing: LockedUseGuardianProcessError.closed)
          return
        }
        if let event = events.compactMap({ self.remembered.removeValue(forKey: $0) }).first {
          continuation.resume(returning: event)
          return
        }
        let id = UUID()
        waiters[id] = Waiter(accepted: events, continuation: continuation)
        guard write(data) else {
          if let waiter = waiters.removeValue(forKey: id) {
            waiter.continuation.resume(throwing: LockedUseGuardianProcessError.closed)
          }
          finish(expected: false)
          return
        }
        queue.asyncAfter(deadline: .now() + timeout) { [weak self] in
          guard let self, let waiter = waiters.removeValue(forKey: id) else { return }
          waiter.continuation.resume(throwing: LockedUseGuardianProcessError.timedOut)
        }
      }
    }
  }

  private func wait(for events: Set<String>, timeout: TimeInterval) async throws
    -> LockedUseGuardianEvent
  {
    try await withCheckedThrowingContinuation { continuation in
      queue.async { [weak self] in
        guard let self, !closed else {
          continuation.resume(throwing: LockedUseGuardianProcessError.closed)
          return
        }
        if let event = events.compactMap({ self.remembered.removeValue(forKey: $0) }).first {
          continuation.resume(returning: event)
          return
        }
        let id = UUID()
        waiters[id] = Waiter(accepted: events, continuation: continuation)
        queue.asyncAfter(deadline: .now() + timeout) { [weak self] in
          guard let self, let waiter = waiters.removeValue(forKey: id) else { return }
          waiter.continuation.resume(throwing: LockedUseGuardianProcessError.timedOut)
        }
      }
    }
  }

  private func readAvailable() {
    var bytes = [UInt8](repeating: 0, count: 1_024)
    let count = Darwin.read(descriptor, &bytes, bytes.count)
    if count <= 0 {
      if count < 0, errno == EINTR || errno == EAGAIN { return }
      finish(expected: false)
      return
    }
    buffer.append(bytes, count: count)
    guard buffer.count <= 4_096 else {
      finish(expected: false)
      return
    }
    while let newline = buffer.firstIndex(of: 0x0A) {
      let line = Data(buffer[..<newline])
      buffer.removeSubrange(...newline)
      guard let event = try? JSONDecoder().decode(LockedUseGuardianEvent.self, from: line) else {
        finish(expected: false)
        return
      }
      receive(event)
    }
  }

  private func receive(_ event: LockedUseGuardianEvent) {
    if event.event == "physical-input", let interruption {
      Task { await interruption(.physicalInput) }
    }
    if event.event == "input-monitor-lost", let interruption {
      Task { await interruption(.lost) }
    }
    if ["booted", "ready", "relocked"].contains(event.event) {
      remembered[event.event] = event
    }
    let matched = waiters.compactMap { id, waiter in
      waiter.accepted.contains(event.event) ? id : nil
    }
    for id in matched {
      if let waiter = waiters.removeValue(forKey: id) {
        waiter.continuation.resume(returning: event)
      }
    }
  }

  private func write(_ data: Data) -> Bool {
    data.withUnsafeBytes { raw in
      guard let base = raw.baseAddress else { return true }
      var offset = 0
      while offset < raw.count {
        let count = Darwin.send(
          descriptor, base.advanced(by: offset), raw.count - offset, MSG_NOSIGNAL)
        if count < 0, errno == EINTR { continue }
        guard count > 0 else { return false }
        offset += count
      }
      return true
    }
  }

  private func finish(expected: Bool) {
    guard !closed else { return }
    closed = true
    expectedClose = expectedClose || expected
    source?.cancel()
    source = nil
    let pending = waiters.values
    waiters.removeAll()
    for waiter in pending {
      waiter.continuation.resume(throwing: LockedUseGuardianProcessError.closed)
    }
    if !expectedClose, remembered["relocked"] == nil, let interruption {
      Task { await interruption(.lost) }
    }
    interruption = nil
  }
}

actor LockedUseGuardianProcess: LockedUseGuardian {
  private let executable: URL
  private let requirement: String
  private let console: any LockedUseConsoleObserving
  private let requestLock: @Sendable () -> Void
  private var channel: LockedUseGuardianChannel?
  private var leaseID: UUID?

  init(
    executable: URL, requirement: String,
    console: any LockedUseConsoleObserving = SystemLockedUseConsoleObserver(),
    requestLock: @escaping @Sendable () -> Void = { LockedUseSystemLock.request() }
  ) {
    self.executable = executable
    self.requirement = requirement
    self.console = console
    self.requestLock = requestLock
  }

  #if DEBUG
    /// Exercises the channel's real teardown path without launching a guardian.
    /// Kept debug-only so descriptor-lifetime tests cannot become product API.
    nonisolated static func closeChannelForTesting(
      descriptor: Int32, onDescriptorClosed: @escaping @Sendable (Int32) -> Void
    ) {
      let channel = LockedUseGuardianChannel(
        descriptor: descriptor, interruption: { _ in },
        onDescriptorClosed: onDescriptorClosed)
      channel.close(expected: true)
      channel.close(expected: true)
    }

    /// Gives tests a close handle before queue-confined descriptor inspection
    /// starts, so both orderings can be exercised without launching a guardian.
    nonisolated static func verifyChannelForTesting(
      descriptor: Int32,
      arrangeClose: @escaping @Sendable (@escaping @Sendable () -> Void) -> Void,
      verifier: @escaping @Sendable (Int32) -> Bool,
      onDescriptorClosed: @escaping @Sendable (Int32) -> Void
    ) throws -> Bool {
      let channel = LockedUseGuardianChannel(
        descriptor: descriptor, interruption: { _ in },
        onDescriptorClosed: onDescriptorClosed)
      defer { channel.close(expected: true) }
      arrangeClose { channel.close(expected: true) }
      return try channel.verifyForTesting(verifier)
    }
  #endif

  func start(
    _ lease: LockedUseLease,
    onInterruption: @escaping @Sendable (LockedUseGuardianInterruption) async -> Void
  ) async throws {
    guard channel == nil else { throw LockedUseGuardianProcessError.busy }
    let launched = try Self.launch(executable: executable)
    DispatchQueue.global(qos: .utility).async {
      var status: Int32 = 0
      while waitpid(launched.pid, &status, 0) < 0, errno == EINTR {}
    }
    let channel = LockedUseGuardianChannel(
      descriptor: launched.descriptor, interruption: onInterruption)
    self.channel = channel
    leaseID = lease.id
    try await channel.waitForBoot()
    guard try channel.verifyPeer(requirement: requirement) else {
      channel.close(expected: false)
      throw LockedUseGuardianProcessError.invalidPeer
    }
    let milliseconds = max(
      1, min(900_000, Int(LockedUsePolicy.activeLeaseLifetime.components.seconds) * 1_000))
    try await channel.start(
      LockedUseGuardianCommand(
        command: "start", leaseID: lease.id.uuidString,
        leaseDurationMs: milliseconds, parentPID: getpid(), console: lease.console))
  }

  func relockAndRelease(_ lease: LockedUseLease) async throws {
    let ownsLease = leaseID == lease.id
    let active = ownsLease ? channel : nil
    do {
      guard ownsLease else { throw LockedUseGuardianProcessError.invalidEvent }
      guard let active else { throw LockedUseGuardianProcessError.closed }
      try await active.relock(expectedConsole: lease.console)
      guard case .locked(let observed) = console.snapshot(), observed == lease.console else {
        throw LockedUseGuardianProcessError.invalidEvent
      }
      active.close(expected: true)
      channel = nil
      leaseID = nil
      return
    } catch {
      // A crashed or wedged guardian loses its cover, so the service has an
      // independent emergency lock path. This never grants authority; it only
      // moves the console back to the secure state.
      if await emergencyRelock(lease.console) {
        if ownsLease {
          active?.close(expected: true)
          channel = nil
          leaseID = nil
        }
        return
      }
      throw error
    }
  }

  private func emergencyRelock(_ expected: LockedUseConsoleSession) async -> Bool {
    requestLock()
    for _ in 0..<50 {
      if case .locked(let observed) = console.snapshot(), observed == expected { return true }
      try? await Task.sleep(for: .milliseconds(100))
    }
    return false
  }

  static func launch(executable: URL) throws -> (pid: pid_t, descriptor: Int32) {
    var pair: [Int32] = [-1, -1]
    guard socketpair(AF_UNIX, SOCK_STREAM, 0, &pair) == 0 else {
      throw POSIXError(.init(rawValue: errno) ?? .EIO)
    }
    let parent = fcntl(pair[0], F_DUPFD_CLOEXEC, 10)
    let child = fcntl(pair[1], F_DUPFD_CLOEXEC, 10)
    Darwin.close(pair[0])
    Darwin.close(pair[1])
    guard parent >= 0, child >= 0 else {
      if parent >= 0 { Darwin.close(parent) }
      if child >= 0 { Darwin.close(child) }
      throw POSIXError(.init(rawValue: errno) ?? .EIO)
    }

    var actions: posix_spawn_file_actions_t?
    guard posix_spawn_file_actions_init(&actions) == 0 else {
      Darwin.close(parent)
      Darwin.close(child)
      throw LockedUseGuardianProcessError.launchFailed
    }
    defer { posix_spawn_file_actions_destroy(&actions) }
    // The guardian outlives the helper, so it gets its channel alone: a client's socket it held as
    // well would never read as closed.
    var attributes: posix_spawnattr_t?
    guard posix_spawnattr_init(&attributes) == 0 else {
      Darwin.close(parent)
      Darwin.close(child)
      throw LockedUseGuardianProcessError.launchFailed
    }
    defer { posix_spawnattr_destroy(&attributes) }
    guard posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_CLOEXEC_DEFAULT)) == 0,
      (0...2).allSatisfy({
        posix_spawn_file_actions_addopen(&actions, $0, "/dev/null", O_RDWR, 0) == 0
      }),
      posix_spawn_file_actions_adddup2(&actions, child, 3) == 0
    else {
      Darwin.close(parent)
      Darwin.close(child)
      throw LockedUseGuardianProcessError.launchFailed
    }

    let path = executable.path
    var arguments: [UnsafeMutablePointer<CChar>?] = [strdup(path), nil]
    defer { free(arguments[0]) }
    var pid: pid_t = 0
    let result = arguments.withUnsafeMutableBufferPointer { buffer in
      posix_spawn(&pid, path, &actions, &attributes, buffer.baseAddress!, environ)
    }
    Darwin.close(child)
    guard result == 0 else {
      Darwin.close(parent)
      throw POSIXError(.init(rawValue: result) ?? .EIO)
    }
    return (pid, parent)
  }
}

enum LockedUseSystemLock {
  typealias ImmediateLock = @convention(c) () -> Void

  static func request() {
    let path = "/System/Library/PrivateFrameworks/login.framework/Versions/A/login"
    if let handle = dlopen(path, RTLD_LAZY | RTLD_LOCAL),
      let symbol = dlsym(handle, "SACLockScreenImmediate")
    {
      unsafeBitCast(symbol, to: ImmediateLock.self)()
      return
    }
    guard let source = CGEventSource(stateID: .privateState),
      let cmdDown = CGEvent(keyboardEventSource: source, virtualKey: 0x37, keyDown: true),
      let ctrlDown = CGEvent(keyboardEventSource: source, virtualKey: 0x3B, keyDown: true),
      let qDown = CGEvent(keyboardEventSource: source, virtualKey: 0x0C, keyDown: true),
      let qUp = CGEvent(keyboardEventSource: source, virtualKey: 0x0C, keyDown: false),
      let ctrlUp = CGEvent(keyboardEventSource: source, virtualKey: 0x3B, keyDown: false),
      let cmdUp = CGEvent(keyboardEventSource: source, virtualKey: 0x37, keyDown: false)
    else { return }
    cmdDown.flags = [.maskCommand]
    ctrlDown.flags = [.maskCommand, .maskControl]
    qDown.flags = [.maskCommand, .maskControl]
    qUp.flags = [.maskCommand, .maskControl]
    ctrlUp.flags = [.maskCommand]
    cmdUp.flags = []
    for event in [cmdDown, ctrlDown, qDown, qUp, ctrlUp, cmdUp] {
      event.post(tap: .cgSessionEventTap)
    }
  }
}
