import Foundation

public protocol IphoneBrowserServices: AnyObject {
  var qualification: [String: Any] { get }
  @discardableResult func fence(epoch: Int, reason: String) -> Bool
  func detachAgent(epoch: Int, attachmentId: String)
  func eraseDeployment(_ deploymentId: String, completion: @escaping (Bool) -> Void)
}

@available(iOS 17, *)
public final class IphoneBrowserTransport: @unchecked Sendable {
  public static let shared = IphoneBrowserTransport()
  private let lock = NSRecursiveLock()
  private let clockLock = NSLock()
  private var services: (any IphoneBrowserServices)?
  private var descriptor: [String: Any]?
  private var deploymentId: String?
  private var erasing = false
  private(set) var heartbeatIntervalMs = 1000
  private var clockDate = Date()
  private var clockTick = DispatchTime.now().uptimeNanoseconds
  private var socket: URLSessionWebSocketTask?
  private var stream: UUID?
  private var observer: (([String: Any]) -> Void)?
  private var erasureObserver: (([String: Any]) -> Void)?
  private static let nativeConnection = PhoneBrowserConnection(now: { shared.now() },
    onRetire: { epoch, reason in shared.fenceServices(epoch: epoch, reason: reason) },
    onDetach: { epoch, attachment in shared.detachServices(epoch: epoch, attachmentId: attachment) })
  public var connection: PhoneBrowserConnection { Self.nativeConnection }

  private init() {}

  public func register(_ services: any IphoneBrowserServices) {
    lock.lock(); self.services = services; lock.unlock()
    IphoneExecutorRuntime.shared.retryBrowserErasure()
  }

  func setObserver(_ observer: (([String: Any]) -> Void)?, erasure: (([String: Any]) -> Void)?) {
    connection.setObserver(observer)
    lock.lock(); erasureObserver = erasure; lock.unlock()
    IphoneExecutorRuntime.shared.retryBrowserErasure()
  }

  func configure(epoch: Int, deploymentId: String, descriptor: [String: Any], allowCreate: Bool,
    beforeAdvertisement: () throws -> Void) throws {
    lock.lock()
    guard !erasing, let services else { lock.unlock(); throw PhoneBrowserFailure.unavailable }
    lock.unlock()
    let storageId = try PhoneBrowserValidation.descriptor(descriptor, qualification: services.qualification)
    let support = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
    let scope = IphoneProofs.tokenDigest(deploymentId).replacingOccurrences(of: ":", with: "-")
    let directory = support.appendingPathComponent("phone-browser-transport/\(scope)/\(storageId)", isDirectory: true)
    let ledger = try PhoneBrowserReplayLedger(directory: directory, allowCreate: allowCreate)
    try connection.configure(epoch: epoch, runtimeId: WireField.string(descriptor, "runtimeId"), ledger: ledger)
    try beforeAdvertisement()
    lock.lock(); defer { lock.unlock() }
    guard !erasing else { throw PhoneBrowserFailure.unavailable }
    self.deploymentId = deploymentId; self.descriptor = descriptor
  }

  func browserDescriptor() -> [String: Any]? {
    lock.lock(); defer { lock.unlock() }
    guard !erasing, services?.qualification["browser"] as? Bool == true else { return nil }
    return descriptor
  }

  func now() -> Int64 {
    clockLock.lock(); defer { clockLock.unlock() }
    return Int64(clockDate.timeIntervalSince1970 * 1000) + Int64((DispatchTime.now().uptimeNanoseconds - clockTick) / 1_000_000)
  }

  /// `openMedia` opens the Host's `/internal/v1/media` with a ticket as Bearer.
  func adopt(_ welcome: [String: Any], socket: URLSessionWebSocketTask,
    openMedia: @escaping (String) -> URLSessionWebSocketTask?) throws {
    let date = try WireField.date(welcome, "serverTime")
    let heartbeat = try WireField.int(welcome, "heartbeatIntervalMs", range: 1_000...300_000)
    clockLock.lock(); clockDate = date; clockTick = DispatchTime.now().uptimeNanoseconds; clockLock.unlock()
    lock.lock(); self.socket = socket; stream = nil; heartbeatIntervalMs = heartbeat; lock.unlock()
    let adopted = try connection.adopt(welcome, sender: { [weak socket] message, completion in
      guard let socket else { completion(PhoneBrowserFailure.unavailable); return }
      socket.send(message, completionHandler: completion)
    }, close: { [weak socket] in socket?.cancel(with: .goingAway, reason: nil) },
      openMedia: { ticket in openMedia(ticket).map(IphoneMediaSocket.init) })
    lock.lock(); if self.socket === socket { stream = adopted }; lock.unlock()
  }

