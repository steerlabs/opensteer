import Foundation

public enum MediaViewPhase: String {
  case connecting, live, protected, failed
}

/// Everything a view needs to say about its subscription.
public struct MediaViewState: Equatable {
  public let phase: MediaViewPhase
  /// Why it failed: `no-picture`, `asleep`, `update-required`, `auth-expired`, or the Host's CLOSE reason.
  public let reason: String?
  /// No frame received on this subscription has been decoded yet: what the view shows is an
  /// earlier picture (or the poster). CONFIG, STATE and posters never end it.
  public let stale: Bool
}

public struct MediaSubscriptionCallbacks {
  public let onAttached: ((MediaSubscriptionToken) -> Void)?
  public let onState: (MediaViewState) -> Void
  public let onConfig: (MediaConfigBody) -> Void
  public let onFrame: (MediaFrameHeader, Data) -> Void
  public let onPoster: (MediaPosterHeader, Data) -> Void

  public init(
    onAttached: ((MediaSubscriptionToken) -> Void)? = nil,
    onState: @escaping (MediaViewState) -> Void,
    onConfig: @escaping (MediaConfigBody) -> Void,
    onFrame: @escaping (MediaFrameHeader, Data) -> Void,
    onPoster: @escaping (MediaPosterHeader, Data) -> Void
  ) {
    self.onAttached = onAttached
    self.onState = onState
    self.onConfig = onConfig
    self.onFrame = onFrame
    self.onPoster = onPoster
  }
}

public protocol MediaSubscriptionToken: AnyObject {
  /// Call at decoder output for a frame `onFrame` delivered: acknowledges it and ends staleness.
  func decoded(_ header: MediaFrameHeader)
  /// Call for a frame `onFrame` delivered that this view will not decode (no layer, waiting for a
  /// keyframe, not drawn): it stops holding the acknowledgement for every other view of the same
  /// picture. It neither ends staleness nor says a picture was drawn.
  func released(_ header: MediaFrameHeader)
  /// The decoder lost its reference picture.
  func requestKeyframe()
  func setViewLongSide(_ longSide: Int)
  /// A hidden view unsubscribes; subscribing again is also a failed view's Retry.
  func unsubscribe()
}

/// VideoToolbox decodes H.264 up to 4096 pixels on the long side on every supported iPhone.
let maxDecodableLongSide = 4096

/// Shared multiplexed `/v1/media` WebSocket connection pool on iOS.
/// Runs 100% natively via `URLSessionWebSocketTask`: zero video or JPEG bytes
/// ever cross the React Native JS bridge.
///
/// Keyed by `(endpointUrl, apiVersion)` (NOT `authHeader`) so rotating a
/// short-lived Bearer access token updates the pooled link in place.
public final class NativeMediaLinkPool {
  public static let shared = NativeMediaLinkPool()
  private static let maxIdlePreconnectClients = 2

  private struct PoolKey: Hashable {
    let url: String
    let apiVersion: String
  }

  typealias ClientFactory = (
    _ endpointUrl: String,
    _ authHeader: String,
    _ apiVersion: String,
    _ queue: DispatchQueue,
    _ onEmpty: @escaping (NativeMediaLinkClient) -> Void
  ) -> NativeMediaLinkClient

  let queue: DispatchQueue
  private let clientFactory: ClientFactory
  private var clients: [PoolKey: NativeMediaLinkClient] = [:]

  public convenience init() {
    self.init(
      queue: DispatchQueue(label: "com.opensteer.media-link", qos: .userInteractive),
      clientFactory: { endpointUrl, authHeader, apiVersion, queue, onEmpty in
        NativeMediaLinkClient(
          endpointUrl: endpointUrl,
          authHeader: authHeader,
          apiVersion: apiVersion,
          queue: queue,
          onEmpty: onEmpty
        )
      }
    )
  }

  init(queue: DispatchQueue, clientFactory: @escaping ClientFactory) {
    self.queue = queue
    self.clientFactory = clientFactory
  }

  /// Warms or opens the pooled authenticated `/v1/media` WebSocket without subscribing
  /// to any target or waking any browser. Retains the idle link for the existing 15 s
  /// idle window and cleans up on auth rotation, backgrounding, logout, or error.
  public func preconnect(endpointUrl: String, authHeader: String, apiVersion: String = "") {
    guard !endpointUrl.isEmpty,
      let scheme = URL(string: endpointUrl)?.scheme?.lowercased(),
      scheme == "ws" || scheme == "wss"
    else { return }
    let key = PoolKey(url: endpointUrl, apiVersion: apiVersion)
    if authHeader.isEmpty {
      queue.async { [weak self] in
        self?.clients[key]?.updateAuthHeaderLocked("")
      }
      return
    }
    queue.async { [weak self] in
      self?.preconnectLocked(key: key, authHeader: authHeader)
    }
  }

  /// Closes and evicts all idle (unsubscribed / preconnected) pooled clients, e.g. on backgrounding.
  public func closeIdleClients() {
    queue.async { [weak self] in
      guard let self else { return }
      for (key, client) in Array(self.clients) {
        if client.closeIfIdleLocked() {
          if self.clients[key] === client {
            self.clients.removeValue(forKey: key)
          }
        }
      }
    }
  }

  public func updateAuthHeader(endpointUrl: String, apiVersion: String, authHeader: String) {
    let key = PoolKey(url: endpointUrl, apiVersion: apiVersion)
    queue.async { [weak self] in
      self?.clients[key]?.updateAuthHeaderLocked(authHeader)
    }
  }

  /// Returns a lightweight cancellable handle immediately without blocking the calling thread;
  /// pool acquisition, client creation, and SUBSCRIBE execute asynchronously on `queue`.
  public func subscribe(
    endpointUrl: String,
    authHeader: String,
    apiVersion: String,
    target: MediaSubscribeTarget,
    mode: String,
    viewLongSide: Int,
    callbacks: MediaSubscriptionCallbacks
  ) -> MediaSubscriptionToken {
    let key = PoolKey(url: endpointUrl, apiVersion: apiVersion)
    let handle = AsyncSubscriptionHandle(queue: queue)
    queue.async { [weak self] in
      guard let self, !handle.isCancelled else { return }
      let client = self.getOrCreateClientLocked(key: key, authHeader: authHeader)
      _ = client.subscribeLocked(
        authHeader: authHeader,
        target: target,
        mode: mode,
        viewLongSide: viewLongSide,
        callbacks: callbacks,
        outerToken: handle
      )
    }
    return handle
  }

  private func preconnectLocked(key: PoolKey, authHeader: String) {
    if let existing = clients[key] {
      existing.preconnectLocked(authHeader: authHeader)
      return
    }
    // Bound idle preconnected clients so repeated host switches never accumulate idle sockets.
    let idleEntries = clients.filter { $0.value.isIdleLocked }
    if idleEntries.count >= Self.maxIdlePreconnectClients {
      for (idleKey, idleClient) in idleEntries {
        if idleClient.closeIfIdleLocked(), clients[idleKey] === idleClient {
          clients.removeValue(forKey: idleKey)
        }
      }
    }
    let client = getOrCreateClientLocked(key: key, authHeader: authHeader)
    client.preconnectLocked(authHeader: authHeader)
  }

