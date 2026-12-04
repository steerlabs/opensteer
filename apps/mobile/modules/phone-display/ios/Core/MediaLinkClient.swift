import Foundation

public struct MediaSubscriptionCallbacks {
  public let onAttached: ((MediaSubscriptionToken) -> Void)?
  public let onStatus: (String, String?) -> Void
  public let onCaughtUp: ((UInt32) -> Void)?
  public let onConfig: (MediaConfigBody) -> Void
  public let onReplayThrough: (MediaReplayThroughBody) -> Void
  public let onFrame: (MediaFrameHeader, Data) -> Void
  public let onPoster: (MediaPosterHeader, Data) -> Void
  public let onStreamReset: (() -> Void)?

  public init(
    onAttached: ((MediaSubscriptionToken) -> Void)? = nil,
    onStatus: @escaping (String, String?) -> Void,
    onCaughtUp: ((UInt32) -> Void)? = nil,
    onConfig: @escaping (MediaConfigBody) -> Void,
    onReplayThrough: @escaping (MediaReplayThroughBody) -> Void,
    onFrame: @escaping (MediaFrameHeader, Data) -> Void,
    onPoster: @escaping (MediaPosterHeader, Data) -> Void,
    onStreamReset: (() -> Void)? = nil
  ) {
    self.onAttached = onAttached
    self.onStatus = onStatus
    self.onCaughtUp = onCaughtUp
    self.onConfig = onConfig
    self.onReplayThrough = onReplayThrough
    self.onFrame = onFrame
    self.onPoster = onPoster
    self.onStreamReset = onStreamReset
  }
}

public protocol MediaSubscriptionToken: AnyObject {
  func sendAck(epoch: UInt32, sequence: UInt32)
  func requestKeyframe(epoch: UInt32)
  func setMaxLongSide(_ maxLongSide: Int)
  func clearHave()
  func unsubscribe()
}

/// Shared multiplexed `/v1/media` WebSocket connection pool on iOS.
/// Runs 100% natively via `URLSessionWebSocketTask`: zero video or JPEG bytes
/// ever cross the React Native JS bridge.
///
/// Keyed by `(endpointUrl, apiVersion)` (NOT `authHeader`) so rotating a
/// short-lived Bearer access token updates the pooled link in place without
/// tearing down live subscriptions or dropping resume cursors.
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
    maxLongSide: Int,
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
        maxLongSide: maxLongSide,
        callbacks: callbacks
      )
    }
    return token
  }
}

final class NativeMediaLinkClient: NSObject, URLSessionWebSocketDelegate {
  private static let retryableCloseReasons: Set<String> = [
    "slow-viewer",
    "producer-lost",
    "uplink-closed",
    "first-frame-timeout",
    "producer-start-failed",
    "invalid-media-record",
    "epoch-exhausted",
  ]

  private struct TargetKey: Hashable {
    let sessionId: String
    let surfaceId: String
  }

  private final class ListenerHandle: MediaSubscriptionToken {
    weak var owner: NativeMediaLinkClient?
    weak var channel: SharedChannel?
    let mode: String
    var targetLongSide: Int
    let callbacks: MediaSubscriptionCallbacks
    var closed = false

    init(
      owner: NativeMediaLinkClient,
      channel: SharedChannel,
      mode: String,
      targetLongSide: Int,
      callbacks: MediaSubscriptionCallbacks
    ) {
      self.owner = owner
      self.channel = channel
      self.mode = mode
      self.targetLongSide = targetLongSide
      self.callbacks = callbacks
    }

    func sendAck(epoch: UInt32, sequence: UInt32) {
      owner?.sendAck(for: self, epoch: epoch, sequence: sequence)
    }

    func requestKeyframe(epoch: UInt32) {
      owner?.requestKeyframe(for: self, epoch: epoch)
    }

    func setMaxLongSide(_ maxLongSide: Int) {
      owner?.setMaxLongSide(for: self, maxLongSide: maxLongSide)
    }

    func clearHave() {
      owner?.clearHave(for: self)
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
    var maxLongSide: Int
    var stream: UInt32?
    var instanceId: String?
    var have: MediaHaveCursor?
    var status: String = "connecting"
    var statusReason: String?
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
      maxLongSide: Int
    ) {
      self.targetKey = targetKey
      self.requestId = requestId
      self.sessionId = sessionId
      self.surfaceId = surfaceId
      self.mode = mode
      self.maxLongSide = maxLongSide
    }

