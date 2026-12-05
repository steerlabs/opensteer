import Foundation

public enum MediaViewPhase: String {
  case connecting, live, failed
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

  private struct PoolKey: Hashable {
    let url: String
    let apiVersion: String
  }

  private let queue = DispatchQueue(label: "com.opensteer.media-link", qos: .userInteractive)
  private var clients: [PoolKey: NativeMediaLinkClient] = [:]

  public func updateAuthHeader(endpointUrl: String, apiVersion: String, authHeader: String) {
    let key = PoolKey(url: endpointUrl, apiVersion: apiVersion)
    queue.async { [weak self] in
      self?.clients[key]?.updateAuthHeaderLocked(authHeader)
    }
  }

  public func subscribe(
    endpointUrl: String,
    authHeader: String,
    apiVersion: String,
    sessionId: String,
    surfaceId: String,
    mode: String,
    viewLongSide: Int,
    callbacks: MediaSubscriptionCallbacks
  ) -> MediaSubscriptionToken {
    let key = PoolKey(url: endpointUrl, apiVersion: apiVersion)
    var token: MediaSubscriptionToken!
    queue.sync {
      let client: NativeMediaLinkClient
      if let existing = clients[key] {
        client = existing
        client.updateAuthHeaderLocked(authHeader)
      } else {
        client = NativeMediaLinkClient(
          endpointUrl: endpointUrl,
          authHeader: authHeader,
          apiVersion: apiVersion,
          queue: queue,
          onEmpty: { [weak self] emptyClient in
            if self?.clients[key] === emptyClient {
              self?.clients.removeValue(forKey: key)
            }
          }
        )
        clients[key] = client
      }
      token = client.subscribeLocked(
        sessionId: sessionId,
        surfaceId: surfaceId,
        mode: mode,
        viewLongSide: viewLongSide,
        callbacks: callbacks
      )
    }
    return token
  }
}

final class NativeMediaLinkClient: NSObject, URLSessionWebSocketDelegate {
  private static let keyframeAfterMs = 1_000
  private static let noPictureAfterMs = 6_000
  private static let updateRequiredReason = "update-required"

  private struct TargetKey: Hashable {
    let sessionId: String
    let surfaceId: String
  }

  private struct FramePosition {
    let stream: UInt32
    let epoch: UInt32
    let sequence: UInt32

    func precedes(epoch: UInt32, sequence: UInt32) -> Bool {
      self.epoch < epoch || (self.epoch == epoch && self.sequence <= sequence)
    }
  }

  private final class ListenerHandle: MediaSubscriptionToken {
    weak var owner: NativeMediaLinkClient?
    weak var channel: SharedChannel?
    let mode: String
    var viewLongSide: Int
    let callbacks: MediaSubscriptionCallbacks
    var closed = false
    /// The first frame handed to this view on the channel's current Host subscription.
    var firstFrame: FramePosition?
    var stale = true
    /// The 6 s watchdog fired without the Host saying anything.
    var noPicture = false
    var watchdog: [DispatchWorkItem] = []
    var lastAck: (epoch: UInt32, sequence: UInt32)?
    var emitted: MediaViewState?