  private func getOrCreateClientLocked(key: PoolKey, authHeader: String) -> NativeMediaLinkClient {
    if let existing = clients[key] {
      return existing
    }
    let client = clientFactory(key.url, authHeader, key.apiVersion, queue) { [weak self] emptyClient in
      if self?.clients[key] === emptyClient {
        self?.clients.removeValue(forKey: key)
      }
    }
    clients[key] = client
    return client
  }

  /// Test helper returning current pooled client count on `queue`.
  var pooledClientCountForTesting: Int {
    var count = 0
    queue.sync { count = clients.count }
    return count
  }
}

/// Lock-protected per-stream coalescer for `decoded`/`released` completions.
/// Tracks at most `maxStreams` distinct streams so a late callback from an older
/// stream can never overwrite progress for the current stream before drain.
final class PendingProgressCoalescer {
  private static let maxStreams = 4
  private let lock = NSLock()
  private var decodedByStream: [(stream: UInt32, header: MediaFrameHeader)] = []
  private var releasedByStream: [(stream: UInt32, header: MediaFrameHeader)] = []
  private var drainScheduled = false

  private static func isNewerSameStream(_ candidate: MediaFrameHeader, than existing: MediaFrameHeader) -> Bool {
    existing.epoch < candidate.epoch
      || (existing.epoch == candidate.epoch && existing.sequence <= candidate.sequence)
  }

  private static func upsert(
    _ header: MediaFrameHeader,
    into list: inout [(stream: UInt32, header: MediaFrameHeader)]
  ) {
    if let idx = list.firstIndex(where: { $0.stream == header.stream }) {
      if isNewerSameStream(header, than: list[idx].header) {
        list[idx] = (header.stream, header)
      }
      return
    }
    if list.count >= maxStreams {
      list.removeFirst()
    }
    list.append((header.stream, header))
  }

  func enqueue(_ header: MediaFrameHeader, decoded: Bool) -> Bool {
    lock.lock()
    if decoded {
      Self.upsert(header, into: &decodedByStream)
    } else {
      Self.upsert(header, into: &releasedByStream)
    }
    let shouldSchedule = !drainScheduled
    if shouldSchedule { drainScheduled = true }
    lock.unlock()
    return shouldSchedule
  }

  func take() -> (decoded: [MediaFrameHeader], released: [MediaFrameHeader]) {
    lock.lock()
    let decoded = decodedByStream.map(\.header)
    let released = releasedByStream.map(\.header)
    decodedByStream.removeAll(keepingCapacity: true)
    releasedByStream.removeAll(keepingCapacity: true)
    drainScheduled = false
    lock.unlock()
    return (decoded, released)
  }

  func clear() {
    lock.lock()
    decodedByStream.removeAll(keepingCapacity: false)
    releasedByStream.removeAll(keepingCapacity: false)
    drainScheduled = false
    lock.unlock()
  }
}

/// Lightweight handle returned synchronously by `NativeMediaLinkPool.subscribe` so the UI
/// thread never blocks on `queue.sync`. Cancellation before async attachment prevents client
/// creation and SUBSCRIBE completely; operations invoked prior to attachment replay in order.
final class AsyncSubscriptionHandle: MediaSubscriptionToken {
  private let queue: DispatchQueue
  private let lock = NSLock()
  private var _cancelled = false
  private let progress = PendingProgressCoalescer()
  // Owned exclusively by `queue`:
  private weak var owner: NativeMediaLinkClient?
  private var inner: NativeMediaLinkClient.ListenerHandle?
  private var pendingViewLongSide: Int?
  private var pendingKeyframeRequest = false

  init(queue: DispatchQueue) {
    self.queue = queue
  }

  var isCancelled: Bool {
    lock.lock()
    let value = _cancelled
    lock.unlock()
    return value
  }

  /// Binds the underlying `ListenerHandle` on `queue`. Returns false if cancelled concurrently.
  func bindLocked(owner: NativeMediaLinkClient, inner: NativeMediaLinkClient.ListenerHandle) -> Bool {
    lock.lock()
    let cancelled = _cancelled
    lock.unlock()
    if cancelled { return false }
    self.owner = owner
    self.inner = inner
    return true
  }

  /// Applies any viewLongSide / keyframe requests queued before async attach completed.
  func flushPendingPreAttachLocked() {
    guard !isCancelled, let owner, let inner else { return }
    if let side = pendingViewLongSide {
      pendingViewLongSide = nil
      owner.setViewLongSideLocked(inner, longSide: side)
    }
    if pendingKeyframeRequest {
      pendingKeyframeRequest = false
      owner.requestKeyframeLocked(inner)
    }
  }

  func decoded(_ header: MediaFrameHeader) {
    guard !isCancelled else { return }
    if progress.enqueue(header, decoded: true) {
      queue.async { [self] in
        self.drainPendingProgressLocked()
      }
    }
  }

  func released(_ header: MediaFrameHeader) {
    guard !isCancelled else { return }
    if progress.enqueue(header, decoded: false) {
      queue.async { [self] in
        self.drainPendingProgressLocked()
      }
    }
  }

  private func drainPendingProgressLocked() {
    let (decodedHeaders, releasedHeaders) = progress.take()
    guard !isCancelled, let owner = self.owner, let inner = self.inner else { return }
    owner.applyCoalescedProgressLocked(inner, decoded: decodedHeaders, released: releasedHeaders)
  }

  func requestKeyframe() {
    guard !isCancelled else { return }
    queue.async { [self] in
      guard !self.isCancelled else { return }
      if let owner = self.owner, let inner = self.inner {
        owner.requestKeyframeLocked(inner)
      } else {
        self.pendingKeyframeRequest = true
      }
    }
  }

  func setViewLongSide(_ longSide: Int) {
    guard !isCancelled else { return }
    queue.async { [self] in
      guard !self.isCancelled else { return }
      if let owner = self.owner, let inner = self.inner {
        owner.setViewLongSideLocked(inner, longSide: longSide)
      } else {
        self.pendingViewLongSide = longSide
      }
    }
  }

  func unsubscribe() {
    lock.lock()
    let already = _cancelled
    _cancelled = true
    lock.unlock()
    guard !already else { return }
    progress.clear()
    queue.async { [self] in
      let currentOwner = self.owner
      let currentInner = self.inner
      self.owner = nil
      self.inner = nil
      self.pendingViewLongSide = nil
      self.pendingKeyframeRequest = false
      if let currentOwner, let currentInner {
        currentOwner.unsubscribeTokenLocked(currentInner)
      }
    }
  }
}

final class NativeMediaLinkClient: NSObject, URLSessionWebSocketDelegate {
  private static let keyframeAfterMs = 1_000
  private static let noPictureAfterMs = 6_000
  private static let idleDisconnectMs = 15_000
  private static let updateRequiredReason = "update-required"

  fileprivate struct FramePosition {
    let stream: UInt32
    let epoch: UInt32
    let sequence: UInt32

    func precedes(epoch: UInt32, sequence: UInt32) -> Bool {
      self.epoch < epoch || (self.epoch == epoch && self.sequence <= sequence)
    }
  }