    func recomputeDemand() -> (modeChanged: Bool, longSideChanged: Bool) {
      var hasControl = false
      var maxControlSide = 0
      var maxAnySide = 0
      for listener in listeners where !listener.closed {
        if listener.mode == "control" {
          hasControl = true
          if listener.targetLongSide > maxControlSide { maxControlSide = listener.targetLongSide }
        }
        if listener.targetLongSide > maxAnySide { maxAnySide = listener.targetLongSide }
      }
      let nextMode = hasControl ? "control" : "watch"
      let nextLongSide = max(256, hasControl ? maxControlSide : maxAnySide)
      let modeChanged = nextMode != mode
      mode = nextMode
      let longSideChanged = nextLongSide != maxLongSide
      maxLongSide = nextLongSide
      return (modeChanged, longSideChanged)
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
      // Proactively rotate onto the refreshed bearer token before the old socket hits
      // the Host's 10-minute expiry close, preserving `have` cursors for instant delta resume.
      closeSocketLocked(code: .normalClosure, reason: "Auth rotated")
      for channel in channelsByTarget.values where !channel.closed {
        channel.stream = nil
      }
      reconnectAttempts = 0
      ensureConnectedLocked()
    }
  }

  func subscribeLocked(
    sessionId: String,
    surfaceId: String,
    mode: String,
    maxLongSide: Int,
    callbacks: MediaSubscriptionCallbacks
  ) -> MediaSubscriptionToken {
    let clamped = max(128, min(4096, maxLongSide))
    let targetKey = TargetKey(sessionId: sessionId, surfaceId: surfaceId)

    if let existing = channelsByTarget[targetKey], !existing.closed {
      let handle = ListenerHandle(
        owner: self,
        channel: existing,
        mode: mode,
        targetLongSide: clamped,
        callbacks: callbacks
      )
      callbacks.onAttached?(handle)
      existing.listeners.append(handle)
      let demand = existing.recomputeDemand()

      // Seed the joining view with current channel state/config/poster immediately.
      callbacks.onStatus(existing.status, existing.statusReason)
      if let cfg = existing.lastConfig {
        callbacks.onConfig(cfg)
      }
      if let poster = existing.lastPoster {
        callbacks.onPoster(poster.0, poster.1)
      }

      if !updateRequired && socketOpen {
        if demand.modeChanged || (existing.stream == nil && existing.have != nil) {
          // A newly joining listener has a fresh decoder with no history: omit `have`
          // so the Host replays CONFIG + latest keyframe/GOP even on a static page.
          resubscribeInPlaceLocked(existing, includeHave: false)
        } else if let stream = existing.stream {
          if demand.longSideChanged {
            sendBinaryLocked(
              MediaWire.encodeRate(
                stream: stream,
                maxBitrateBps: 0,
                maxFps: 0,
                maxLongSide: UInt16(existing.maxLongSide)
              )
            )
          }
          // Ask the Host ring/producer for an IDR so the joining view paints immediately.
          sendBinaryLocked(
            MediaWire.encodeKeyReq(stream: stream, epoch: existing.lastConfig?.epoch ?? 0)
          )
        }
      } else if !updateRequired {
        // Joining while disconnected/reconnecting: clear `have` so onOpen replays CONFIG + GOP.
        existing.have = nil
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
      maxLongSide: clamped
    )
    channel.status = updateRequired ? "update-required" : "connecting"
    let handle = ListenerHandle(
      owner: self,
      channel: channel,
      mode: mode,
      targetLongSide: clamped,
      callbacks: callbacks
    )
    callbacks.onAttached?(handle)
    channel.listeners.append(handle)
    channelsByTarget[targetKey] = channel
    channelsByRequest[requestId] = channel
    callbacks.onStatus(channel.status, nil)

    if !updateRequired {
      ensureConnectedLocked()
      if socketOpen {
        sendSubscribeLocked(channel)
      }
    }
    return handle
  }

  private func sendAck(for handle: ListenerHandle, epoch: UInt32, sequence: UInt32) {
    queue.async { [weak self] in
      guard let self, !handle.closed, let channel = handle.channel, !channel.closed,
        self.socketOpen, let stream = channel.stream
      else { return }
      self.sendBinaryLocked(MediaWire.encodeAck(stream: stream, epoch: epoch, sequence: sequence))
    }
  }

  private func requestKeyframe(for handle: ListenerHandle, epoch: UInt32) {
    queue.async { [weak self] in
      guard let self, !handle.closed, let channel = handle.channel, !channel.closed,
        self.socketOpen, let stream = channel.stream
      else { return }
      self.sendBinaryLocked(MediaWire.encodeKeyReq(stream: stream, epoch: epoch))
    }
  }

  private func setMaxLongSide(for handle: ListenerHandle, maxLongSide: Int) {
    let clamped = max(128, min(4096, maxLongSide))
    queue.async { [weak self] in
      guard let self, !handle.closed, let channel = handle.channel, !channel.closed else { return }
      if handle.targetLongSide == clamped { return }
      handle.targetLongSide = clamped
      let demand = channel.recomputeDemand()
      if demand.longSideChanged, self.socketOpen, let stream = channel.stream {
        self.sendBinaryLocked(
          MediaWire.encodeRate(
            stream: stream,
            maxBitrateBps: 0,
            maxFps: 0,
            maxLongSide: UInt16(channel.maxLongSide)
          )
        )
      }
    }
  }

  private func clearHave(for handle: ListenerHandle) {
    queue.async { [weak self] in
      guard self != nil, !handle.closed, let channel = handle.channel, !channel.closed else { return }
      channel.have = nil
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
    guard let channel = handle.channel, !channel.closed else { return }
    channel.listeners.removeAll { $0 === handle || $0.closed }

    if !channel.listeners.isEmpty {
      let demand = channel.recomputeDemand()
      if demand.modeChanged && !updateRequired && socketOpen {
        // Last control viewer left while watch listeners remain: re-send SUBSCRIBE with
        // mode="watch" (preserving `have`) so the Host downgrades cleanly without blanking.
        resubscribeInPlaceLocked(channel, includeHave: true)
      } else if demand.longSideChanged, socketOpen, let stream = channel.stream {
        sendBinaryLocked(
          MediaWire.encodeRate(
            stream: stream,
            maxBitrateBps: 0,
            maxFps: 0,
            maxLongSide: UInt16(channel.maxLongSide)
          )
        )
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

  private func broadcastStatusLocked(_ channel: SharedChannel, status: String, reason: String?) {
    channel.status = status
    channel.statusReason = reason
    for listener in channel.listeners where !listener.closed {
      listener.callbacks.onStatus(status, reason)
    }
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
      updateRequired = true
      for channel in channelsByTarget.values where !channel.closed {
        channel.stream = nil
        broadcastStatusLocked(
          channel,
          status: "update-required",
          reason: "Update Opensteer to view this browser tab."
        )
      }
      return
    }

    let isAuthExpired = authRejected || code == 1008
    let hasFreshToken = isAuthExpired && !authHeader.isEmpty && authHeader != openedAuthHeader
    for channel in channelsByTarget.values where !channel.closed {
      channel.stream = nil
      if isAuthExpired && !hasFreshToken {
        broadcastStatusLocked(channel, status: "auth-expired", reason: "Media authorization expired")
      } else if channel.status != "asleep" {
        broadcastStatusLocked(channel, status: "connecting", reason: nil)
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
    queue.asyncAfter(deadline: .now() + .milliseconds(delayMs), execute: item)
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
      if self.channelsByRequest[channel.requestId] === channel {
        self.channelsByRequest.removeValue(forKey: channel.requestId)
      }
      channel.requestId = "ios_sub_\(self.nextRequestId)"
      self.nextRequestId += 1
      self.channelsByRequest[channel.requestId] = channel
      if self.socketOpen {
        self.sendSubscribeLocked(channel)
      } else {
        self.ensureConnectedLocked()
      }
    }
    channel.resubscribeWork = item
    queue.asyncAfter(deadline: .now() + .milliseconds(delayMs), execute: item)
  }

  private func resubscribeInPlaceLocked(_ channel: SharedChannel, includeHave: Bool) {
    channel.resubscribeWork?.cancel()
    channel.resubscribeWork = nil
    if channelsByRequest[channel.requestId] === channel {
      channelsByRequest.removeValue(forKey: channel.requestId)
    }
    channel.requestId = "ios_sub_\(nextRequestId)"
    nextRequestId += 1
    channelsByRequest[channel.requestId] = channel
    sendSubscribeLocked(channel, includeHave: includeHave)
  }

  private func sendSubscribeLocked(_ channel: SharedChannel, includeHave: Bool = true) {
    let body = MediaSubscribeBody(
      requestId: channel.requestId,
      sessionId: channel.sessionId,
      surfaceId: channel.surfaceId,
      mode: channel.mode,
      have: includeHave ? channel.have : nil,
      maxLongSide: channel.maxLongSide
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

  func handleRecordLocked(_ data: Data) {
    let record: MediaWireRecord
    do {
      record = try MediaWire.decode(data)
    } catch MediaWireError.unsupportedVersion {
      updateRequired = true
      closeSocketLocked(code: .policyViolation, reason: "Unsupported media wire version")
      for channel in channelsByTarget.values where !channel.closed {
        channel.stream = nil
        broadcastStatusLocked(
          channel,
          status: "update-required",
          reason: "Update Opensteer to view this browser tab."
        )
      }
      return
    } catch {
      return
    }

    switch record {
    case .frame(let header, let payload):
      guard let channel = channelsByStream[header.stream], !channel.closed else { return }
      channel.have = MediaHaveCursor(
        epoch: header.epoch,
        sequence: header.sequence,
        instanceId: channel.instanceId
      )
      for listener in channel.listeners where !listener.closed {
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
      let instanceChanged =
        body.instanceId != nil
        && channel.instanceId != nil
        && body.instanceId != channel.instanceId
      if instanceChanged {
        channel.have = nil
        channel.lastConfig = nil
      }
      channel.instanceId = body.instanceId
      channel.stream = stream
      channel.resubscribeAttempts = 0
      channelsByStream[stream] = channel
      if instanceChanged {
        for listener in channel.listeners where !listener.closed {
          listener.callbacks.onStreamReset?()
        }
      }

    case .config(let stream, let body):
      guard let channel = channelsByStream[stream], !channel.closed else { return }
      channel.lastConfig = body
      for listener in channel.listeners where !listener.closed {
        listener.callbacks.onConfig(body)
      }

    case .state(let stream, let body):
      guard let channel = channelsByStream[stream], !channel.closed else { return }
      let mapped = body.state == "stopped" || body.state == "failed" ? "unavailable" : body.state
      broadcastStatusLocked(channel, status: mapped, reason: body.reason)
      if mapped == "live" && body.caughtUp == true {
        for listener in channel.listeners where !listener.closed {
          listener.callbacks.onCaughtUp?(body.epoch)
        }
      }

    case .replayThrough(let stream, let body):
      guard let channel = channelsByStream[stream], !channel.closed else { return }
      for listener in channel.listeners where !listener.closed {
        listener.callbacks.onReplayThrough(body)
      }

    case .close(let stream, let body):
      let channel: SharedChannel?
      if stream > 0 {
        channel = channelsByStream.removeValue(forKey: stream)
      } else if let reqId = body.requestId {
        channel = channelsByRequest[reqId]
      } else {
        channel = nil
      }
      guard let channel, !channel.closed else { return }
      channel.stream = nil
      channel.have = nil
      channel.instanceId = nil
      channel.lastConfig = nil
      for listener in channel.listeners where !listener.closed {
        listener.callbacks.onStreamReset?()
      }
      let retryable =
        body.tryAgain == true
        || body.code == 1013
        || (body.reason.map { Self.retryableCloseReasons.contains($0) } ?? false)
      if retryable && !updateRequired {
        broadcastStatusLocked(channel, status: "connecting", reason: body.reason)
        scheduleResubscribeLocked(channel)
      } else {
        broadcastStatusLocked(channel, status: "unavailable", reason: body.reason)
      }

    case .ack, .keyReq, .rate, .subscribe, .unsubscribe:
      break
    }
  }
}
