import CoreMedia
import Foundation

/// Bounded readiness-driven FIFO for prepared H.264 samples on `videoQueue`.
/// Absorbs transient `AVSampleBufferDisplayLayer.isReadyForMoreMediaData == false`
/// backpressure without breaking the P-frame reference chain or triggering IDR storms.
final class VideoReadinessQueue<Sample> {
  struct Entry {
    let gen: UInt64
    let fence: UInt64
    let header: MediaFrameHeader
    let config: MediaConfigBody?
    let sample: Sample
    let token: MediaSubscriptionToken?

    init(
      gen: UInt64,
      fence: UInt64,
      header: MediaFrameHeader,
      config: MediaConfigBody?,
      sample: Sample,
      token: MediaSubscriptionToken? = nil
    ) {
      self.gen = gen
      self.fence = fence
      self.header = header
      self.config = config
      self.sample = sample
      self.token = token
    }
  }

  enum EnqueueResult {
    /// Sample accepted; caller should release wire credit for any superseded entries.
    case queued(released: [Entry])
    /// Bounded queue overflowed on a delta frame; caller should release all returned
    /// entries, set `waitingForKey = true`, and request a keyframe.
    case overflow(released: [Entry])
  }

  enum DrainResult {
    case drained(admitted: [Entry], hasPending: Bool)
    case failed(failed: Entry, remaining: [Entry])
  }

  let maxPending: Int
  private var entries: [Entry] = []

  init(maxPending: Int = 8) {
    self.maxPending = max(1, maxPending)
  }

  var count: Int { entries.count }
  var isEmpty: Bool { entries.isEmpty }

  func enqueue(_ entry: Entry) -> EnqueueResult {
    if entry.header.isKey {
      // A newer IDR starts a fresh reference chain: supersede any older queued samples.
      let dropped = entries
      entries.removeAll(keepingCapacity: true)
      entries.append(entry)
      return .queued(released: dropped)
    }
    if entries.count >= maxPending {
      var dropped = entries
      entries.removeAll(keepingCapacity: true)
      dropped.append(entry)
      return .overflow(released: dropped)
    }
    entries.append(entry)
    return .queued(released: [])
  }

  func drain(
    whileReady isReady: () -> Bool,
    admit: (Entry) -> Bool
  ) -> DrainResult {
    var admitted: [Entry] = []
    while !entries.isEmpty && isReady() {
      let entry = entries.removeFirst()
      if admit(entry) {
        admitted.append(entry)
      } else {
        let remaining = entries
        entries.removeAll(keepingCapacity: true)
        return .failed(failed: entry, remaining: remaining)
      }
    }
    return .drained(admitted: admitted, hasPending: !entries.isEmpty)
  }

  func clear() -> [Entry] {
    let dropped = entries
    entries.removeAll(keepingCapacity: true)
    return dropped
  }
}

/// Rate-limits KEYREQ emissions to `minIntervalSeconds` while guaranteeing a trailing
/// retry whenever a request is throttled instead of dropping it forever.
struct KeyframeRequestThrottle {
  enum Action: Equatable {
    case sendNow
    case scheduleTrailing(afterSeconds: Double)
    case alreadyScheduled
  }

  let minIntervalSeconds: Double
  private(set) var lastSentAt: Double?
  private(set) var trailingScheduled = false

  init(minIntervalSeconds: Double = 1.0) {
    self.minIntervalSeconds = minIntervalSeconds
  }

  mutating func request(now: Double) -> Action {
    if let last = lastSentAt, now - last < minIntervalSeconds {
      if trailingScheduled {
        return .alreadyScheduled
      }
      trailingScheduled = true
      return .scheduleTrailing(afterSeconds: max(0, minIntervalSeconds - (now - last)))
    }
    lastSentAt = now
    trailingScheduled = false
    return .sendNow
  }

  mutating func fireTrailing(now: Double, stillWaiting: Bool) -> Bool {
    guard trailingScheduled else { return false }
    trailingScheduled = false
    guard stillWaiting else { return false }
    lastSentAt = now
    return true
  }

  /// Records an out-of-band immediate KEYREQ (e.g. decoder recovery) so subsequent
  /// requests respect the throttle window.
  mutating func recordSent(now: Double) {
    lastSentAt = now
    trailingScheduled = false
  }