  final class ListenerHandle: MediaSubscriptionToken {
    weak var owner: NativeMediaLinkClient?
    fileprivate weak var channel: SharedChannel?
    let mode: String
    var viewLongSide: Int
    let callbacks: MediaSubscriptionCallbacks
    var closed = false
    /// The first frame handed to this view on the channel's current Host subscription.
    fileprivate var firstFrame: FramePosition?
    var stale = true
    /// The 6 s watchdog fired without the Host saying anything.
    var noPicture = false
    var watchdog: [DispatchWorkItem] = []
    fileprivate var lastAck: FramePosition?
    var emitted: MediaViewState?

    // Coalesces burst decoded/released completions per stream into a single queue hop and single highest ACK.
    private let progress = PendingProgressCoalescer()

    fileprivate init(
      owner: NativeMediaLinkClient,
      channel: SharedChannel,
      mode: String,
      viewLongSide: Int,
      callbacks: MediaSubscriptionCallbacks
    ) {
      self.owner = owner
      self.channel = channel
      self.mode = mode
      self.viewLongSide = viewLongSide
      self.callbacks = callbacks
    }

    func enqueueProgress(_ header: MediaFrameHeader, decoded: Bool) {
      if progress.enqueue(header, decoded: decoded) {
        owner?.scheduleProgressDrain(for: self)
      }
    }

    func takePendingProgress() -> (decoded: [MediaFrameHeader], released: [MediaFrameHeader]) {
      progress.take()
    }

    func decoded(_ header: MediaFrameHeader) {
      enqueueProgress(header, decoded: true)
    }

    func released(_ header: MediaFrameHeader) {
      enqueueProgress(header, decoded: false)
    }

    func requestKeyframe() {
      owner?.requestKeyframe(for: self)
    }

    func setViewLongSide(_ longSide: Int) {
      owner?.setViewLongSide(for: self, longSide: longSide)
    }

    func unsubscribe() {
      owner?.unsubscribe(self)
    }
  }

  fileprivate final class StreamHandle {
    let stream: UInt32
    var channels: [SharedChannel] = []
    var config: MediaConfigBody?
    var poster: (MediaPosterHeader, Data)?
    var state: MediaStateBody?
    var acknowledged: FramePosition?
    var sentViewLongSide: Int

    init(stream: UInt32, viewLongSide: Int) {
      self.stream = stream
      self.sentViewLongSide = viewLongSide
    }
  }

  fileprivate final class SharedChannel {
    let target: MediaSubscribeTarget
    var requestId: String
    var mode: String
    var viewLongSide: Int
    weak var handle: StreamHandle?
    var subscribedViewLongSide: Int?
    var stream: UInt32? { handle?.stream }
    var phase: MediaViewPhase = .connecting
    var reason: String?
    var resubscribeWork: DispatchWorkItem?
    var resubscribeAttempts = 0
    var listeners: [ListenerHandle] = []
    var closed = false
    /// True while handing off a live channel onto a rotated socket without a stale flash.
    var rotating = false
    var rotationDeadlineWork: DispatchWorkItem?

    init(
      target: MediaSubscribeTarget,
      requestId: String,
      mode: String,
      viewLongSide: Int
    ) {
      self.target = target
      self.requestId = requestId
      self.mode = mode
      self.viewLongSide = viewLongSide
    }

    func recomputeDemand() -> (modeChanged: Bool, viewChanged: Bool) {
      var hasControl = false
      var maxControlSide = 0
      var maxAnySide = 0
      for listener in listeners where !listener.closed {
        if listener.mode == "control" {
          hasControl = true
          if listener.viewLongSide > maxControlSide { maxControlSide = listener.viewLongSide }
        }
        if listener.viewLongSide > maxAnySide { maxAnySide = listener.viewLongSide }
      }
      let nextMode = hasControl ? "control" : "watch"
      let nextView = max(256, hasControl ? maxControlSide : maxAnySide)
      let modeChanged = nextMode != mode
      mode = nextMode
      let viewChanged = nextView != viewLongSide
      viewLongSide = nextView
      return (modeChanged, viewChanged)
    }
  }

  private let endpointUrl: String
  private var authHeader: String
  private var openedAuthHeader: String = ""
  private let apiVersion: String
  private let queue: DispatchQueue
  private let onEmpty: (NativeMediaLinkClient) -> Void

  private var urlSession: URLSession?
  private var task: URLSessionWebSocketTask?
  private var rotatingSession: URLSession?
  private var rotatingTask: URLSessionWebSocketTask?
  private var rotatingAuthHeader: String = ""
  private var rotationRetryWork: DispatchWorkItem?
  private var rotationRetryAttempts = 0
  private var pingTimer: DispatchSourceTimer?
  var socketOpen = false
  var sendOverrideForTesting: ((Data) -> Void)?
  var startSocketOverrideForTesting: ((URLSessionWebSocketTask) -> Void)?
  var authRotationOverrideForTesting: ((String) -> Void)?
  var beforeBindOverrideForTesting: (() -> Void)?
  /// Runs `work` after `ms` on the link queue; tests replace it to drive time by hand.
  var schedule: (Int, DispatchWorkItem) -> Void
  private var updateRequired = false
  private var nextRequestId: UInt64 = 1
  private var reconnectAttempts = 0
  private var reconnectWork: DispatchWorkItem?
  private var idleCloseWork: DispatchWorkItem?
  private var channelsByTarget: [MediaSubscribeTarget: SharedChannel] = [:]
  private var channelsByRequest: [String: SharedChannel] = [:]
  private var handles: [UInt32: StreamHandle] = [:]

  init(
    endpointUrl: String,
    authHeader: String,
    apiVersion: String,
    queue: DispatchQueue,
    onEmpty: @escaping (NativeMediaLinkClient) -> Void
  ) {
    self.endpointUrl = endpointUrl
    self.authHeader = authHeader
    self.apiVersion = apiVersion
    self.queue = queue
    self.onEmpty = onEmpty
    self.schedule = { ms, work in queue.asyncAfter(deadline: .now() + .milliseconds(ms), execute: work) }
    super.init()
  }

  var isIdleLocked: Bool { channelsByTarget.isEmpty }

  /// Opens or refreshes an authenticated WebSocket while idle without subscribing to any target.
  func preconnectLocked(authHeader nextHeader: String) {
    guard !nextHeader.isEmpty, !updateRequired else { return }
    if !channelsByTarget.isEmpty {
      updateAuthHeaderLocked(nextHeader)
      return
    }
    if task != nil {
      if authHeader == nextHeader && openedAuthHeader == nextHeader {
        scheduleIdleCloseLocked()
        return
      }
      cancelIdleCloseLocked()
      closeSocketLocked(code: .normalClosure, reason: "Auth changed while preconnecting")
    }
    authHeader = nextHeader
    reconnectAttempts = 0
    ensureConnectedLocked()
    if task != nil {
      scheduleIdleCloseLocked()
    }
  }

  /// Closes and reports eviction if this client has no active subscriptions.
  func closeIfIdleLocked() -> Bool {
    guard channelsByTarget.isEmpty else { return false }
    cancelIdleCloseLocked()
    closeSocketLocked(code: .normalClosure, reason: "Backgrounded while idle")
    return true
  }