    init(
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

    func decoded(_ header: MediaFrameHeader) {
      owner?.decoded(for: self, header: header)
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

  private final class SharedChannel {
    let targetKey: TargetKey
    var requestId: String
    let sessionId: String
    let surfaceId: String
    var mode: String
    var viewLongSide: Int
    var stream: UInt32?
    var phase: MediaViewPhase = .connecting
    var reason: String?
    var lastConfig: MediaConfigBody?
    var lastPoster: (MediaPosterHeader, Data)?
    var resubscribeWork: DispatchWorkItem?
    var resubscribeAttempts = 0
    var listeners: [ListenerHandle] = []
    var closed = false

    init(
      targetKey: TargetKey,
      requestId: String,
      sessionId: String,
      surfaceId: String,
      mode: String,
      viewLongSide: Int
    ) {
      self.targetKey = targetKey
      self.requestId = requestId
      self.sessionId = sessionId
      self.surfaceId = surfaceId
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
  private var pingTimer: DispatchSourceTimer?
  var socketOpen = false
  var sendOverrideForTesting: ((Data) -> Void)?
  /// Runs `work` after `ms` on the link queue; tests replace it to drive time by hand.
  var schedule: (Int, DispatchWorkItem) -> Void
  private var updateRequired = false
  private var nextRequestId: UInt64 = 1
  private var reconnectAttempts = 0
  private var reconnectWork: DispatchWorkItem?
  private var channelsByTarget: [TargetKey: SharedChannel] = [:]
  private var channelsByRequest: [String: SharedChannel] = [:]
  private var channelsByStream: [UInt32: SharedChannel] = [:]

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

  func updateAuthHeaderLocked(_ nextHeader: String) {
    let changed = nextHeader != authHeader
    authHeader = nextHeader
    guard changed && !updateRequired && !channelsByTarget.isEmpty else { return }
    if task == nil {
      // Disconnected/waiting after auth expiry: reconnect right away with the fresh token.
      reconnectWork?.cancel()
      reconnectWork = nil
      reconnectAttempts = 0
      ensureConnectedLocked()
    } else if !nextHeader.isEmpty && nextHeader != openedAuthHeader {
      // Rotate onto the refreshed bearer token before the old socket hits the Host's expiry close.
      closeSocketLocked(code: .normalClosure, reason: "Auth rotated")
      for channel in channelsByTarget.values where !channel.closed {
        endHostSubscriptionLocked(channel)
        setPhaseLocked(channel, .connecting)
      }
      reconnectAttempts = 0
      ensureConnectedLocked()
    }
  }

  func subscribeLocked(
    sessionId: String,
    surfaceId: String,
    mode: String,
    viewLongSide: Int,
    callbacks: MediaSubscriptionCallbacks
  ) -> MediaSubscriptionToken {
    let clamped = max(128, min(4096, viewLongSide))
    let targetKey = TargetKey(sessionId: sessionId, surfaceId: surfaceId)

    if let existing = channelsByTarget[targetKey], !existing.closed {
      let handle = ListenerHandle(
        owner: self,
        channel: existing,
        mode: mode,
        viewLongSide: clamped,
        callbacks: callbacks
      )
      callbacks.onAttached?(handle)
      existing.listeners.append(handle)
      let demand = existing.recomputeDemand()
      publishLocked(handle)
      syncWatchdogLocked(handle)
      if let cfg = existing.lastConfig {
        callbacks.onConfig(cfg)
      }
      if let poster = existing.lastPoster {
        callbacks.onPoster(poster.0, poster.1)
      }

      if existing.phase == .failed && !updateRequired {
        // A view joining a failed subscription is a Retry: ask the Host again.
        retryLocked(existing)
      } else if socketOpen {
        if demand.modeChanged {
          resubscribeInPlaceLocked(existing)
        } else if let stream = existing.stream {
          if demand.viewChanged {
            sendBinaryLocked(
              MediaWire.encodeRate(
                stream: stream,
                maxBitrateBps: 0,
                maxFps: 0,
                maxLongSide: UInt16(existing.viewLongSide)
              )
            )
          }
          // The joining view has no reference picture: one keyframe paints it.
          if existing.phase == .live {
            sendBinaryLocked(
              MediaWire.encodeKeyReq(stream: stream, epoch: existing.lastConfig?.epoch ?? 0)
            )
          }
        }
      } else if !updateRequired {
        ensureConnectedLocked()
      }
      return handle
    }

    let requestId = "ios_sub_\(nextRequestId)"
    nextRequestId += 1
    let channel = SharedChannel(
      targetKey: targetKey,
      requestId: requestId,
      sessionId: sessionId,
      surfaceId: surfaceId,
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
    callbacks.onAttached?(handle)
    channel.listeners.append(handle)
    channelsByTarget[targetKey] = channel
    channelsByRequest[requestId] = channel
    publishLocked(handle)
    syncWatchdogLocked(handle)

    if !updateRequired {
      ensureConnectedLocked()
      if socketOpen {
        sendSubscribeLocked(channel)
      }
    }
    return handle
  }

  private func decoded(for handle: ListenerHandle, header: MediaFrameHeader) {
    queue.async { [weak self] in
      self?.decodedLocked(handle, header: header)
    }
  }

  private func decodedLocked(_ handle: ListenerHandle, header: MediaFrameHeader) {
    guard !handle.closed, let channel = handle.channel, !channel.closed,
      let first = handle.firstFrame, header.stream == first.stream, header.stream == channel.stream,
      first.precedes(epoch: header.epoch, sequence: header.sequence)
    else { return }
    if handle.stale {
      handle.stale = false
      handle.noPicture = false
      syncWatchdogLocked(handle)
      publishLocked(handle)
    }
    handle.lastAck = (header.epoch, header.sequence)
    flushAckLocked(channel)
  }

  /// ACKs the oldest picture any view has decoded, so a fast thumbnail never outruns the viewport.
  private func flushAckLocked(_ channel: SharedChannel) {
    guard socketOpen, let stream = channel.stream else { return }
    var minAck: (epoch: UInt32, sequence: UInt32)?
    for listener in channel.listeners where !listener.closed {
      guard let ack = listener.lastAck else { continue }
      if let current = minAck,
        current.epoch < ack.epoch || (current.epoch == ack.epoch && current.sequence <= ack.sequence)
      {
        continue
      }
      minAck = ack
    }
    if let minAck {
      sendBinaryLocked(MediaWire.encodeAck(stream: stream, epoch: minAck.epoch, sequence: minAck.sequence))
    }
  }

  private func requestKeyframe(for handle: ListenerHandle) {
    queue.async { [weak self] in
      guard let self, !handle.closed, let channel = handle.channel, !channel.closed else { return }
      self.sendKeyRequestLocked(channel)
    }
  }

  private func sendKeyRequestLocked(_ channel: SharedChannel) {
    guard socketOpen, let stream = channel.stream else { return }
    sendBinaryLocked(MediaWire.encodeKeyReq(stream: stream, epoch: channel.lastConfig?.epoch ?? 0))
  }

  private func setViewLongSide(for handle: ListenerHandle, longSide: Int) {
    let clamped = max(128, min(4096, longSide))
    queue.async { [weak self] in
      guard let self, !handle.closed, let channel = handle.channel, !channel.closed else { return }
      if handle.viewLongSide == clamped { return }
      handle.viewLongSide = clamped
      let demand = channel.recomputeDemand()
      if demand.viewChanged, self.socketOpen, let stream = channel.stream {
        self.sendBinaryLocked(
          MediaWire.encodeRate(
            stream: stream,
            maxBitrateBps: 0,
            maxFps: 0,
            maxLongSide: UInt16(channel.viewLongSide)
          )
        )
      }
    }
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
        if demand.viewChanged, socketOpen, let stream = channel.stream {
          sendBinaryLocked(
            MediaWire.encodeRate(
              stream: stream,
              maxBitrateBps: 0,
              maxFps: 0,
              maxLongSide: UInt16(channel.viewLongSide)
            )
          )
        }
        // Release any acknowledgement the departed view was holding back.
        flushAckLocked(channel)
      }
      return
    }

    // Last listener left: tear down this shared server subscription safely.
    channel.closed = true
    channel.resubscribeWork?.cancel()
    channel.resubscribeWork = nil
    if channelsByTarget[channel.targetKey] === channel {
      channelsByTarget.removeValue(forKey: channel.targetKey)
    }
    if channelsByRequest[channel.requestId] === channel {
      channelsByRequest.removeValue(forKey: channel.requestId)
    }
    let stream = channel.stream
    if let stream, channelsByStream[stream] === channel {
      channelsByStream.removeValue(forKey: stream)
    }
    if socketOpen {
      if let encoded = try? MediaWire.encodeControl(
        type: .unsubscribe,
        stream: stream ?? 0,
        body: MediaUnsubscribeBody(stream: stream, requestId: channel.requestId)
      ) {
        sendBinaryLocked(encoded)
      }
    }
    if channelsByTarget.isEmpty {
      closeSocketLocked(code: .normalClosure, reason: "Idle")
      onEmpty(self)
    }
  }

  private func ensureConnectedLocked() {
    guard !updateRequired, task == nil, let url = URL(string: endpointUrl) else { return }
    reconnectWork?.cancel()
    reconnectWork = nil

    var request = URLRequest(url: url)
    openedAuthHeader = authHeader
    if !authHeader.isEmpty {
      request.setValue(authHeader, forHTTPHeaderField: "Authorization")
    }
    if !apiVersion.isEmpty {
      request.setValue(apiVersion, forHTTPHeaderField: "x-opensteer-api-version")
      request.setValue(apiVersion, forHTTPHeaderField: "x-opensteer-api-current")
    }
    let delegateQueue = OperationQueue()
    delegateQueue.underlyingQueue = queue
    delegateQueue.maxConcurrentOperationCount = 1
    let config = URLSessionConfiguration.default
    config.waitsForConnectivity = false
    let session = URLSession(configuration: config, delegate: self, delegateQueue: delegateQueue)
    let ws = session.webSocketTask(with: request)
    ws.maximumMessageSize = MediaWireConstants.maxFramePayloadBytes + MediaWireConstants.frameHeaderBytes
    self.urlSession = session
    self.task = ws
    self.socketOpen = false
    ws.resume()
    receiveNextLocked(ws)
  }

  private func receiveNextLocked(_ ws: URLSessionWebSocketTask) {
    ws.receive { [weak self] result in
      guard let self else { return }
      self.queue.async {
        guard self.task === ws else { return }
        switch result {
        case .success(let message):
          if case .data(let data) = message {
            self.handleRecordLocked(data)
          }
          self.receiveNextLocked(ws)
        case .failure:
          let httpCode = (ws.response as? HTTPURLResponse)?.statusCode
          let authRejected = httpCode == 401 || httpCode == 403
          self.handleCloseLocked(ws: ws, code: authRejected ? 1008 : 1006, authRejected: authRejected)
        }
      }
    }
  }

  func urlSession(
    _ session: URLSession,
    webSocketTask: URLSessionWebSocketTask,
    didOpenWithProtocol protocol: String?
  ) {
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
    handleCloseLocked(ws: webSocketTask, code: code, authRejected: code == 1008)
  }

  func urlSession(_ session: URLSession, task completedTask: URLSessionTask, didCompleteWithError error: Error?) {
    guard let ws = completedTask as? URLSessionWebSocketTask, self.task === ws else { return }
    let httpCode = (completedTask.response as? HTTPURLResponse)?.statusCode
    let authRejected = httpCode == 401 || httpCode == 403
    handleCloseLocked(ws: ws, code: authRejected ? 1008 : 1006, authRejected: authRejected)
  }

  private func handleCloseLocked(ws: URLSessionWebSocketTask, code: Int, authRejected: Bool) {
    guard task === ws else { return }
    pingTimer?.cancel()
    pingTimer = nil
    task = nil
    socketOpen = false
    urlSession?.invalidateAndCancel()
    urlSession = nil
    channelsByStream.removeAll()

    if code == MediaWireConstants.updateRequiredCloseCode {
      requireUpdateLocked()
      return
    }

    let isAuthExpired = authRejected || code == 1008
    let hasFreshToken = isAuthExpired && !authHeader.isEmpty && authHeader != openedAuthHeader
    for channel in channelsByTarget.values where !channel.closed {
      endHostSubscriptionLocked(channel)
      if isAuthExpired && !hasFreshToken {
        setPhaseLocked(channel, .failed, reason: "auth-expired")
      } else {
        setPhaseLocked(channel, .connecting)
      }
    }

    if !channelsByTarget.isEmpty {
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
    pingTimer?.cancel()
    pingTimer = nil
    reconnectWork?.cancel()
    reconnectWork = nil
    socketOpen = false
    task?.cancel(with: code, reason: reason.data(using: .utf8))
    task = nil
    urlSession?.invalidateAndCancel()
    urlSession = nil
    channelsByStream.removeAll()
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
    channel.requestId = "ios_sub_\(nextRequestId)"
    nextRequestId += 1
    channelsByRequest[channel.requestId] = channel
    sendSubscribeLocked(channel)
  }

  private func sendSubscribeLocked(_ channel: SharedChannel) {
    let body = MediaSubscribeBody(
      requestId: channel.requestId,
      sessionId: channel.sessionId,
      surfaceId: channel.surfaceId,
      mode: channel.mode,
      maxLongSide: maxDecodableLongSide,
      viewLongSide: channel.viewLongSide
    )
    if let data = try? MediaWire.encodeControl(type: .subscribe, stream: 0, body: body) {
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

  /// The channel's Host subscription ended: it subscribes again before it shows anything new.
  private func endHostSubscriptionLocked(_ channel: SharedChannel) {
    if let stream = channel.stream, channelsByStream[stream] === channel {
      channelsByStream.removeValue(forKey: stream)
    }
    channel.stream = nil
    markStaleLocked(channel)
  }

  /// A Host subscription began or ended: every view is stale until it decodes one of its frames.
  private func markStaleLocked(_ channel: SharedChannel) {
    for listener in channel.listeners where !listener.closed {
      listener.firstFrame = nil
      listener.lastAck = nil
      if !listener.stale {
        listener.stale = true
        syncWatchdogLocked(listener)
        publishLocked(listener)
      }
    }
  }

  private func setPhaseLocked(_ channel: SharedChannel, _ phase: MediaViewPhase, reason: String? = nil) {
    let recovered = channel.phase == .failed && phase != .failed
    channel.phase = phase
    channel.reason = phase == .failed ? reason : nil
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
    if channel.phase == .failed {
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
      !handle.closed && handle.stale && !handle.noPicture && handle.channel?.phase != .failed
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
      guard let channel = channelsByStream[header.stream], !channel.closed else { return }
      for listener in channel.listeners where !listener.closed {
        if listener.firstFrame == nil {
          listener.firstFrame = FramePosition(
            stream: header.stream,
            epoch: header.epoch,
            sequence: header.sequence
          )
        }
        listener.callbacks.onFrame(header, payload)
      }

    case .poster(let header, let payload):
      guard let channel = channelsByStream[header.stream], !channel.closed else { return }
      channel.lastPoster = (header, payload)
      for listener in channel.listeners where !listener.closed {
        listener.callbacks.onPoster(header, payload)
      }

    case .open(let stream, let body):
      let channel = body.requestId.flatMap { channelsByRequest[$0] } ?? channelsByStream[stream]
      guard let channel, !channel.closed else { return }
      if let prev = channel.stream, prev != stream, channelsByStream[prev] === channel {
        channelsByStream.removeValue(forKey: prev)
      }
      // Everything after OPEN belongs to this Host subscription; nothing before it counts.
      markStaleLocked(channel)
      channel.stream = stream
      channel.resubscribeAttempts = 0
      channelsByStream[stream] = channel

    case .config(let stream, let body):
      guard let channel = channelsByStream[stream], !channel.closed else { return }
      channel.lastConfig = body
      for listener in channel.listeners where !listener.closed {
        listener.callbacks.onConfig(body)
      }

    case .state(let stream, let body):
      guard let channel = channelsByStream[stream], !channel.closed else { return }
      switch body.state {
      case "starting": setPhaseLocked(channel, .connecting)
      case "live": setPhaseLocked(channel, .live)
      default: setPhaseLocked(channel, .failed, reason: body.reason ?? body.state)
      }

    case .close(let stream, let body):
      let channel: SharedChannel?
      if stream > 0 {
        channel = channelsByStream[stream]
      } else if let reqId = body.requestId {
        channel = channelsByRequest[reqId]
      } else {
        channel = nil
      }
      guard let channel, !channel.closed else { return }
      endHostSubscriptionLocked(channel)
      channel.lastConfig = nil
      if body.tryAgain == true && !updateRequired {
        setPhaseLocked(channel, .connecting)
        scheduleResubscribeLocked(channel)
      } else {
        setPhaseLocked(channel, .failed, reason: body.reason ?? "closed")
      }

    case .ack, .keyReq, .rate, .subscribe, .unsubscribe:
      break
    }
  }
}