  /// Keyframe admitted: cancel any pending trailing retry without erasing the rate-limit clock.
  mutating func markSatisfied() {
    trailingScheduled = false
  }

  /// New subscription generation: start with a clean throttle state.
  mutating func resetForNewGeneration() {
    lastSentAt = nil
    trailingScheduled = false
  }
}

/// Bounds off-thread JPEG frame and poster decodes to at most one active decode
/// and one newest pending entry per surface, retiring superseded entries while
/// discarding late posters once live video is active.
final class LatestPictureDecodeGate<Job> {
  enum SubmitResult {
    case startNow
    case queued(superseded: Job?)
    case dropped
  }

  private var active = false
  private var pending: Job?
  private var pendingIsPoster = false

  var hasActive: Bool { active }
  var hasPending: Bool { pending != nil }

  func submit(_ job: Job, isPoster: Bool, hasLiveVideo: Bool) -> SubmitResult {
    if isPoster && hasLiveVideo {
      return .dropped
    }
    if !active {
      active = true
      return .startNow
    }
    // Never let a lower-priority poster evict a pending live JPEG frame.
    if isPoster && pending != nil && !pendingIsPoster {
      return .dropped
    }
    let superseded = pending
    pending = job
    pendingIsPoster = isPoster
    return .queued(superseded: superseded)
  }

  func finishActive() -> Job? {
    if let next = pending {
      pending = nil
      pendingIsPoster = false
      return next
    }
    active = false
    return nil
  }

  func dropPending(postersOnly: Bool = false) -> Job? {
    if postersOnly && !pendingIsPoster {
      return nil
    }
    let dropped = pending
    pending = nil
    pendingIsPoster = false
    return dropped
  }
}

/// Media-data surface contract for `AVSampleBufferDisplayLayer`. Every property and method on this
/// protocol MUST be called exclusively on `VideoDisplayWorker.videoQueue`.
protocol SampleBufferDisplayTarget: AnyObject {
  var isReadyForMoreMediaData: Bool { get }
  var isFailed: Bool { get }
  var requiresFlushToResumeDecoding: Bool { get }
  func enqueue(_ sample: CMSampleBuffer)
  func flush()
  func flushAndRemoveImage()
  func requestMediaDataWhenReady(on queue: DispatchQueue, using block: @escaping @Sendable () -> Void)
  func stopRequestingMediaData()
}

/// Non-UIView worker that owns ALL `AVSampleBufferDisplayLayer` media-data mutations
/// (`enqueue`, `flush`, `flushAndRemoveImage`, `requestMediaDataWhenReady`,
/// `stopRequestingMediaData`, `status`, `requiresFlushToResumeDecoding`) exclusively on
/// `videoQueue` with strict generation/fence ordering.
final class VideoDisplayWorker: @unchecked Sendable {
  enum FlushMode {
    case none
    case flush
    case flushAndRemoveImage
  }

  let videoQueue: DispatchQueue
  private let displayTarget: SampleBufferDisplayTarget
  private let now: () -> Double
  private let sampleBuilder: H264SampleBuilder

  // Callbacks invoked on `videoQueue`; owners must dispatch back to main before touching UIView.
  var onSamplesEnqueued: (([VideoReadinessQueue<CMSampleBuffer>.Entry]) -> Void)?
  var onJpegFrame: ((UInt64, UInt64, MediaFrameHeader, Data, MediaConfigBody?, MediaSubscriptionToken?) -> Void)?
  var onRecoveryStarted: ((UInt64) -> Void)?
  var onRecoveryClearedPicture: ((UInt64) -> Void)?

  // Owned exclusively by `videoQueue`:
  private var isShutDown = false
  private var workerGen: UInt64 = 0
  private var workerPictureFence: UInt64 = 0
  private var workerToken: MediaSubscriptionToken?
  private var workerConfig: MediaConfigBody?
  private var workerWaitingForKey = true
  private var workerCanRender = false
  private let workerReadinessQueue = VideoReadinessQueue<CMSampleBuffer>(maxPending: 8)
  private var workerRequestingMediaData = false
  private var workerKeyThrottle = KeyframeRequestThrottle(minIntervalSeconds: 1.0)
  private var workerTrailingKeyReqWork: DispatchWorkItem?