  func updateAuthHeaderLocked(_ nextHeader: String, subscribing: Bool = false) {
    let changed = nextHeader != authHeader
    authHeader = nextHeader
    if changed { rotationRetryAttempts = 0 }
    let needsRetry =
      socketOpen && !nextHeader.isEmpty && nextHeader != openedAuthHeader
        && rotatingTask == nil && rotatingAuthHeader.isEmpty
    if channelsByTarget.isEmpty {
      if changed && task != nil && (nextHeader.isEmpty || nextHeader != openedAuthHeader) {
        cancelIdleCloseLocked()
        closeSocketLocked(code: .normalClosure, reason: "Auth changed while idle")
        if !subscribing { onEmpty(self) }
      }
      return
    }
    guard (changed || needsRetry) && !updateRequired else { return }
    if task == nil && !socketOpen {
      // Disconnected/waiting after auth expiry: reconnect right away with the fresh token.
      cancelRotatingSocketLocked()
      reconnectWork?.cancel()
      reconnectWork = nil
      reconnectAttempts = 0
      ensureConnectedLocked()
    } else if nextHeader.isEmpty || nextHeader == openedAuthHeader {
      // Token cleared or reverted to the live socket's token: drop any in-flight rotation.
      cancelRotatingSocketLocked()
    } else {
      if !socketOpen {
        // Primary socket has not opened yet: restart it directly with the fresh token.
        closeSocketLocked(code: .normalClosure, reason: "Auth rotated")
        for channel in channelsByTarget.values where !channel.closed {
          endHostSubscriptionLocked(channel)
          setPhaseLocked(channel, .connecting)
        }
        reconnectAttempts = 0
        ensureConnectedLocked()
      } else {
        // Connect-then-swap: keep the live socket streaming while the successor opens.
        startAuthRotationLocked(nextHeader)
      }
    }
  }

  private func makeWebSocketLocked(auth: String) -> (URLSession, URLSessionWebSocketTask)? {
    guard let url = URL(string: endpointUrl) else { return nil }
    var request = URLRequest(url: url)
    if !auth.isEmpty {
      request.setValue(auth, forHTTPHeaderField: "Authorization")
    }
    if !apiVersion.isEmpty {
      request.setValue(apiVersion, forHTTPHeaderField: "x-opensteer-api-version")
      request.setValue(apiVersion, forHTTPHeaderField: "x-opensteer-api-current")
    }
    let delegateQueue = OperationQueue()
    delegateQueue.underlyingQueue = queue
    delegateQueue.maxConcurrentOperationCount = 1
    let config = URLSessionConfiguration.ephemeral
    config.waitsForConnectivity = false
    let session = URLSession(configuration: config, delegate: self, delegateQueue: delegateQueue)
    let ws = session.webSocketTask(with: request)
    ws.maximumMessageSize = MediaWireConstants.maxFramePayloadBytes + MediaWireConstants.frameHeaderBytes
    return (session, ws)
  }

  private func startAuthRotationLocked(_ nextHeader: String) {
    cancelRotatingSocketLocked()
    guard !channelsByTarget.isEmpty else { return }
    if let override = authRotationOverrideForTesting {
      rotatingAuthHeader = nextHeader
      override(nextHeader)
      return
    }
    guard let (session, ws) = makeWebSocketLocked(auth: nextHeader) else { return }
    rotatingSession = session
    rotatingTask = ws
    rotatingAuthHeader = nextHeader
    startSocketLocked(ws)
  }

  private func cancelRotationRetryLocked() {
    rotationRetryWork?.cancel()
    rotationRetryWork = nil
  }

  private func scheduleAuthRotationRetryLocked() {
    guard rotationRetryWork == nil, !updateRequired, socketOpen, !channelsByTarget.isEmpty,
      !authHeader.isEmpty, authHeader != openedAuthHeader, rotatingTask == nil
    else { return }
    let delayMs = min(15_000, 1_000 * (1 << min(rotationRetryAttempts, 4)))
    rotationRetryAttempts += 1
    let item = DispatchWorkItem { [weak self] in
      guard let self else { return }
      self.rotationRetryWork = nil
      guard !self.updateRequired, self.socketOpen, !self.channelsByTarget.isEmpty,
        !self.authHeader.isEmpty, self.authHeader != self.openedAuthHeader, self.rotatingTask == nil
      else { return }
      self.startAuthRotationLocked(self.authHeader)
    }
    rotationRetryWork = item
    schedule(delayMs, item)
  }

  private func cancelRotatingSocketLocked() {
    cancelRotationRetryLocked()
    rotatingTask?.cancel(with: .normalClosure, reason: "Rotation superseded".data(using: .utf8))
    rotatingTask = nil
    rotatingSession?.invalidateAndCancel()
    rotatingSession = nil
    rotatingAuthHeader = ""
  }

  private func clearRotationLocked(_ channel: SharedChannel) {
    channel.rotating = false
    channel.rotationDeadlineWork?.cancel()
    channel.rotationDeadlineWork = nil
  }

  private func armRotationDeadlineLocked(_ channel: SharedChannel) {
    channel.rotationDeadlineWork?.cancel()
    let item = DispatchWorkItem { [weak self, weak channel] in
      guard let self, let channel, !channel.closed, channel.rotating else { return }
      channel.rotationDeadlineWork = nil
      channel.rotating = false
      // No frame landed on the rotated socket in time: fall back to normal stale + watchdog recovery.
      self.markStaleLocked(channel)
      self.sendKeyRequestLocked(channel)
    }
    channel.rotationDeadlineWork = item
    schedule(Self.keyframeAfterMs, item)
  }

  /// Promotes an opened successor socket onto the live link without flashing `connecting`/`stale`.
  func promoteRotatedSubscriptionsLocked(nextAuthHeader: String) {
    guard !channelsByTarget.isEmpty else { return }
    cancelRotationRetryLocked()
    rotationRetryAttempts = 0
    openedAuthHeader = nextAuthHeader
    socketOpen = true
    reconnectAttempts = 0
    handles.removeAll()
    for channel in channelsByTarget.values where !channel.closed {
      channel.resubscribeWork?.cancel()
      channel.resubscribeWork = nil
      let keepLive = channel.phase == .live && channel.listeners.contains { !$0.closed && !$0.stale }
      channel.handle = nil
      channel.subscribedViewLongSide = nil
      if channelsByRequest[channel.requestId] === channel {
        channelsByRequest.removeValue(forKey: channel.requestId)
      }
      channel.requestId = "ios_sub_\(nextRequestId)"
      nextRequestId += 1
      channelsByRequest[channel.requestId] = channel
      if keepLive {
        channel.rotating = true
        for listener in channel.listeners where !listener.closed {
          listener.firstFrame = nil
          listener.lastAck = nil
        }
        armRotationDeadlineLocked(channel)
      } else {
        clearRotationLocked(channel)
        markStaleLocked(channel)
      }
      sendSubscribeLocked(channel)
    }
  }

  private func promoteRotatingSocketLocked(_ ws: URLSessionWebSocketTask) {
    guard rotatingTask === ws else { return }
    guard !channelsByTarget.isEmpty else { return cancelRotatingSocketLocked() }
    let newSession = rotatingSession
    let newAuth = rotatingAuthHeader
    rotatingTask = nil
    rotatingSession = nil
    rotatingAuthHeader = ""

    let oldTask = task
    let oldSession = urlSession
    pingTimer?.cancel()
    pingTimer = nil

    task = ws
    urlSession = newSession
    startPingTimerLocked(ws: ws)
    // Send SUBSCRIBE before closing the predecessor; Host's warm linger covers any TCP reorder.
    promoteRotatedSubscriptionsLocked(nextAuthHeader: newAuth)
    oldTask?.cancel(with: .normalClosure, reason: "Auth rotated".data(using: .utf8))
    oldSession?.invalidateAndCancel()
  }