  @discardableResult func fence(reason: String) -> Int {
    let epoch = connection.fence()
    fenceServices(epoch: epoch, reason: reason)
    return epoch
  }

  @discardableResult private func fenceServices(epoch: Int, reason: String) -> Bool {
    lock.lock(); let services = services; lock.unlock()
    return services?.fence(epoch: epoch, reason: reason) ?? true
  }

  private func detachServices(epoch: Int, attachmentId: String) {
    lock.lock(); let services = services; lock.unlock()
    services?.detachAgent(epoch: epoch, attachmentId: attachmentId)
  }

  func offline(reason: String) {
    connection.offline(reason: reason)
    lock.lock(); socket?.cancel(with: .goingAway, reason: nil); socket = nil; stream = nil; lock.unlock()
  }

  /// Takes the browser transport offline only if a browser stream is currently active, so closing
  /// primary sockets before any browser stream was established does not spuriously advance the
  /// browser epoch or break an in-progress cold-start qualification.
  @discardableResult func offlineIfActive(reason: String) -> Bool {
    lock.lock()
    let hasSocket = socket != nil || stream != nil
    lock.unlock()
    guard hasSocket || connection.hasActiveStream else { return false }
    offline(reason: reason)
    return true
  }

  /// Takes the stream offline only while it is still `expected`: a replaced connection's late
  /// failure must not end the one that followed it. The connection decides under its own lock,
  /// since its timers take this lock while holding theirs. Returns whether it did.
  @discardableResult func offline(reason: String, ifCurrent expected: URLSessionWebSocketTask) -> Bool {
    lock.lock(); let current = socket === expected ? stream : nil; lock.unlock()
    guard let current, connection.offline(reason: reason, stream: current) else { return false }
    lock.lock(); if socket === expected { socket = nil; stream = nil }; lock.unlock()
    expected.cancel(with: .goingAway, reason: nil)
    return true
  }

  func erase(deploymentId: String, completion: @escaping (Bool) -> Void) {
    offline(reason: "enrollment-removed")
    lock.lock(); erasing = true; descriptor = nil
    let services = services; lock.unlock()
    guard let services else { completion(false); return }
    services.eraseDeployment(deploymentId) { [weak self] success in
      if success { self?.lock.lock(); self?.erasing = false; self?.deploymentId = nil; self?.lock.unlock() }
      completion(success)
    }
  }

  func requestErasure(deploymentId: String) {
    lock.lock(); erasing = true; descriptor = nil; let observer = erasureObserver; lock.unlock()
    observer?(["deploymentId": deploymentId, "epoch": connection.epoch])
  }

  func disable() {
    lock.lock(); descriptor = nil; lock.unlock()
    offline(reason: "storage-unavailable")
  }

  public func resultWriter(epoch: Int, channelId: String) throws -> any PhoneBrowserResultWriter {
    try connection.resultWriter(epoch: epoch, channelId: channelId)
  }

  public func allocationPermit(_ handle: String, epoch: Int) throws -> PhoneBrowserConnection.Permit {
    try connection.permit(handle, epoch: epoch)
  }
}

/// The media uplink's URLSession WebSocket. It counts as open once the Host answers a ping, since
/// the Host says nothing on a new uplink.
final class IphoneMediaSocket: PhoneBrowserMediaSocket, @unchecked Sendable {
  private let task: URLSessionWebSocketTask
  private let lock = NSLock()
  private var ended = false

  init(_ task: URLSessionWebSocketTask) {
    self.task = task
    task.maximumMessageSize = 64 * 1_024
  }

  func start(opened: @escaping () -> Void, received: @escaping (Data) -> Void, closed: @escaping () -> Void) {
    let end = { [self] in
      lock.lock(); let first = !ended; ended = true; lock.unlock()
      guard first else { return }
      task.cancel(with: .goingAway, reason: nil)
      closed()
    }
    task.resume()
    task.sendPing { error in if error == nil { opened() } else { end() } }
    func next() {
      task.receive { result in
        switch result {
        case .success(.data(let record)): received(record); next()
        case .success: next()
        case .failure: end()
        }
      }
    }
    next()
  }

  func send(_ record: Data, completion: @escaping (Bool) -> Void) {
    task.send(.data(record)) { completion($0 == nil) }
  }

  func close() {
    lock.lock(); ended = true; lock.unlock()
    task.cancel(with: .normalClosure, reason: nil)
  }
}