  init(
    displayTarget: SampleBufferDisplayTarget,
    videoQueue: DispatchQueue = DispatchQueue(label: "com.opensteer.media-surface.video", qos: .userInteractive),
    now: @escaping () -> Double = { ProcessInfo.processInfo.systemUptime },
    sampleBuilder: H264SampleBuilder = H264SampleBuilder()
  ) {
    self.displayTarget = displayTarget
    self.videoQueue = videoQueue
    self.now = now
    self.sampleBuilder = sampleBuilder
  }

  func setCanRender(_ canRender: Bool) {
    videoQueue.async { [self] in
      guard !self.isShutDown else { return }
      self.workerCanRender = canRender
    }
  }

  func resetForNewGeneration(gen: UInt64, canRender: Bool, flushMode: FlushMode) {
    videoQueue.async { [self] in
      guard !self.isShutDown else { return }
      self.clearQueueOnVideoQueue(releaseCredit: false)
      self.cancelTrailingKeyReqOnVideoQueue()
      self.workerGen = gen
      self.workerPictureFence = 0
      self.workerToken = nil
      self.sampleBuilder.format = nil
      self.workerConfig = nil
      self.workerWaitingForKey = true
      self.workerKeyThrottle.resetForNewGeneration()
      self.workerCanRender = canRender
      switch flushMode {
      case .none:
        break
      case .flush:
        self.displayTarget.flush()
      case .flushAndRemoveImage:
        self.displayTarget.flushAndRemoveImage()
      }
    }
  }

  func attachToken(gen: UInt64, token: MediaSubscriptionToken) {
    videoQueue.async { [self] in
      guard !self.isShutDown, self.workerGen == gen else { return }
      self.workerToken = token
    }
  }

  func applyProtectedFence(gen: UInt64, fence: UInt64) {
    videoQueue.async { [self] in
      guard !self.isShutDown, self.workerGen == gen else { return }
      self.workerPictureFence = fence
      self.clearQueueOnVideoQueue(releaseCredit: true)
      self.cancelTrailingKeyReqOnVideoQueue()
      self.sampleBuilder.format = nil
      self.workerWaitingForKey = true
      self.displayTarget.flushAndRemoveImage()
    }
  }

  func handleConfig(gen: UInt64, config: MediaConfigBody) {
    videoQueue.async { [self] in
      guard !self.isShutDown, self.workerGen == gen else { return }
      self.handleConfigOnVideoQueue(config)
    }
  }

  func handleFrame(gen: UInt64, fence: UInt64, header: MediaFrameHeader, payload: Data) {
    videoQueue.async { [self] in
      guard !self.isShutDown, self.workerGen == gen else { return }
      self.handleFrameOnVideoQueue(gen: gen, fence: fence, header: header, payload: payload)
    }
  }

  func flushForHidden() {
    videoQueue.async { [self] in
      guard !self.isShutDown else { return }
      self.clearQueueOnVideoQueue(releaseCredit: true)
      self.cancelTrailingKeyReqOnVideoQueue()
      self.workerWaitingForKey = true
      self.sampleBuilder.format = nil
      self.workerConfig = nil
      self.workerCanRender = false
      self.displayTarget.flush()
    }
  }

  func recover(gen: UInt64, onlyIfFailedOrNeedsFlush: Bool) {
    videoQueue.async { [self] in
      guard !self.isShutDown, self.workerGen == gen else { return }
      self.recoverOnVideoQueue(gen: gen, onlyIfFailedOrNeedsFlush: onlyIfFailedOrNeedsFlush)
    }
  }

  func shutdown(releaseTargetOnMain: Bool = true) {
    videoQueue.async { [self] in
      guard !self.isShutDown else { return }
      self.isShutDown = true
      self.clearQueueOnVideoQueue(releaseCredit: false)
      self.displayTarget.stopRequestingMediaData()
      self.cancelTrailingKeyReqOnVideoQueue()
      self.workerToken = nil
      self.sampleBuilder.format = nil
      self.workerConfig = nil
      self.workerCanRender = false
      self.displayTarget.flushAndRemoveImage()
      self.onSamplesEnqueued = nil
      self.onJpegFrame = nil
      self.onRecoveryStarted = nil
      self.onRecoveryClearedPicture = nil
      if releaseTargetOnMain {
        let target = self.displayTarget
        DispatchQueue.main.async {
          _ = target
        }
      }
    }
  }