  func failAuthRotationLocked(failedAuth: String, code: Int, authRejected: Bool) {
    if code == MediaWireConstants.updateRequiredCloseCode {
      closeSocketLocked(code: .policyViolation, reason: "Update required")
      requireUpdateLocked()
      return
    }
    let isAuthExpired = authRejected || code == 1008
    if isAuthExpired {
      // Fresh token rejected by Host (revoked/expired): end the live socket too.
      let hasNewerToken = !authHeader.isEmpty && authHeader != failedAuth
      closeSocketLocked(code: .policyViolation, reason: "Auth rejected")
      for channel in channelsByTarget.values where !channel.closed {
        channel.rotating = false
        endHostSubscriptionLocked(channel)
        if hasNewerToken {
          setPhaseLocked(channel, .connecting)
        } else {
          setPhaseLocked(channel, .failed, reason: "auth-expired")
        }
      }
      if !channelsByTarget.isEmpty {
        if hasNewerToken {
          reconnectAttempts = 0
          ensureConnectedLocked()
        } else {
          scheduleReconnectLocked(minDelayMs: 4_000)
        }
      }
      return
    }
    // Transient network error while dialing successor: keep the live primary if still up and retry rotation.
    rotatingAuthHeader = ""
    if task == nil && !socketOpen && !channelsByTarget.isEmpty {
      scheduleReconnectLocked()
    } else if socketOpen && !channelsByTarget.isEmpty && !authHeader.isEmpty && authHeader != openedAuthHeader {
      scheduleAuthRotationRetryLocked()
    }
  }

  private func handleRotatingCloseLocked(ws: URLSessionWebSocketTask, code: Int, authRejected: Bool) {
    guard rotatingTask === ws else { return }
    rotatingTask = nil
    rotatingSession?.invalidateAndCancel()
    rotatingSession = nil
    let failedAuth = rotatingAuthHeader
    rotatingAuthHeader = ""
    failAuthRotationLocked(failedAuth: failedAuth, code: code, authRejected: authRejected)
  }

  func subscribeLocked(
    authHeader: String,
    target: MediaSubscribeTarget,
    mode: String,
    viewLongSide: Int,
    callbacks: MediaSubscriptionCallbacks,
    outerToken: AsyncSubscriptionHandle? = nil
  ) -> MediaSubscriptionToken {
    if let outerToken, outerToken.isCancelled {
      reconcileIdleLocked()
      return outerToken
    }
    cancelIdleCloseLocked()
    updateAuthHeaderLocked(authHeader, subscribing: true)
    let clamped = max(128, min(4096, viewLongSide))

    if let existing = channelsByTarget[target], !existing.closed {
      let handle = ListenerHandle(
        owner: self,
        channel: existing,
        mode: mode,
        viewLongSide: clamped,
        callbacks: callbacks
      )
      beforeBindOverrideForTesting?()
      if let outerToken, !outerToken.bindLocked(owner: self, inner: handle) {
        reconcileIdleLocked()
        return outerToken
      }
      let exposedToken: MediaSubscriptionToken = outerToken ?? handle
      callbacks.onAttached?(exposedToken)
      existing.listeners.append(handle)
      let demand = existing.recomputeDemand()
      publishLocked(handle)
      syncWatchdogLocked(handle)
      if let cfg = existing.handle?.config {
        callbacks.onConfig(cfg)
      }
      if let poster = existing.handle?.poster {
        callbacks.onPoster(poster.0, poster.1)
      }

      if existing.phase == .failed && !updateRequired {
        // A view joining a failed subscription is a Retry: ask the Host again.
        retryLocked(existing)
      } else if socketOpen {
        if demand.modeChanged {
          resubscribeInPlaceLocked(existing)
        } else {
          syncRateLocked(existing.handle)
          // The joining view has no reference picture: one keyframe paints it.
          if existing.phase == .live { sendKeyRequestLocked(existing) }
        }
      } else if !updateRequired {
        ensureConnectedLocked()
      }
      outerToken?.flushPendingPreAttachLocked()
      return exposedToken
    }

    let requestId = "ios_sub_\(nextRequestId)"
    nextRequestId += 1
    let channel = SharedChannel(
      target: target,
      requestId: requestId,
      mode: mode,
      viewLongSide: clamped
    )
    if updateRequired {
      channel.phase = .failed
      channel.reason = Self.updateRequiredReason
    }
    let handle = ListenerHandle(
      owner: self,
      channel: channel,
      mode: mode,
      viewLongSide: clamped,
      callbacks: callbacks
    )
    beforeBindOverrideForTesting?()
    if let outerToken, !outerToken.bindLocked(owner: self, inner: handle) {
      reconcileIdleLocked()
      return outerToken
    }
    let exposedToken: MediaSubscriptionToken = outerToken ?? handle
    callbacks.onAttached?(exposedToken)
    channel.listeners.append(handle)
    channelsByTarget[target] = channel
    channelsByRequest[requestId] = channel
    publishLocked(handle)
    syncWatchdogLocked(handle)

    if !updateRequired {
      ensureConnectedLocked()
      if socketOpen {
        sendSubscribeLocked(channel)
      }
    }
    outerToken?.flushPendingPreAttachLocked()
    return exposedToken
  }

  private func scheduleProgressDrain(for handle: ListenerHandle) {
    queue.async { [weak self] in
      self?.drainPendingProgressLocked(handle)
    }
  }

  /// Drains coalesced decoded/released progress for one listener and emits at most one cumulative ACK.
  private func drainPendingProgressLocked(_ handle: ListenerHandle) {
    let (decodedHeaders, releasedHeaders) = handle.takePendingProgress()
    applyCoalescedProgressLocked(handle, decoded: decodedHeaders, released: releasedHeaders)
  }

  func applyCoalescedProgressLocked(
    _ handle: ListenerHandle,
    decoded: [MediaFrameHeader],
    released: [MediaFrameHeader]
  ) {
    guard !decoded.isEmpty || !released.isEmpty else { return }
    var changed = false
    for header in decoded {
      if applyProgressLocked(handle, header: header, decoded: true) { changed = true }
    }
    for header in released {
      if applyProgressLocked(handle, header: header, decoded: false) { changed = true }
    }
    if changed {
      flushAckLocked(handle.channel?.handle)
    }
  }

  /// Records a view's progress on a delivered frame; returns true if cumulative ACK may advance.
  private func applyProgressLocked(_ handle: ListenerHandle, header: MediaFrameHeader, decoded: Bool) -> Bool {
    guard !handle.closed, let channel = handle.channel, !channel.closed,
      let first = handle.firstFrame, header.stream == first.stream, header.stream == channel.stream,
      first.precedes(epoch: header.epoch, sequence: header.sequence)
    else { return false }
    if decoded {
      clearRotationLocked(channel)
      if handle.stale {
        handle.stale = false
        handle.noPicture = false
        syncWatchdogLocked(handle)
        publishLocked(handle)
      }
    }
    if handle.lastAck?.precedes(epoch: header.epoch, sequence: header.sequence) != false {
      handle.lastAck = FramePosition(stream: header.stream, epoch: header.epoch, sequence: header.sequence)
      return true
    }
    return false
  }

  /// Acknowledge the common decoder progress once, including across distinct requests.
  private func flushAckLocked(_ handle: StreamHandle?) {
    guard socketOpen, let handle else { return }
    var earliest: FramePosition?
    for channel in handle.channels {
      for listener in channel.listeners where listener.firstFrame != nil {
        guard let ack = listener.lastAck else { return }
        if earliest?.precedes(epoch: ack.epoch, sequence: ack.sequence) != true { earliest = ack }
      }
    }
    guard let earliest else { return }
    if let acknowledged = handle.acknowledged,
      earliest.precedes(epoch: acknowledged.epoch, sequence: acknowledged.sequence) { return }
    handle.acknowledged = earliest
    sendBinaryLocked(MediaWire.encodeAck(stream: handle.stream, epoch: earliest.epoch, sequence: earliest.sequence))
  }

  private func syncRateLocked(_ handle: StreamHandle?) {
    guard socketOpen, let handle else { return }
    let consumers = handle.channels.flatMap(\.listeners)
    let controls = consumers.filter { $0.mode == "control" }
    guard let largest = (controls.isEmpty ? consumers : controls).map(\.viewLongSide).max() else { return }
    let next = max(256, largest)
    guard next != handle.sentViewLongSide else { return }
    handle.sentViewLongSide = next
    sendBinaryLocked(MediaWire.encodeRate(stream: handle.stream, maxBitrateBps: 0, maxFps: 0,
      maxLongSide: UInt16(next)))
  }

  private func requestKeyframe(for handle: ListenerHandle) {
    queue.async { [weak self] in
      self?.requestKeyframeLocked(handle)
    }
  }

  func requestKeyframeLocked(_ handle: ListenerHandle) {
    guard !handle.closed, let channel = handle.channel, !channel.closed else { return }
    sendKeyRequestLocked(channel)
  }

  private func sendKeyRequestLocked(_ channel: SharedChannel) {
    guard socketOpen, let handle = channel.handle, channel.phase != .protected else { return }
    sendBinaryLocked(MediaWire.encodeKeyReq(stream: handle.stream, epoch: handle.config?.epoch ?? 0))
  }

  private func setViewLongSide(for handle: ListenerHandle, longSide: Int) {
    queue.async { [weak self] in
      self?.setViewLongSideLocked(handle, longSide: longSide)
    }
  }

  func setViewLongSideLocked(_ handle: ListenerHandle, longSide: Int) {
    let clamped = max(128, min(4096, longSide))
    guard !handle.closed, let channel = handle.channel, !channel.closed else { return }
    if handle.viewLongSide == clamped { return }
    handle.viewLongSide = clamped
    _ = channel.recomputeDemand()
    syncRateLocked(channel.handle)
  }

  func unsubscribeTokenLocked(_ token: MediaSubscriptionToken) {
    guard let handle = token as? ListenerHandle else { return }
    unsubscribeLocked(handle)
  }

  private func unsubscribe(_ handle: ListenerHandle) {
    queue.async { [weak self] in
      self?.unsubscribeLocked(handle)
    }
  }

  private func unsubscribeLocked(_ handle: ListenerHandle) {
    guard !handle.closed else { return }
    handle.closed = true
    disarmWatchdogLocked(handle)
    guard let channel = handle.channel, !channel.closed else { return }
    channel.listeners.removeAll { $0 === handle || $0.closed }

    if !channel.listeners.isEmpty {
      let demand = channel.recomputeDemand()
      if demand.modeChanged && !updateRequired && socketOpen {
        resubscribeInPlaceLocked(channel)
      } else {
        syncRateLocked(channel.handle)
        flushAckLocked(channel.handle)
      }
      return
    }

    // Last listener left: tear down this shared server subscription safely.
    channel.closed = true
    channel.resubscribeWork?.cancel()
    channel.resubscribeWork = nil
    if channelsByTarget[channel.target] === channel {
      channelsByTarget.removeValue(forKey: channel.target)
    }
    if channelsByRequest[channel.requestId] === channel {
      channelsByRequest.removeValue(forKey: channel.requestId)
    }
    sendUnsubscribeLocked(channel)
    endHostSubscriptionLocked(channel)
    reconcileIdleLocked()
  }

  private func reconcileIdleLocked() {
    guard channelsByTarget.isEmpty else { return }
    // Only a primary authenticated with the current token may linger.
    if task != nil && !updateRequired && authHeader == openedAuthHeader {
      cancelRotatingSocketLocked()
      scheduleIdleCloseLocked()
    } else {
      cancelIdleCloseLocked()
      closeSocketLocked(code: .normalClosure, reason: "Idle")
      onEmpty(self)
    }
  }

  private func cancelIdleCloseLocked() {
    idleCloseWork?.cancel()
    idleCloseWork = nil
  }

  private func scheduleIdleCloseLocked() {
    cancelIdleCloseLocked()
    let item = DispatchWorkItem { [weak self] in
      guard let self else { return }
      self.idleCloseWork = nil
      guard self.channelsByTarget.isEmpty else { return }
      self.closeSocketLocked(code: .normalClosure, reason: "Idle")
      self.onEmpty(self)
    }
    idleCloseWork = item
    schedule(Self.idleDisconnectMs, item)
  }

  private func ensureConnectedLocked() {
    guard !updateRequired, task == nil, let (session, ws) = makeWebSocketLocked(auth: authHeader) else { return }
    reconnectWork?.cancel()
    reconnectWork = nil
    openedAuthHeader = authHeader
    self.urlSession = session
    self.task = ws
    self.socketOpen = false
    startSocketLocked(ws)
  }

  private func startSocketLocked(_ ws: URLSessionWebSocketTask) {
    if let override = startSocketOverrideForTesting { return override(ws) }
    ws.resume()
    receiveNextLocked(ws)
  }

  private func receiveNextLocked(_ ws: URLSessionWebSocketTask) {
    ws.receive { [weak self] result in
      guard let self else { return }
      self.queue.async {
        guard self.task === ws || self.rotatingTask === ws else { return }
        switch result {
        case .success(let message):
          if self.task === ws, case .data(let data) = message {
            self.handleRecordLocked(data)
          }
          self.receiveNextLocked(ws)
        case .failure:
          let httpCode = (ws.response as? HTTPURLResponse)?.statusCode
          let authRejected = httpCode == 401 || httpCode == 403
          let code = authRejected ? 1008 : 1006
          if self.rotatingTask === ws {
            self.handleRotatingCloseLocked(ws: ws, code: code, authRejected: authRejected)
          } else {
            self.handleCloseLocked(ws: ws, code: code, authRejected: authRejected)
          }
        }
      }
    }
  }

  func urlSession(
    _ session: URLSession,
    webSocketTask: URLSessionWebSocketTask,
    didOpenWithProtocol protocol: String?
  ) {
    if rotatingTask === webSocketTask {
      promoteRotatingSocketLocked(webSocketTask)
      return
    }
    guard task === webSocketTask else { return }
    socketOpen = true
    reconnectAttempts = 0
    startPingTimerLocked(ws: webSocketTask)
    for channel in channelsByTarget.values where !channel.closed {
      channel.resubscribeWork?.cancel()
      channel.resubscribeWork = nil
      sendSubscribeLocked(channel)
    }
  }