  private func handleConfigOnVideoQueue(_ cfg: MediaConfigBody) {
    let prev = workerConfig
    workerConfig = cfg
    let changed =
      prev == nil
      || prev?.epoch != cfg.epoch
      || prev?.codec != cfg.codec
      || prev?.captureWidth != cfg.captureWidth
      || prev?.captureHeight != cfg.captureHeight
    if sampleBuilder.format == nil || changed {
      workerWaitingForKey = true
    }
  }

  private func clearQueueOnVideoQueue(releaseCredit: Bool) {
    stopRequestingMediaDataOnVideoQueue()
    let dropped = workerReadinessQueue.clear()
    if releaseCredit {
      for entry in dropped {
        (entry.token ?? workerToken)?.released(entry.header)
      }
    }
  }

  private func startRequestingMediaDataOnVideoQueue() {
    guard !workerRequestingMediaData else { return }
    workerRequestingMediaData = true
    displayTarget.requestMediaDataWhenReady(on: videoQueue) { [weak self] in
      guard let self, !self.isShutDown else { return }
      self.drainReadinessQueueOnVideoQueue(gen: self.workerGen)
    }
  }

  private func stopRequestingMediaDataOnVideoQueue() {
    guard workerRequestingMediaData else { return }
    workerRequestingMediaData = false
    displayTarget.stopRequestingMediaData()
  }

  private func cancelTrailingKeyReqOnVideoQueue() {
    workerTrailingKeyReqWork?.cancel()
    workerTrailingKeyReqWork = nil
  }

  private func requestKeyframeOnVideoQueue(gen: UInt64) {
    guard !isShutDown, workerGen == gen, workerCanRender else { return }
    switch workerKeyThrottle.request(now: now()) {
    case .sendNow:
      cancelTrailingKeyReqOnVideoQueue()
      workerToken?.requestKeyframe()
    case .scheduleTrailing(let afterSeconds):
      cancelTrailingKeyReqOnVideoQueue()
      let item = DispatchWorkItem { [weak self] in
        guard let self, !self.isShutDown, self.workerGen == gen else { return }
        self.workerTrailingKeyReqWork = nil
        if self.workerKeyThrottle.fireTrailing(
          now: self.now(),
          stillWaiting: self.workerWaitingForKey && self.workerCanRender
        ) {
          self.workerToken?.requestKeyframe()
        }
      }
      workerTrailingKeyReqWork = item
      let delayMs = max(1, Int(ceil(afterSeconds * 1_000)))
      videoQueue.asyncAfter(deadline: .now() + .milliseconds(delayMs), execute: item)
    case .alreadyScheduled:
      break
    }
  }

  private func handleFrameOnVideoQueue(gen: UInt64, fence: UInt64, header: MediaFrameHeader, payload: Data) {
    guard !isShutDown, workerGen == gen else { return }
    guard fence == workerPictureFence else {
      workerToken?.released(header)
      return
    }
    let frameConfig = workerConfig.flatMap { $0.epoch == header.epoch ? $0 : nil }
    if header.codec == .jpeg {
      onJpegFrame?(gen, fence, header, payload, frameConfig, workerToken)
      return
    }

    guard workerCanRender else {
      workerWaitingForKey = true
      workerToken?.released(header)
      return
    }

    if workerWaitingForKey && !header.isKey {
      workerToken?.released(header)
      requestKeyframeOnVideoQueue(gen: gen)
      return
    }

    let sample = payload.withUnsafeBytes {
      sampleBuilder.build($0, key: header.isKey, pts: Int64(header.ptsMicros))
    }
    guard let sample else {
      workerToken?.released(header)
      onRecoveryStarted?(gen)
      clearQueueOnVideoQueue(releaseCredit: true)
      workerWaitingForKey = true
      sampleBuilder.format = nil
      displayTarget.flush()
      requestKeyframeOnVideoQueue(gen: gen)
      return
    }

    workerWaitingForKey = false
    cancelTrailingKeyReqOnVideoQueue()
    workerKeyThrottle.markSatisfied()

    let entry = VideoReadinessQueue<CMSampleBuffer>.Entry(
      gen: gen,
      fence: fence,
      header: header,
      config: frameConfig,
      sample: sample,
      token: workerToken
    )
    switch workerReadinessQueue.enqueue(entry) {
    case .queued(let superseded):
      for dropped in superseded {
        (dropped.token ?? workerToken)?.released(dropped.header)
      }
      drainReadinessQueueOnVideoQueue(gen: gen)
    case .overflow(let dropped):
      stopRequestingMediaDataOnVideoQueue()
      for item in dropped {
        (item.token ?? workerToken)?.released(item.header)
      }
      workerWaitingForKey = true
      sampleBuilder.format = nil
      requestKeyframeOnVideoQueue(gen: gen)
    }
  }