  private func startPingTimerLocked(ws: URLSessionWebSocketTask) {
    pingTimer?.cancel()
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now() + .seconds(20), repeating: .seconds(20))
    timer.setEventHandler { [weak self] in
      guard let self, self.task === ws, self.socketOpen else { return }
      ws.sendPing { [weak self] error in
        guard error != nil, let self else { return }
        self.queue.async {
          self.handleCloseLocked(ws: ws, code: 1006, authRejected: false)
        }
      }
    }
    timer.resume()
    pingTimer = timer
  }

  func urlSession(
    _ session: URLSession,
    webSocketTask: URLSessionWebSocketTask,
    didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
    reason: Data?
  ) {
    let code = closeCode.rawValue
    if rotatingTask === webSocketTask {
      handleRotatingCloseLocked(ws: webSocketTask, code: code, authRejected: code == 1008)
      return
    }
    handleCloseLocked(ws: webSocketTask, code: code, authRejected: code == 1008)
  }

  func urlSession(_ session: URLSession, task completedTask: URLSessionTask, didCompleteWithError error: Error?) {
    guard let ws = completedTask as? URLSessionWebSocketTask else { return }
    let httpCode = (completedTask.response as? HTTPURLResponse)?.statusCode
    let authRejected = httpCode == 401 || httpCode == 403
    let code = authRejected ? 1008 : 1006
    if rotatingTask === ws {
      handleRotatingCloseLocked(ws: ws, code: code, authRejected: authRejected)
      return
    }
    guard self.task === ws else { return }
    handleCloseLocked(ws: ws, code: code, authRejected: authRejected)
  }

  private func handleCloseLocked(ws: URLSessionWebSocketTask, code: Int, authRejected: Bool) {
    guard task === ws else { return }
    cancelRotationRetryLocked()
    pingTimer?.cancel()
    pingTimer = nil
    task = nil
    socketOpen = false
    urlSession?.invalidateAndCancel()
    urlSession = nil
    handles.removeAll()

    if channelsByTarget.isEmpty {
      cancelRotatingSocketLocked()
      cancelIdleCloseLocked()
      onEmpty(self)
      return
    }
    if code == MediaWireConstants.updateRequiredCloseCode {
      cancelRotatingSocketLocked()
      requireUpdateLocked()
      return
    }

    let rotationInFlight = rotatingTask != nil && rotatingAuthHeader == authHeader
    let isAuthExpired = authRejected || code == 1008
    let hasFreshToken = isAuthExpired && !authHeader.isEmpty && authHeader != openedAuthHeader
    for channel in channelsByTarget.values where !channel.closed {
      channel.rotating = false
      endHostSubscriptionLocked(channel)
      if isAuthExpired && !hasFreshToken && !rotationInFlight {
        setPhaseLocked(channel, .failed, reason: "auth-expired")
      } else {
        setPhaseLocked(channel, .connecting)
      }
    }

    if !rotationInFlight {
      if hasFreshToken {
        reconnectAttempts = 0
        ensureConnectedLocked()
      } else {
        scheduleReconnectLocked(minDelayMs: isAuthExpired ? 4_000 : nil)
      }
    }
  }

  private func requireUpdateLocked() {
    updateRequired = true
    for channel in channelsByTarget.values where !channel.closed {
      channel.resubscribeWork?.cancel()
      channel.resubscribeWork = nil
      endHostSubscriptionLocked(channel)
      setPhaseLocked(channel, .failed, reason: Self.updateRequiredReason)
    }
  }

  private func scheduleReconnectLocked(minDelayMs: Int? = nil) {
    guard reconnectWork == nil, !updateRequired, !channelsByTarget.isEmpty else { return }
    let backoffMs = min(4_000, 250 * (1 << min(reconnectAttempts, 4)))
    let delayMs = max(minDelayMs ?? 0, backoffMs)
    reconnectAttempts += 1
    let item = DispatchWorkItem { [weak self] in
      guard let self else { return }
      self.reconnectWork = nil
      if !self.channelsByTarget.isEmpty {
        self.ensureConnectedLocked()
      }
    }
    reconnectWork = item
    schedule(delayMs, item)
  }

  private func closeSocketLocked(code: URLSessionWebSocketTask.CloseCode, reason: String) {
    cancelRotatingSocketLocked()
    pingTimer?.cancel()
    pingTimer = nil
    reconnectWork?.cancel()
    reconnectWork = nil
    socketOpen = false
    task?.cancel(with: code, reason: reason.data(using: .utf8))
    task = nil
    urlSession?.invalidateAndCancel()
    urlSession = nil
    handles.removeAll()
  }

  private func scheduleResubscribeLocked(_ channel: SharedChannel) {
    guard channel.resubscribeWork == nil, !channel.closed, !updateRequired else { return }
    let delayMs = min(4_000, 250 * (1 << min(channel.resubscribeAttempts, 4)))
    channel.resubscribeAttempts += 1
    let item = DispatchWorkItem { [weak self, weak channel] in
      guard let self, let channel, !channel.closed, !self.updateRequired else { return }
      channel.resubscribeWork = nil
      if self.socketOpen {
        self.resubscribeInPlaceLocked(channel)
      } else {
        self.ensureConnectedLocked()
      }
    }
    channel.resubscribeWork = item
    schedule(delayMs, item)
  }

  /// Asks the Host again for a subscription it reported failed.
  private func retryLocked(_ channel: SharedChannel) {
    for listener in channel.listeners { listener.noPicture = false }
    setPhaseLocked(channel, .connecting)
    if socketOpen {
      resubscribeInPlaceLocked(channel)
    } else {
      ensureConnectedLocked()
    }
  }

  private func resubscribeInPlaceLocked(_ channel: SharedChannel) {
    channel.resubscribeWork?.cancel()
    channel.resubscribeWork = nil
    if channelsByRequest[channel.requestId] === channel {
      channelsByRequest.removeValue(forKey: channel.requestId)
    }
    sendUnsubscribeLocked(channel)
    endHostSubscriptionLocked(channel)
    channel.requestId = "ios_sub_\(nextRequestId)"
    nextRequestId += 1
    channelsByRequest[channel.requestId] = channel
    sendSubscribeLocked(channel)
  }

  private func sendSubscribeLocked(_ channel: SharedChannel) {
    let body = MediaSubscribeBody(
      requestId: channel.requestId,
      target: channel.target,
      mode: channel.mode,
      maxLongSide: maxDecodableLongSide,
      viewLongSide: channel.viewLongSide
    )
    if let data = try? MediaWire.encodeControl(type: .subscribe, stream: 0, body: body) {
      channel.subscribedViewLongSide = channel.viewLongSide
      sendBinaryLocked(data)
    }
  }

  private func sendBinaryLocked(_ data: Data) {
    if let sendOverrideForTesting {
      guard socketOpen else { return }
      sendOverrideForTesting(data)
      return
    }
    guard socketOpen, let task else { return }
    task.send(.data(data)) { _ in }
  }

  private func sendUnsubscribeLocked(_ channel: SharedChannel) {
    guard socketOpen, channel.subscribedViewLongSide != nil else { return }
    let stream = channel.stream
    if let record = try? MediaWire.encodeControl(type: .unsubscribe, stream: stream ?? 0,
      body: MediaUnsubscribeBody(stream: stream, requestId: channel.requestId)) {
      sendBinaryLocked(record)
    }
  }

  private func detachLocked(_ channel: SharedChannel) {
    guard let handle = channel.handle else { return }
    channel.handle = nil
    handle.channels.removeAll { $0 === channel }
    guard handles[handle.stream] === handle else { return }
    if handle.channels.isEmpty {
      handles.removeValue(forKey: handle.stream)
    } else {
      flushAckLocked(handle)
      syncRateLocked(handle)
    }
  }

  /// The channel's Host subscription ended: it subscribes again before it shows anything new.
  private func endHostSubscriptionLocked(_ channel: SharedChannel) {
    clearRotationLocked(channel)
    detachLocked(channel)
    channel.subscribedViewLongSide = nil
    markStaleLocked(channel)
  }

  /// A Host subscription began or ended: every view is stale until it decodes one of its frames.
  private func markStaleLocked(_ channel: SharedChannel, publish: Bool = true) {
    for listener in channel.listeners where !listener.closed {
      listener.firstFrame = nil
      listener.lastAck = nil
      if !listener.stale {
        listener.stale = true
        if publish {
          syncWatchdogLocked(listener)
          publishLocked(listener)
        }
      }
    }
  }

  private func setPhaseLocked(_ channel: SharedChannel, _ phase: MediaViewPhase, reason: String? = nil) {
    let recovered = phase == .protected || (channel.phase == .failed && phase != .failed)
    channel.phase = phase
    channel.reason = phase == .failed || phase == .protected ? reason : nil
    for listener in channel.listeners where !listener.closed {
      // Once the Host has spoken again after a failure, the 6 s watchdog starts afresh.
      if recovered { listener.noPicture = false }
      syncWatchdogLocked(listener)
      publishLocked(listener)
    }
  }

  private func publishLocked(_ handle: ListenerHandle) {
    guard !handle.closed, let channel = handle.channel else { return }
    let next: MediaViewState
    if channel.phase == .protected {
      next = MediaViewState(phase: .protected, reason: channel.reason, stale: true)
    } else if channel.phase == .failed {
      next = MediaViewState(phase: .failed, reason: channel.reason ?? "failed", stale: handle.stale)
    } else if handle.noPicture {
      next = MediaViewState(phase: .failed, reason: "no-picture", stale: handle.stale)
    } else {
      next = MediaViewState(phase: channel.phase, reason: nil, stale: handle.stale)
    }
    guard next != handle.emitted else { return }
    handle.emitted = next
    handle.callbacks.onState(next)
  }

  /// Runs the first-picture watchdog only while a view is stale and the Host has not said it failed.
  private func syncWatchdogLocked(_ handle: ListenerHandle) {
    let wanted =
      !handle.closed && handle.stale && !handle.noPicture
        && handle.channel?.phase != .failed && handle.channel?.phase != .protected
    guard wanted else {
      disarmWatchdogLocked(handle)
      return
    }
    guard handle.watchdog.isEmpty else { return }
    let keyframe = DispatchWorkItem { [weak self, weak handle] in
      guard let self, let channel = handle?.channel else { return }
      self.sendKeyRequestLocked(channel)
    }
    let fail = DispatchWorkItem { [weak self, weak handle] in
      guard let self, let handle else { return }
      handle.watchdog = []
      handle.noPicture = true
      self.publishLocked(handle)
    }
    handle.watchdog = [keyframe, fail]
    schedule(Self.keyframeAfterMs, keyframe)
    schedule(Self.noPictureAfterMs, fail)
  }

  private func disarmWatchdogLocked(_ handle: ListenerHandle) {
    for item in handle.watchdog { item.cancel() }
    handle.watchdog = []
  }

  func handleRecordLocked(_ data: Data) {
    let record: MediaWireRecord
    do {
      record = try MediaWire.decode(data)
    } catch MediaWireError.unsupportedVersion {
      closeSocketLocked(code: .policyViolation, reason: "Unsupported media wire version")
      requireUpdateLocked()
      return
    } catch {
      return
    }

    switch record {
    case .frame(let header, let payload):
      guard let handle = handles[header.stream], handle.state?.state != "protected" else { return }
      for channel in handle.channels {
        for listener in channel.listeners {
          if listener.firstFrame == nil {
            listener.firstFrame = FramePosition(stream: header.stream, epoch: header.epoch, sequence: header.sequence)
          }
          listener.callbacks.onFrame(header, payload)
        }
      }

    case .poster(let header, let payload):
      guard let handle = handles[header.stream], handle.state?.state != "protected" else { return }
      handle.poster = (header, payload)
      for listener in handle.channels.flatMap(\.listeners) { listener.callbacks.onPoster(header, payload) }

    case .open(let stream, let body):
      guard let requestId = body.requestId, let channel = channelsByRequest[requestId],
        let subscribedSize = channel.subscribedViewLongSide, channel.stream != stream
      else { return }
      detachLocked(channel)
      if !channel.rotating {
        markStaleLocked(channel)
      }
      channel.resubscribeAttempts = 0
      let alias = handles[stream]
      let handle = alias ?? StreamHandle(stream: stream, viewLongSide: subscribedSize)
      handle.channels.append(channel)
      handles[stream] = handle
      channel.handle = handle
      if let state = handle.state { applyStateLocked(channel, state) }
      if let config = handle.config {
        for listener in channel.listeners { listener.callbacks.onConfig(config) }
      }
      if let (header, payload) = handle.poster {
        for listener in channel.listeners { listener.callbacks.onPoster(header, payload) }
      }
      syncRateLocked(handle)
      if alias != nil && channel.phase == .live { sendKeyRequestLocked(channel) }

    case .config(let stream, let body):
      guard let handle = handles[stream] else { return }
      handle.config = body
      for listener in handle.channels.flatMap(\.listeners) { listener.callbacks.onConfig(body) }

    case .state(let stream, let body):
      guard let handle = handles[stream] else { return }
      handle.state = body
      if body.state == "protected" { handle.poster = nil }
      for channel in handle.channels { applyStateLocked(channel, body) }

    case .close(let stream, let body):
      let channels: [SharedChannel]
      if let requestId = body.requestId {
        channels = channelsByRequest[requestId].map { [$0] } ?? []
      } else {
        channels = handles[stream]?.channels ?? []
      }
      for channel in channels {
        endHostSubscriptionLocked(channel)
        if body.tryAgain == true && !updateRequired {
          setPhaseLocked(channel, .connecting)
          scheduleResubscribeLocked(channel)
        } else {
          setPhaseLocked(channel, .failed, reason: body.reason ?? "closed")
        }
      }

    case .ack, .keyReq, .rate, .subscribe, .unsubscribe:
      break
    }
  }
  private func applyStateLocked(_ channel: SharedChannel, _ body: MediaStateBody) {
    switch body.state {
    case "starting":
      if !channel.rotating { setPhaseLocked(channel, .connecting) }
    case "live":
      setPhaseLocked(channel, .live)
    case "asleep":
      clearRotationLocked(channel)
      setPhaseLocked(channel, .failed, reason: "asleep")
    case "protected":
      clearRotationLocked(channel)
      markStaleLocked(channel, publish: false)
      setPhaseLocked(channel, .protected, reason: body.reason)
    default:
      clearRotationLocked(channel)
      setPhaseLocked(channel, .failed, reason: body.reason ?? body.state)
    }
  }

}