  private func drainReadinessQueueOnVideoQueue(gen: UInt64) {
    guard !isShutDown, workerGen == gen, workerCanRender else {
      stopRequestingMediaDataOnVideoQueue()
      return
    }
    if displayTarget.isFailed || displayTarget.requiresFlushToResumeDecoding {
      recoverOnVideoQueue(gen: gen, onlyIfFailedOrNeedsFlush: false)
      return
    }

    var enqueued: [VideoReadinessQueue<CMSampleBuffer>.Entry] = []
    let result = workerReadinessQueue.drain(
      whileReady: { [displayTarget] in displayTarget.isReadyForMoreMediaData },
      admit: { [self] entry in
        if entry.gen != self.workerGen || entry.fence != self.workerPictureFence {
          (entry.token ?? self.workerToken)?.released(entry.header)
          return true
        }
        if self.displayTarget.isFailed || self.displayTarget.requiresFlushToResumeDecoding {
          return false
        }
        self.displayTarget.enqueue(entry.sample)
        if self.displayTarget.isFailed || self.displayTarget.requiresFlushToResumeDecoding {
          return false
        }
        enqueued.append(entry)
        return true
      }
    )

    switch result {
    case .drained(_, let hasPending):
      if hasPending {
        startRequestingMediaDataOnVideoQueue()
      } else {
        stopRequestingMediaDataOnVideoQueue()
      }
      if !enqueued.isEmpty {
        onSamplesEnqueued?(enqueued)
      }
    case .failed(let failedEntry, let remaining):
      stopRequestingMediaDataOnVideoQueue()
      for entry in enqueued {
        (entry.token ?? workerToken)?.released(entry.header)
      }
      (failedEntry.token ?? workerToken)?.released(failedEntry.header)
      for entry in remaining {
        (entry.token ?? workerToken)?.released(entry.header)
      }
      recoverOnVideoQueue(gen: gen, onlyIfFailedOrNeedsFlush: false)
    }
  }

  private func recoverOnVideoQueue(gen: UInt64, onlyIfFailedOrNeedsFlush: Bool) {
    guard !isShutDown, workerGen == gen, workerCanRender else { return }
    if onlyIfFailedOrNeedsFlush
      && !displayTarget.isFailed
      && !displayTarget.requiresFlushToResumeDecoding
    {
      return
    }
    onRecoveryStarted?(gen)
    clearQueueOnVideoQueue(releaseCredit: true)
    workerWaitingForKey = true
    sampleBuilder.format = nil
    displayTarget.flush()
    if displayTarget.isFailed {
      displayTarget.flushAndRemoveImage()
      onRecoveryClearedPicture?(gen)
    }
    requestKeyframeOnVideoQueue(gen: gen)
  }
}

/// Thread-safe fast-path gate allowing steady-state H.264 frames (whose subscription generation,
/// picture fence, and config match the already-visible live video layer) to acknowledge directly
/// on `videoQueue` without bouncing through the main thread. A monotonic `rev` fenced across
/// `invalidate()` prevents delayed main-thread completions from re-arming the gate after any
/// decoder flush, readiness loss, protected transition, or still presentation.
public final class SteadyVideoGate: @unchecked Sendable {
  private let lock = NSLock()
  private var rev: UInt64 = 0
  private var active: (gen: UInt64, fence: UInt64, config: MediaConfigBody?)?

  public init() {}

  public func currentRev() -> UInt64 {
    lock.lock()
    defer { lock.unlock() }
    return rev
  }

  @discardableResult
  public func markLive(
    gen: UInt64,
    fence: UInt64,
    config: MediaConfigBody?,
    expectedRev: UInt64? = nil
  ) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    if let expectedRev, rev != expectedRev {
      return false
    }
    active = (gen, fence, config)
    return true
  }

  public func invalidate() {
    lock.lock()
    active = nil
    rev &+= 1
    lock.unlock()
  }

  public func matches(gen: UInt64, fence: UInt64, config: MediaConfigBody?) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard let active else { return false }
    return active.gen == gen && active.fence == fence && active.config == config
  }
}
