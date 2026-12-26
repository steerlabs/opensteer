import AppKit
import CoreMedia
import CoreVideo
import Foundation
@preconcurrency import ScreenCaptureKit
import VideoToolbox

// Opt-in VM evidence. No timers, authority changes or capture configuration changes.
enum MacVideoDiagnostic {
  static let path = ProcessInfo.processInfo.environment["OPENSTEER_VIDEO_DIAGNOSTICS"]
    ?? UserDefaults.standard.string(forKey: "OpensteerVideoDiagnosticsPath")
  static let sink: Locked<FileHandle?> = Locked({
    guard let path else { return nil }
    FileManager.default.createFile(atPath: path, contents: nil)
    return FileHandle(forWritingAtPath: path)
  }())
  static func write(_ row: [String: Any]) {
    sink.withLock { handle in
      guard let handle, let data = try? JSONSerialization.data(withJSONObject: row) else { return }
      try? handle.write(contentsOf: data + Data([10]))
    }
  }
  static func members(_ entries: [AppWindows.Entry]) -> [[String: Any]] {
    entries.map { ["id": $0.window.windowID, "frame": NSStringFromRect($0.window.frame),
      "layer": $0.layer, "visible": $0.onScreen, "alpha": $0.alpha] }
  }
}

struct MacVideoSource: Codable, Sendable, Equatable {
  let kind: String
  let sessionId: String?
  let appKey: String?
  let viewId: String?
  let generation: Int?

  var key: String {
    kind == "task-session"
      ? "task:\(sessionId ?? ""):\(appKey ?? "")"
      : "owner:\(viewId ?? ""):\(generation ?? 0)"
  }
}

struct MacVideoTarget: Codable, Sendable {
  let kind: String
  let bindingId: String
  var editingVersion: Int? = nil
}

struct MacVideoState: Encodable, Sendable {
  let streamId: String
  let state: String
  let reason: String?
  let generation: Int
  let width: Int
  let height: Int
}

struct MacVideoPosterHeader: Encodable {
  let streamId: String
  let generation: Int
  let poster = "jpeg"
  let width: Int
  let height: Int
}

func macVideoRecord(header: some Encodable, payload: Data) -> Data? {
  guard let json = try? JSONEncoder().encode(header), json.count <= 16 * 1024,
    4 + json.count + payload.count <= Frame.maxBytes
  else { return nil }
  var size = UInt32(json.count).bigEndian
  var record = Data(capacity: 4 + json.count + payload.count)
  withUnsafeBytes(of: &size) { record.append(contentsOf: $0) }
  record.append(json)
  record.append(payload)
  return record
}

struct MacVideoLifecycleDiagnostic: Encodable, Sendable {
  let streamId: String
  let event: String
  let generation: Int
  var operation: String? = nil
  var domain: String? = nil
  var code: Int? = nil
  var helperCode: String? = nil
  var inFlight: Int? = nil
  var outstanding: Int? = nil
  var outstandingBytes: Int? = nil
  var oldestAckAgeMs: Double? = nil
  var noSubmissionMs: Double? = nil
}

/// Encoder submission and peer delivery credit for one producer.
struct MacVideoCredit {
  enum Admission: Equatable {
    case submit(key: Bool)
    case withheld(String)
  }

  static let maxInFlight = 3
  static let maxOutstandingBytes = 1_048_576
  static let maxAckAge: TimeInterval = 0.5

  private(set) var inFlight = 0
  var needsKey = true
  // Submission consumes needsKey. Only delivery restores the peer's reference chain.
  private(set) var hasKey = false
  mutating func publishedKey() { hasKey = true }
  private(set) var outstanding: [(sequence: Int, bytes: Int, sentAt: TimeInterval)] = []
  private var submittedAt: TimeInterval?

  var outstandingBytes: Int { outstanding.reduce(0) { $0 + $1.bytes } }

  /// How long a sample must still wait for its cadence slot. Half a 60 Hz
  /// capture period of slack keeps capture jitter from skipping a slot.
  func cadenceWait(now: TimeInterval, interval: TimeInterval) -> TimeInterval {
    guard let submittedAt, interval > 0 else { return 0 }
    return max(0, submittedAt + interval - min(interval / 4, 1.0 / 120) - now)
  }

  mutating func admit(now: TimeInterval, interval: TimeInterval = 0) -> Admission {
    let reason: String? =
      inFlight >= Self.maxInFlight ? "inFlight"
      : outstandingBytes >= Self.maxOutstandingBytes ? "bytes"
      : outstanding.first.map({ now - $0.sentAt >= Self.maxAckAge }) == true ? "ack-age"
      : cadenceWait(now: now, interval: interval) > 0 ? "cadence" : nil
    // A withheld sample never reaches the encoder, so the reference chain is intact.
    if let reason { return .withheld(reason) }
    inFlight += 1
    submittedAt = now
    defer { needsKey = false }
    return .submit(key: needsKey)
  }

  /// The encoder returned (or never accepted) a submitted sample.
  mutating func returned() { inFlight = max(0, inFlight - 1) }
  mutating func drained() { inFlight = 0 }

  /// Reserves peer credit before enqueueing: the media peer can acknowledge immediately.
  /// An empty lane takes any legal envelope: refusing a large key would only
  /// request another key of the same size, so a detailed window never showed.
  mutating func reserve(sequence: Int, bytes: Int, now: TimeInterval) -> Bool {
    guard outstanding.isEmpty || outstandingBytes + bytes <= Self.maxOutstandingBytes else {
      lost()
      return false
    }
    outstanding.append((sequence, bytes, now))
    return true
  }

  /// The encoder chose not to encode a submitted sample. Nothing was emitted,
  /// so the peer's references are intact; only a requested key is asked again.
  mutating func dropped(key: Bool) { if key { needsKey = true } }

  /// Encoded output that will not reach the peer breaks its reference chain.
  mutating func lost(_ sequence: Int? = nil) {
    if let sequence { outstanding.removeAll { $0.sequence == sequence } }
    hasKey = false
    needsKey = true
  }

  /// Returns when the acknowledged envelope was sent, or nil when out of order.
  mutating func acknowledge(_ sequence: Int) -> TimeInterval? {
    guard outstanding.first?.sequence == sequence else { return nil }
    return outstanding.removeFirst().sentAt
  }

  /// A new generation or closed publication starts over from a key.
  mutating func reset() {
    outstanding.removeAll()
    submittedAt = nil
    lost()
  }
}

/// A static window may never send another complete sample after admission
/// withholds its last change. Credit return retries only this newest sample.
struct MacVideoPendingSample<Sample> {
  private(set) var current: Sample?
  private var withheld = false
  private var scheduled = false

  mutating func replace(_ sample: Sample) { current = sample; withheld = false }
  mutating func hold() { withheld = current != nil }
  mutating func schedule() -> Bool {
    guard withheld, !scheduled else { return false }
    scheduled = true
    return true
  }
  mutating func take() -> Sample? {
    scheduled = false
    return withheld ? current : nil
  }
  mutating func clear() {
    withheld = false
    current = nil
    // A queued task still owns the scheduling slot. It reads current state
    // when it runs rather than retaining a retired buffer in its closure.
  }
}

final class MacVideoLease: @unchecked Sendable {
  private let expiry: Locked<TimeInterval>
  init(expiresAt: TimeInterval) { expiry = Locked(expiresAt) }
  var allowed: Bool { expiry.current > ProcessInfo.processInfo.systemUptime }
  func renew(_ next: TimeInterval) { expiry.withLock { if $0 > 0 { $0 = max($0, next) } } }
  func close() { expiry.withLock { $0 = 0 } }
}

/// One canonical window lifetime. Observation IDs are deliberately absent.
final class MacVideoBinding: @unchecked Sendable {
  let id = UUID().uuidString
  let target: CaptureTarget
  let window: OwnerViewWindow.Binding

  init(_ window: OwnerViewWindow.Binding) {
    self.window = window
    target = window.target
  }

  func matches(_ other: CaptureTarget) -> Bool {
    target.matchesWindow(other)
  }

  var unavailable: String? {
    window.unavailableReason
  }
}

/// The limit scales the full crop, while ScreenCaptureKit renders its clipped source.
struct MacVideoRaster {
  let source: CGSize
  let cropLongSide: CGFloat
  let nativeScale: CGFloat

  func dimensions(maxLongSide: Int) -> (Int, Int) {
    let scale = min(nativeScale, CGFloat(maxLongSide) / cropLongSide)
    func even(_ points: CGFloat) -> Int { max(2, Int(points * scale) / 2 * 2) }
    return (even(source.width), even(source.height))
  }
}

/// The registry owns demand and authority; capture lifetime remains replaceable.
protocol MacVideoProducing: AnyObject, Sendable {
  var id: String { get }
  var binding: MacVideoBinding { get }
  var ended: Bool { get }
  var resourcesSettled: Bool { get }
  var hasFrame: Bool { get }
  var protected: Bool { get }
  var needsResume: Bool { get }
  var canResume: Bool { get }
  var inputMap: MacOwnerInputMap? { get }
  var inputVisible: Bool { get }
  /// Counts the pictures captured. ScreenCaptureKit completes one only when the content changed.
  var pictures: UInt64 { get }
  func start(maxLongSide: Int, maxFps: Int) async
  func resume(maxLongSide: Int, maxFps: Int) async
  /// Set once before start; `setLinkCap` then follows the Host's viewer cap.
  func configureRate(maxFps: Int, mode: MacVideoRate.Mode)
  func setLinkCap(_ cap: Int?)
  func attach(_ connection: IPCConnection) throws
  func acknowledge(_ sequence: Int)
  func refresh()
  func setVisible(_ visible: Bool)
  func setDiagnosticHandler(_ handler: @escaping @Sendable (MacVideoLifecycleDiagnostic) -> Void)
  func checkLifecycle()
  func invalidateProfile()
  func resize(maxLongSide: Int)
  func suppress(reason: String)
  func fail(_ reason: String)
  func stop(reason: String, failed: Bool)
}

extension MacVideoProducing {
  func resize(maxLongSide: Int) { invalidateProfile() }
  var protected: Bool { false }
  var inputMap: MacOwnerInputMap? { nil }
  var inputVisible: Bool { false }
  var pictures: UInt64 { 0 }
  func setDiagnosticHandler(_ handler: @escaping @Sendable (MacVideoLifecycleDiagnostic) -> Void) {}
  func stop() { stop(reason: "sharing-stopped", failed: false) }
}

/// Encodes buffers on one small serial queue. Every asynchronous output carries
/// the publication generation of its input, and checks the gate again at write.
final class MacWindowVideoProducer: NSObject, MacVideoProducing, SCStreamOutput, SCStreamDelegate,
  @unchecked Sendable
{
  typealias EncoderFactory = @Sendable (
    Int, Int, MacVideoRate.Plan, MacVideoEncoder.Configuration,
    @escaping VTCompressionOutputCallback, UnsafeMutableRawPointer?
  ) -> VTCompressionSession?

  private static let generations = Locked(0)

  private static func nextGeneration() -> Int {
    generations.withLock { $0 += 1; return $0 }
  }

  typealias StreamUpdater = @Sendable (SCStreamConfiguration) async throws -> Void

  struct StreamConfigurationTemplate: Equatable, Sendable {
    let sourceRect: CGRect
    let scalesToFit: Bool
    let showsCursor: Bool
    let captureResolution: SCCaptureResolutionType
    let capturesAudio: Bool
    let queueDepth: Int
    let pixelFormat: OSType

    func makeConfiguration(width: Int, height: Int, fps: Int) -> SCStreamConfiguration {
      let config = SCStreamConfiguration()
      if !sourceRect.isEmpty { config.sourceRect = sourceRect }
      config.width = width
      config.height = height
      config.scalesToFit = scalesToFit
      config.showsCursor = showsCursor
      config.captureResolution = captureResolution
      config.capturesAudio = capturesAudio
      config.queueDepth = queueDepth
      config.pixelFormat = pixelFormat
      config.colorSpaceName = CGColorSpace.sRGB
      config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(max(1, fps)))
      if #available(macOS 15.0, *) { config.captureDynamicRange = .SDR }
      return config
    }
  }

  private struct CapturedSample {
    let buffer: CVPixelBuffer
    let pts: CMTime
    let generation: Int
    let incarnation: OwnerSampleFence.Incarnation
  }
  private struct Publication {
    var visible = true
    var bindingRevision = 0
    var open = false
    var ended = false
    var generation = nextGeneration()
    var sequence = 0
    var raster: MacVideoRaster?
    var lastSubmissionAt: TimeInterval = 0
    var lastActivityAt: TimeInterval = 0
    var lastCompleteAt: TimeInterval = 0
    var completeSince: TimeInterval = 0
    var stallReported = false
    var credit = MacVideoCredit()
    var width = 0
    var height = 0
    var samples = MacVideoPendingSample<CapturedSample>()
    var sampleSequence: UInt64 = 0
    var topology: WindowGroup?
    var recoveryPending = false
    var protection: String?
    var composition: WindowCapture.Composition?
    var refreshPending = false
    var posterDue: DispatchTime?
    var posterScheduled = false
    var posterRecord: Data?
    var refineDue: DispatchTime?
    var refineScheduled = false
    var awaitingResizeFrom: (width: Int, height: Int)?
    var awaitingResizeDeadline: TimeInterval = 0
    // Demand survives encoder construction and asynchronous stream updates.
    var desiredSize = (width: 0, height: 0)
    var rate = MacVideoRate(maxFps: MacVideoLimits.legacyMaxFps, mode: .legacy)
    /// What the encoder was last told; its cadence spaces admission.
    var plan: MacVideoRate.Plan?
    var cadenceRetry = false
    /// Strictly increasing encoder timestamps: a refresh or retry re-encodes a
    /// sample whose capture time the encoder has already seen.
    var encodePts = CMTime.invalid
  }

  let id: String
  let binding: MacVideoBinding
  private let operations: SerialTaskChain
  private let streamUpdates = SerialTaskChain()
  let queue: DispatchQueue
  private let encoderCreationQueue: DispatchQueue
  private let posterQueue: DispatchQueue
  private let publication = Locked(Publication())
  private let onState: @Sendable (MacVideoState) -> Void
  private let authority: @Sendable () -> Bool
  private let systemProtection: @Sendable () -> String?
  private let makeEncoder: EncoderFactory
  private let lifecycleDiagnostic = Locked<(@Sendable (MacVideoLifecycleDiagnostic) -> Void)?>(nil)
  private let output = Locked<IPCConnection?>(nil)
  private struct Resources {
    var stream: SCStream?
    var incarnation: OwnerSampleFence.Incarnation?
    var streamTemplate: StreamConfigurationTemplate?
    var streamUpdater: StreamUpdater?
    var streamFps = 0
    var streamToken: UInt64 = 0
    var startComplete = false
    var updating = false
    var reconfigureRequested = false
    var stopping = false
    var stoppingStream = false
    var encoderStopped = false
  }
  private let resources = Locked(Resources())
  private let sampleFence = OwnerSampleFence()
  private var encoder: VTCompressionSession?
  private var encoderLowLatency = false
  private var nextCheck: TimeInterval = 0
  private var lastTopologyPollAt: TimeInterval = -.infinity
  private let topologyReadPending = Locked(false)
  /// When the encoding queue last answered; checked on every lifecycle pass, protected or not.
  private let queueHealth: Locked<TimeInterval>
  private let uptime: @Sendable () -> TimeInterval

  init(
    id: String, binding: MacVideoBinding, operations: SerialTaskChain,
    authority: @escaping @Sendable () -> Bool,
    systemProtection: @escaping @Sendable () -> String? = { MacWindowVideoProducer.screenProtection() },
    makeEncoder: @escaping EncoderFactory = MacVideoEncoder.make,
    uptime: @escaping @Sendable () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
    onState: @escaping @Sendable (MacVideoState) -> Void
  ) {
    self.uptime = uptime
    let now = uptime()
    queueHealth = Locked(now)
    publication.withLock { $0.lastActivityAt = now }
    self.operations = operations
    self.id = id
    self.binding = binding
    self.authority = authority
    self.systemProtection = systemProtection
    self.makeEncoder = makeEncoder
    self.onState = onState
    queue = DispatchQueue(label: "com.opensteer.window-video.\(id)", qos: .userInitiated)
    encoderCreationQueue = DispatchQueue(label: "com.opensteer.window-video.\(id).create-encoder", qos: .utility)
    posterQueue = DispatchQueue(label: "com.opensteer.window-video.\(id).poster", qos: .utility)
  }

  var ended: Bool { publication.withLock { $0.ended } }
  var resourcesSettled: Bool {
    // Start and resume include any in-progress encoder creation and its handoff.
    resources.withLock {
      $0.startComplete && !$0.updating && !$0.stoppingStream && $0.stream == nil && $0.encoderStopped
    }
  }
  var hasFrame: Bool { publication.withLock { $0.credit.hasKey } }
  var protected: Bool { publication.withLock { $0.protection != nil } }
  var generation: Int { publication.withLock { $0.generation } }
  var needsResume: Bool {
    publication.withLock { $0.visible && !$0.ended && $0.recoveryPending }
  }

  var inputVisible: Bool { publication.withLock { $0.visible && !$0.ended && $0.protection == nil } }
  var pictures: UInt64 { publication.withLock { $0.sampleSequence } }

  var inputMap: MacOwnerInputMap? {
    guard eligible() else { return nil }
    return publication.withLock { value in
      guard value.open, value.visible, value.bindingRevision == binding.window.lifecycleRevision,
        value.credit.hasKey, let composition = value.composition,
        let group = value.topology, group.blockedBy.isEmpty else { return nil }
      let layout = group.captureLayout
      return MacOwnerInputMap(
        generation: value.generation, crop: composition.crop,
        windows: group.members.map { ObservedWindow(windowID: $0.window.windowID, frame: $0.window.frame) },
        layoutWindows: [layout.root] + layout.members.map(\.window),
        rootWindowID: group.root.windowID,
        revision: value.bindingRevision)
    }
  }

  func attach(_ connection: IPCConnection) throws {
    guard
      output.withLock({ current in
        guard current == nil, !ended else { return false }
        current = connection
        return true
      })
    else { throw HelperError(.noSession, "That video attachment has ended or was already used.") }
  }

  func setDiagnosticHandler(_ handler: @escaping @Sendable (MacVideoLifecycleDiagnostic) -> Void) {
    lifecycleDiagnostic.withLock { $0 = handler }
  }

  private func startupFailure(_ error: NSError, operation: String, helperCode: String) {
    let generation = publication.withLock { $0.generation }
    lifecycleDiagnostic.current?(MacVideoLifecycleDiagnostic(
      streamId: id, event: "native-start-error", generation: generation,
      operation: operation, domain: error.domain, code: error.code, helperCode: helperCode))
  }

  private func completeSample() {
    let now = ProcessInfo.processInfo.systemUptime
    let row: MacVideoLifecycleDiagnostic? = publication.withLock { state in
      guard state.open, state.visible, !state.ended else {
        state.completeSince = 0
        state.stallReported = false
        return nil
      }
      // A lone complete sample after a capture pause does not prove ongoing input.
      if state.completeSince == 0 || now - state.lastCompleteAt > 2 {
        state.completeSince = now
      }
      state.lastCompleteAt = now
      let since = max(state.lastSubmissionAt, state.completeSince)
      guard now - since >= 5, !state.stallReported else { return nil }
      state.stallReported = true
      return MacVideoLifecycleDiagnostic(
        streamId: id, event: "producer-stalled", generation: state.generation,
        inFlight: state.credit.inFlight, outstanding: state.credit.outstanding.count,
        outstandingBytes: state.credit.outstandingBytes,
        oldestAckAgeMs: state.credit.outstanding.first.map { max(0, now - $0.sentAt) * 1000 } ?? 0,
        noSubmissionMs: (now - since) * 1000)
    }
    if let row {
      Log.observe.warning("Window video producer stalled: stream=\(self.id, privacy: .public)")
      lifecycleDiagnostic.current?(row)
    }
  }

  private func diagnostic(_ event: String, _ state: Publication, reason: String = "") {
    guard MacVideoDiagnostic.path != nil else { return }
    MacVideoDiagnostic.write(["time": Date().timeIntervalSince1970 * 1000, "event": event,
      "streamId": id, "generation": state.generation, "sequence": state.sequence,
      "inFlight": state.credit.inFlight, "outstanding": state.credit.outstanding.count,
      "outstandingBytes": state.credit.outstandingBytes,
      "oldestAckAge": state.credit.outstanding.first.map { ProcessInfo.processInfo.systemUptime - $0.sentAt } ?? 0,
      "visible": state.visible, "open": state.open, "ended": state.ended, "reason": reason])
  }

  func acknowledge(_ sequence: Int) {
    let now = uptime()
    let (accepted, replan) = publication.withLock { state -> (Bool, Bool) in
      guard let sentAt = state.credit.acknowledge(sequence) else {
        diagnostic("ack-rejected", state)
        return (false, false)
      }
      diagnostic("ack", state)
      return (true, state.rate.acknowledged(
        delay: now - sentAt, now: now, width: state.width, height: state.height))
    }
    if replan { queue.async { [self] in applyRate() } }
    if accepted { schedulePendingSample() }
  }

  func configureRate(maxFps: Int, mode: MacVideoRate.Mode) {
    publication.withLock { $0.rate = MacVideoRate(maxFps: maxFps, mode: mode) }
  }

  func setLinkCap(_ cap: Int?) {
    publication.withLock { $0.rate.setLinkCap(cap) }
    queue.async { [self] in applyRate() }
  }

  /// On the encoding queue: retarget a live encoder without a new session.
  private func applyRate() {
    guard let encoder else { return }
    let plan = publication.withLock { state -> MacVideoRate.Plan? in
      guard state.width > 0, !state.ended else { return nil }
      let plan = state.rate.plan(width: state.width, height: state.height)
      return plan != state.plan ? plan : nil
    }
    guard let plan else { return }
    guard MacVideoEncoder.retarget(encoder, plan, lowLatency: encoderLowLatency) else {
      fail("encoder-failed")
      return
    }
    let scheduleFpsUpdate = publication.withLock { state in
      let changed = state.plan?.fps != plan.fps
      state.plan = plan
      diagnostic("rate", state, reason: "\(plan.bitrate)@\(plan.fps)")
      return changed && state.open && state.visible && !state.ended
    }
    if scheduleFpsUpdate { scheduleLiveReconfigure() }
  }

  /// Nothing reached the peer for the newest picture: the encoder skipped it to
  /// hold its budget, or its output was lost. Retry it in its next cadence slot
  /// so a window that then goes still still shows its last change.
  fileprivate func retryNewest() {
    // Read apart from the publication lock: attach holds output while reading it.
    guard output.current?.closedFlag == false else { return }
    let wait = publication.withLock { state -> TimeInterval? in
      guard state.open, state.visible, !state.ended else { return nil }
      state.samples.hold()
      return 1 / Double(state.plan?.fps ?? MacVideoLimits.legacyMaxFps)
    }
    if let wait { scheduleCadenceRetry(after: wait) }
  }

  /// A sample withheld only for its cadence slot is retried when the slot opens,
  /// so the last change of a window that then goes still is still delivered.
  private func scheduleCadenceRetry(after wait: TimeInterval) {
    guard publication.withLock({ state in
      guard !state.cadenceRetry else { return false }
      state.cadenceRetry = true
      return true
    }) else { return }
    queue.asyncAfter(deadline: .now() + wait) { [self] in
      publication.withLock { $0.cadenceRetry = false }
      schedulePendingSample()
    }
  }

  private func schedulePendingSample() {
    guard publication.withLock({ $0.samples.schedule() }) else { return }
    queue.async { [self] in
      guard let sample = publication.withLock({ $0.samples.take() }) else { return }
      encode(sample)
    }
  }

  /// The startup lane retains this call until the OS settles, even if the
  /// first-frame deadline has already retired this producer.
  func start(maxLongSide: Int, maxFps: Int) async {
    defer {
      resources.withLock { $0.startComplete = true }
      settleCapture()
      scheduleLiveReconfigure()
    }
    await startCapture(generation: generation, maxLongSide: maxLongSide, maxFps: maxFps)
  }

  private func startCapture(generation: Int, maxLongSide: Int, maxFps: Int) async {
    guard publication.withLock({ $0.visible && !$0.ended }), checkAvailability() else { return }
    var operation = "plan"
    do {
      let topology = try await binding.window.group()
      let plan = try await WindowCapture.plan(
        processIdentifier: binding.target.process.processIdentifier,
        keyWindow: topology.root, outputMaxLongSide: maxLongSide, group: topology)
      guard !ended, self.generation == generation, checkAvailability() else { return }
      let config = plan.configuration
      let crop = plan.cropPoints.size
      let raster = MacVideoRaster(
        source: plan.alone ? crop : config.sourceRect.size,
        cropLongSide: max(crop.width, crop.height),
        nativeScale: max(plan.alone ? 1 : 0, CGFloat(plan.filter.pointPixelScale)))
      (config.width, config.height) = raster.dimensions(maxLongSide: maxLongSide)
      let initialFps = publication.withLock { state -> Int in
        min(maxFps, max(1, state.rate.plan(width: config.width, height: config.height).fps))
      }
      config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(initialFps))
      config.queueDepth = 3
      config.showsCursor = false
      config.capturesAudio = false
      config.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
      config.colorSpaceName = CGColorSpace.sRGB
      if #available(macOS 15.0, *) { config.captureDynamicRange = .SDR }
      let template = StreamConfigurationTemplate(
        sourceRect: plan.alone ? .zero : config.sourceRect,
        scalesToFit: config.scalesToFit,
        showsCursor: config.showsCursor,
        captureResolution: config.captureResolution,
        capturesAudio: config.capturesAudio,
        queueDepth: config.queueDepth,
        pixelFormat: config.pixelFormat)
      operation = "encoder"
      try await prepareEncoder(width: config.width, height: config.height)
      guard !ended, self.generation == generation, checkAvailability() else { return }
      let (settled, revision) = try await binding.window.captureGroup()
      guard settled.captureLayout == topology.captureLayout else {
        invalidateProfile()
        return
      }
      guard let incarnation = beginPublication(
        generation: generation, revision: revision, topology: settled, composition: plan.composition,
        raster: raster)
      else { return }
      let capture = SCStream(filter: plan.filter, configuration: config, delegate: self)
      try capture.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
      resources.withLock {
        $0.stream = capture
        $0.incarnation = incarnation
        $0.streamToken &+= 1
        $0.streamTemplate = template
        $0.streamUpdater = { updated in try await capture.updateConfiguration(updated) }
        $0.streamFps = initialFps
      }
      operation = "start"
      do {
        try await capture.startCapture()
      } catch {
        try? capture.removeStreamOutput(self, type: .screen)
        resources.withLock {
          if $0.stream === capture {
            $0.stream = nil
            $0.streamTemplate = nil
            $0.streamUpdater = nil
            $0.streamFps = 0
            $0.streamToken &+= 1
          }
        }
        throw error
      }

    } catch {
      if self.generation == generation { startFailed(error, operation: operation) }
    }
  }

  // Start publishes the confirmed plan before native callbacks can reach the encoder.
  func beginPublication(
    generation: Int, revision: Int, topology: WindowGroup, composition: WindowCapture.Composition,
    raster: MacVideoRaster? = nil,
    streamTemplate: StreamConfigurationTemplate? = nil,
    streamUpdater: StreamUpdater? = nil,
    streamFps: Int = 0
  ) -> OwnerSampleFence.Incarnation? {
    guard checkAvailability() else { return nil }
    let now = uptime()
    let incarnation = publication.withLock { state -> OwnerSampleFence.Incarnation? in
      guard state.visible, !state.ended, state.generation == generation else { return nil }
      guard revision == binding.window.lifecycleRevision else {
        retirePublication(&state)
        return nil
      }
      let incarnation = sampleFence.start()
      state.topology = topology
      state.composition = composition
      state.raster = raster
      state.desiredSize = (state.width, state.height)
      state.recoveryPending = false
      state.protection = nil
      state.bindingRevision = revision
      state.lastActivityAt = now
      state.awaitingResizeFrom = nil
      state.awaitingResizeDeadline = 0
      state.open = true
      onState(MacVideoState(streamId: id, state: "starting",
        reason: nil, generation: generation, width: state.width, height: state.height))
      return incarnation
    }
    if incarnation != nil, let streamTemplate, let streamUpdater {
      resources.withLock {
        $0.streamToken &+= 1
        $0.streamTemplate = streamTemplate
        $0.streamUpdater = streamUpdater
        $0.streamFps = streamFps
      }
    }
    return incarnation
  }

  func startFailed(_ error: Error, operation: String) {
    guard !ended else { return }
    let nativeError = error as NSError
    let helperError = error as? HelperError
    let helperCode = helperError?.code.rawValue ?? "none"
    startupFailure(nativeError, operation: operation, helperCode: helperCode)
    publication.withLock { diagnostic("native-start-error", $0, reason: "\(operation):\(nativeError.domain):\(nativeError.code):\(helperCode)") }
    if helperError == SessionWindows.closed {
      fail("window-closed")
      return
    }
    guard checkAvailability() else { return }
    if helperError?.code == .permissionRequired {
      suppress(reason: "permission-required")
      return
    }
    if helperError?.code == .staleObservation {
      retireGeometry()
      return
    }
    Log.observe.error("Window video operation failed: stream=\(self.id, privacy: .public) operation=\(operation, privacy: .public) domain=\(nativeError.domain, privacy: .public) code=\(nativeError.code, privacy: .public) helperCode=\(helperCode, privacy: .public)")
    fail(error is EncoderFailure ? "encoder-failed" : "capture-failed")
  }

  var canResume: Bool {
    authority() && binding.unavailable == nil && systemProtection() == nil
  }

  func resume(maxLongSide: Int, maxFps: Int) async {
    guard !ended, canResume,
      resources.withLock({ state in
        guard state.startComplete, !state.stopping, !state.updating else { return false }
        state.updating = true
        return true
      }) else { return }
    let nextGeneration = generation
    defer {
      resources.withLock { $0.updating = false }
      settleCapture()
      scheduleLiveReconfigure()
    }
    // A new native stream identity fences queued callbacks from the old filter.
    if let capture = resources.withLock({ $0.stream }), !(await stopCapture(capture)) {
      fail("capture-failed")
      return
    }
    guard !ended, generation == nextGeneration else { return }
    await startCapture(generation: nextGeneration, maxLongSide: maxLongSide, maxFps: maxFps)
  }

  // Only the encoding queue accesses the installed session. Completion retires every
  // callback before a later session can charge its own submission credit.
  private func drainEncoder() {
    if let encoder {
      VTCompressionSessionCompleteFrames(encoder, untilPresentationTimeStamp: .invalid)
      VTCompressionSessionInvalidate(encoder)
    }
    encoder = nil
    publication.withLock { $0.credit.drained() }
  }

  private struct EncoderFailure: Error {}

  private static let encoderOutput: VTCompressionOutputCallback = { context, generation, status, flags, sample in
    guard let context, let generation else { return }
    let producer = Unmanaged<MacWindowVideoProducer>.fromOpaque(context).takeUnretainedValue()
    defer {
      // Keep the submission charged until its output has reserved
      // peer bytes or recorded loss, including the next key decision.
      producer.publication.withLock { $0.credit.returned() }
      producer.schedulePendingSample()
    }
    let submitted = Int(bitPattern: generation)
    let inputGeneration = submitted >> 1
    guard producer.publication.withLock({ !$0.ended && $0.generation == inputGeneration })
    else { return }
    guard status == noErr else {
      producer.fail("encoder-failed")
      return
    }
    if flags.contains(.frameDropped) {
      producer.publication.withLock { $0.credit.dropped(key: submitted & 1 == 1) }
      producer.retryNewest()
      return
    }
    guard let sample else {
      producer.publication.withLock { if $0.generation == inputGeneration { $0.credit.lost() } }
      producer.retryNewest()
      return
    }
    producer.encoded(sample, generation: inputGeneration)
  }

  func prepareEncoder(width: Int, height: Int) async throws {
    try await withCheckedThrowingContinuation { continuation in
      encoderCreationQueue.async { [self] in
        continuation.resume(with: Result { try createEncoder(width: width, height: height) })
      }
    }
  }

  // Cold VideoToolbox initialization can block. Only this queue waits for the
  // encoding queue, and it retains the producer through installation or invalidation.
  private func createEncoder(width: Int, height: Int) throws {
    guard let (mode, plan) = queue.sync(execute: { () -> (MacVideoRate.Mode, MacVideoRate.Plan)? in
      guard !ended else { return nil }
      if let encoder, publication.withLock({ $0.width == width && $0.height == height }) {
        // A fresh publication requires an IDR even when the same encoder can be reused.
        VTCompressionSessionCompleteFrames(encoder, untilPresentationTimeStamp: .invalid)
        applyRate()
        return nil
      }
      drainEncoder()
      return publication.withLock { ($0.rate.mode, $0.rate.plan(width: width, height: height)) }
    }) else { return }

    let refcon = Unmanaged.passUnretained(self).toOpaque()
    var created: VTCompressionSession?
    var chosenLowLatency = false
    for configuration in MacVideoEncoder.configurations(mode) {
      guard !ended else { return }
      created = makeEncoder(width, height, plan, configuration, Self.encoderOutput, refcon)
      publication.withLock {
        diagnostic("encoder-create", $0, reason: "lowLatency=\(configuration.lowLatency):"
          + "profile=\(configuration.profile):\(created != nil)")
      }
      if created != nil {
        chosenLowLatency = configuration.lowLatency
        break
      }
    }
    guard let session = created else {
      if !ended { throw EncoderFailure() }
      return
    }

    queue.sync {
      let installed = publication.withLock { state in
        guard !state.ended else { return false }
        encoder = session
        encoderLowLatency = chosenLowLatency
        state.width = width
        state.height = height
        state.plan = plan
        state.encodePts = .invalid
        state.lastSubmissionAt = 0
        return true
      }
      if installed {
        // A link-cap update may have reached the queue during creation.
        applyRate()
      } else {
        VTCompressionSessionInvalidate(session)
      }
    }
  }

  static func screenProtection() -> String? {
    if (try? HelperRuntime.requireUnlocked()) == nil { return "locked-screen" }
    if !CGPreflightScreenCaptureAccess() || !AXIsProcessTrusted() { return "permission-required" }
    return nil
  }

  @discardableResult
  func checkAvailability() -> Bool {
    if let reason = binding.unavailable {
      if reason == "minimized" { suppress(reason: reason) }
      else { fail(reason) }
      return false
    }
    guard authority() else {
      stop(reason: "owner-ended")
      return false
    }
    if let reason = systemProtection() {
      suppress(reason: reason)
      return false
    }
    return true
  }

  func eligible() -> Bool {
    authority() && binding.unavailable == nil && publication.withLock { $0.open && !$0.ended }
  }

  /// Decides whether the control plane should run a fallback AX `WindowGroup.resolve`
  /// poll now. Active windows or explicit changes poll every 0.5 s; quiet windows idle
  /// for >1 s stretch fallback AX polling to 5.0 s while `queueHealth` + `checkAvailability`
  /// keep running at 0.5 s.
  static func shouldPollTopology(
    now: TimeInterval,
    changed: Bool,
    needsDiscovery: Bool,
    minimized: Bool,
    lastActivityAt: TimeInterval,
    lastPollAt: TimeInterval
  ) -> Bool {
    if changed || needsDiscovery || minimized { return true }
    let interval: TimeInterval = (now - lastActivityAt > 1.0) ? 5.0 : 0.5
    return now - lastPollAt >= interval
  }

  /// Monotonic encoder timestamp for `capturePts`: normal motion passes `capturePts`
  /// unchanged, while re-encodes (refresh, retry, quiescence REFINE) advance by real
  /// elapsed wall-clock time clamped to `[1/60 s, 1.0 s]` so VideoToolbox credits idle
  /// quiescence budget instead of dropping frames at a synthetic 1000 fps pace.
  static func nextEncodePts(
    capturePts: CMTime,
    previousPts: CMTime,
    previousSubmissionAt: TimeInterval,
    now: TimeInterval
  ) -> CMTime {
    guard previousPts.isValid else { return capturePts }
    if CMTimeCompare(capturePts, previousPts) > 0 { return capturePts }
    let elapsed = previousSubmissionAt > 0 ? max(0, now - previousSubmissionAt) : 0
    let deltaSeconds = min(1.0, max(1.0 / 60.0, elapsed))
    let deltaUs = max(1_000, Int64((deltaSeconds * 1_000_000).rounded()))
    let baseUs = CMTimeConvertScale(previousPts, timescale: 1_000_000, method: .default)
    return CMTimeAdd(baseUs, CMTime(value: deltaUs, timescale: 1_000_000))
  }

  /// Discovery is coalesced on the control plane, never on the sample/encoder/write queues.
  func checkLifecycle() {
    let now = uptime()
    let (changed, lastActivityAt) = publication.withLock {
      ($0.open && $0.bindingRevision != binding.window.lifecycleRevision, $0.lastActivityAt)
    }
    let needsDiscovery = binding.window.needsDiscovery
    guard !ended, changed || needsDiscovery || now >= nextCheck else { return }
    nextCheck = now + 0.5
    // The encoding queue answers whatever the window shows: a protected spell is no silence.
    if now - queueHealth.current > 5 {
      fail("encoder-failed")
      return
    }
    queue.async { [queueHealth, uptime] in
      queueHealth.withLock { $0 = uptime() }
    }
    if checkAvailability() {
      if changed { retireGeometry() }
    } else if binding.unavailable != "minimized" || !authority() || systemProtection() != nil {
      return
    }
    let minimized = binding.unavailable == "minimized"
    guard minimized || publication.withLock({ $0.open }) else { return }
    guard Self.shouldPollTopology(
      now: now, changed: changed, needsDiscovery: needsDiscovery, minimized: minimized,
      lastActivityAt: lastActivityAt, lastPollAt: lastTopologyPollAt)
    else { return }
    guard topologyReadPending.withLock({ pending in
      guard !pending else { return false }; pending = true; return true
    }) else { return }
    lastTopologyPollAt = now
    // AX discovery is always on WorkActor. The main actor and encoder consume
    // only immutable groups; one slow AX app cannot hold the control plane.
    Task { @WorkActor [weak self] in
      guard let self else { return }
      defer { self.topologyReadPending.withLock { $0 = false } }
      guard !self.ended else { return }
      do {
        let next = try self.binding.window.group()
        guard self.checkAvailability() else { return }
        self.publication.withLock { state in
          guard state.open, !state.ended else { return }
          if self.sampleFence.retireIfLayoutChanged(from: state.topology?.captureLayout, to: next.captureLayout)
          {
            MacVideoDiagnostic.write(["event": "capture-topology-changed", "streamId": self.id,
              "generation": state.generation, "bindingChanged": changed,
              "membersChanged": state.topology?.members != next.members,
              "cropChanged": state.topology?.crop != next.crop,
              "displayChanged": state.topology?.displayID != next.displayID,
              "aloneChanged": state.topology?.alone != next.alone,
              "scaleChanged": state.topology?.nativeScale != next.nativeScale,
              "previousMembers": MacVideoDiagnostic.members(state.topology?.members ?? []),
              "nextMembers": MacVideoDiagnostic.members(next.members),
              "blockersChanged": state.topology?.blockedBy != next.blockedBy])
            self.retirePublication(&state)
          } else {
            state.topology = next
          }
        }
      } catch {
        if self.checkAvailability() { self.retireGeometry() }
      }
    }
  }

  private func retirePublication(_ state: inout Publication) {
    sampleFence.retire()
    state.open = false
    state.recoveryPending = true
    state.generation = Self.nextGeneration()
    state.samples.clear()
    state.posterDue = nil
    state.posterRecord = nil
    state.refineDue = nil
    state.awaitingResizeFrom = nil
    state.awaitingResizeDeadline = 0
    state.credit.reset()
  }

  private func retireGeometry() {
    publication.withLock { state in
      guard !state.ended, !state.recoveryPending else { return }
      retirePublication(&state)
    }
  }

  func resize(maxLongSide: Int) {
    let canLiveReconfigure = resources.withLock {
      !$0.stopping && !$0.stoppingStream && $0.streamUpdater != nil && $0.streamTemplate != nil
    }
    let scheduleLive = publication.withLock { state -> Bool in
      guard !state.ended else { return false }
      if state.open, let raster = state.raster {
        let target = raster.dimensions(maxLongSide: maxLongSide)
        if target == state.desiredSize { return false }
        if canLiveReconfigure, state.visible, state.protection == nil,
          state.bindingRevision == binding.window.lifecycleRevision
        {
          state.desiredSize = target
          return true
        }
      }
      retirePublication(&state)
      return false
    }
    if scheduleLive { scheduleLiveReconfigure() }
  }

  /// Re-read both the raster and its rate plan after every asynchronous operation.
  /// Only the completed configuration belongs in streamFps.
  private func scheduleLiveReconfigure() {
    guard resources.withLock({ state in
      guard !state.stopping, !state.stoppingStream, state.stream == nil || state.startComplete,
        state.streamUpdater != nil, state.streamTemplate != nil
      else { return false }
      state.reconfigureRequested = true
      guard !state.updating else { return false }
      state.updating = true
      return true
    }) else { return }
    streamUpdates.enqueue { [self] in
      defer {
        // A request can arrive between the last snapshot and releasing the lane.
        let requested = resources.withLock { state in
          state.updating = false
          return state.reconfigureRequested
        }
        settleCapture()
        if requested { scheduleLiveReconfigure() }
      }
      while true {
        let handle = resources.withLock { state -> (token: UInt64, template: StreamConfigurationTemplate, updater: StreamUpdater, fps: Int)? in
          state.reconfigureRequested = false
          guard !state.stopping, !state.stoppingStream,
            let template = state.streamTemplate, let updater = state.streamUpdater
          else { return nil }
          return (state.streamToken, template, updater, state.streamFps)
        }
        guard let handle else { return }
        let work = publication.withLock { state -> (size: (Int, Int), resize: Bool, plan: MacVideoRate.Plan, mode: MacVideoRate.Mode, generation: Int, revision: Int)? in
          guard state.open, state.visible, !state.ended, state.protection == nil else { return nil }
          let size = state.desiredSize
          let plan = state.rate.plan(width: size.width, height: size.height)
          let resize = size != (state.width, state.height)
          guard resize || plan.fps != handle.fps else { return nil }
          return (size, resize, plan, state.rate.mode, state.generation, state.bindingRevision)
        }
        guard let work, checkAvailability() else { return }
        guard work.revision == binding.window.lifecycleRevision else {
          retireGeometry()
          return
        }
        let target = work.size
        let fps: Int
        if work.resize {
          struct PreparedEncoder: @unchecked Sendable {
            let session: VTCompressionSession
            let lowLatency: Bool
          }
          let built: PreparedEncoder? = await withCheckedContinuation { continuation in
            encoderCreationQueue.async { [self] in
              let refcon = Unmanaged.passUnretained(self).toOpaque()
              for configuration in MacVideoEncoder.configurations(work.mode) {
                guard !ended else { continuation.resume(returning: nil); return }
                if let created = makeEncoder(target.0, target.1, work.plan, configuration, Self.encoderOutput, refcon) {
                  publication.withLock {
                    diagnostic("encoder-create", $0, reason: "live-resize:lowLatency=\(configuration.lowLatency):profile=\(configuration.profile):true")
                  }
                  continuation.resume(returning: PreparedEncoder(session: created, lowLatency: configuration.lowLatency))
                  return
                }
              }
              continuation.resume(returning: nil)
            }
          }
          guard let built else {
            guard publication.withLock({ $0.generation == work.generation && $0.desiredSize == target })
            else { continue }
            if !ended && checkAvailability() { fail("encoder-failed") }
            return
          }
          let swappedFps: Int? = await withCheckedContinuation { continuation in
            queue.async { [self] in
              let sameStream = resources.withLock {
                !$0.stopping && !$0.stoppingStream && $0.streamToken == handle.token
              }
              let install = sameStream && checkAvailability() && publication.withLock { state in
                guard state.open, state.visible, !state.ended, state.protection == nil,
                  state.generation == work.generation, state.desiredSize == target,
                  state.bindingRevision == binding.window.lifecycleRevision else { return false }
                state.awaitingResizeFrom = (state.width, state.height)
                state.awaitingResizeDeadline = uptime() + 1.0
                state.generation = Self.nextGeneration()
                (state.width, state.height) = target
                state.plan = work.plan
                state.encodePts = .invalid
                state.lastSubmissionAt = 0
                state.samples.clear()
                state.posterDue = nil
                state.posterRecord = nil
                state.refineDue = nil
                state.credit.reset()
                return true
              }
              guard install else {
                VTCompressionSessionInvalidate(built.session)
                continuation.resume(returning: nil)
                return
              }
              // The generation fence is in place before draining old callbacks.
              drainEncoder()
              encoder = built.session
              encoderLowLatency = built.lowLatency
              applyRate()
              continuation.resume(returning: publication.withLock { $0.open ? $0.plan?.fps : nil })
            }
          }
          guard let swappedFps else { continue }
          fps = swappedFps
        } else {
          fps = work.plan.fps
        }
        let config = handle.template.makeConfiguration(width: target.0, height: target.1, fps: fps)
        do {
          try await handle.updater(config)
          resources.withLock {
            if $0.streamToken == handle.token { $0.streamFps = fps }
          }
        } catch {
          Log.observe.warning("Live SCStream update failed: stream=\(self.id, privacy: .public)")
          if work.resize { retireGeometry() }
          return
        }
      }
    }
  }

  func invalidateProfile() {
    publication.withLock { state in
      guard !state.ended else { return }
      retirePublication(&state)
    }
  }

  func setVisible(_ visible: Bool) {
    let changed = publication.withLock { state in
      guard !state.ended, state.visible != visible else { return false }
      state.visible = visible
      state.completeSince = 0
      state.stallReported = false
      // Keep the encoder, never a screen buffer. Reopening the capture supplies
      // a current first sample even if the window went static while hidden.
      if !visible { retirePublication(&state) }
      if state.protection == nil {
        onState(MacVideoState(
          streamId: id, state: visible ? "starting" : "warming", reason: nil,
          generation: state.generation, width: state.width, height: state.height))
      }
      return true
    }
    if changed, !visible { settleCapture() }
  }

  func stream(
    _ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
    of type: SCStreamOutputType
  ) {
    guard type == .screen, sampleBuffer.isValid,
      let incarnation = resources.withLock({ $0.stream === stream ? $0.incarnation : nil }),
      sampleFence.accepts(incarnation)
    else { return }
    guard checkAvailability() else { return }
    let attachments =
      CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false)
      as? [[SCStreamFrameInfo: Any]]
    guard let status = attachments?.first?[.status] as? Int else { return }
    if status == SCFrameStatus.idle.rawValue || status == SCFrameStatus.started.rawValue { return }
    if status == SCFrameStatus.stopped.rawValue {
      fail("sharing-stopped")
      return
    }
    guard status == SCFrameStatus.complete.rawValue,
      let buffer = CMSampleBufferGetImageBuffer(sampleBuffer)
    else {
      retireGeometry()
      return
    }
    acceptSample(buffer, pts: CMSampleBufferGetPresentationTimeStamp(sampleBuffer), incarnation: incarnation)
  }

  // Runs on the sample/encoder queue. A complete composited sample is also the
  // source for refreshes and the quiet poster, even when delivery is withheld.
  func acceptSample(_ buffer: CVPixelBuffer, pts: CMTime, incarnation: OwnerSampleFence.Incarnation) {
    guard sampleFence.accepts(incarnation), eligible() else { return }
    let now = uptime()
    let (sample, scheduleRefinePass) = publication.withLock { state -> (CapturedSample?, Bool) in
      guard state.open, state.visible, sampleFence.accepts(incarnation) else { return (nil, false) }
      let bufferWidth = CVPixelBufferGetWidth(buffer)
      let bufferHeight = CVPixelBufferGetHeight(buffer)
      if bufferWidth != state.width || bufferHeight != state.height {
        if let awaiting = state.awaitingResizeFrom,
          bufferWidth == awaiting.width,
          bufferHeight == awaiting.height,
          now <= state.awaitingResizeDeadline
        {
          // Drop in-flight pre-reconfigure buffers cleanly without tearing down SCStream.
          return (nil, false)
        }
        retirePublication(&state)
        return (nil, false)
      }
      state.awaitingResizeFrom = nil
      state.awaitingResizeDeadline = 0
      state.lastActivityAt = now
      let sample = CapturedSample(buffer: buffer, pts: pts,
        generation: state.generation, incarnation: incarnation)
      state.samples.replace(sample)
      state.sampleSequence &+= 1
      state.posterRecord = nil
      state.posterDue = .now() + .seconds(1)
      let constrained = state.rate.isConstrained(width: state.width, height: state.height)
      state.refineDue = constrained ? .now() + .milliseconds(250) : nil
      return (sample, constrained)
    }
    guard let sample else { return }
    completeSample()
    schedulePoster()
    if scheduleRefinePass { scheduleRefine() }
    MacVideoDiagnostic.write(["event": "capture-sample", "streamId": id,
      "generation": sample.generation,
      "ptsUs": CMTimeConvertScale(pts, timescale: 1_000_000, method: .default).value,
      "uptimeUs": DispatchTime.now().uptimeNanoseconds / 1000])
    encode(sample)
  }

  private func scheduleRefine() {
    guard let due = publication.withLock({ state -> DispatchTime? in
      guard let due = state.refineDue, !state.refineScheduled else { return nil }
      state.refineScheduled = true
      return due
    }) else { return }
    queue.asyncAfter(deadline: due) { [weak self] in self?.performRefine() }
  }

  private func performRefine() {
    let sample = publication.withLock { state -> CapturedSample? in
      state.refineScheduled = false
      guard let due = state.refineDue else { return nil }
      if due > .now() { return nil }
      state.refineDue = nil
      guard state.open, state.visible, !state.ended,
        state.rate.isConstrained(width: state.width, height: state.height),
        let current = state.samples.current,
        sampleFence.accepts(current.incarnation)
      else { return nil }
      return current
    }
    if let sample {
      if checkAvailability() { encode(sample) }
    } else {
      scheduleRefine()
    }
  }

  private func encode(_ sample: CapturedSample) {
    guard sampleFence.accepts(sample.incarnation), eligible(), let encoder else { return }
    var cadenceWait: TimeInterval?
    defer { if let cadenceWait { scheduleCadenceRetry(after: cadenceWait) } }
    let admitted: (generation: Int, key: Bool, pts: CMTime)? = publication.withLock { state in
      guard state.open, !state.ended, state.generation == sample.generation,
        sampleFence.accepts(sample.incarnation)
      else { diagnostic("encode-rejected", state, reason: "closed"); return nil }
      state.samples.replace(sample)
      guard state.visible else { diagnostic("encode-rejected", state, reason: "warm"); return nil }
      let now = uptime()
      let interval = state.refreshPending || state.rate.mode == .legacy
        ? 0 : state.plan.map { 1 / Double($0.fps) } ?? 0
      let admission = state.credit.admit(now: now, interval: interval)
      guard case .submit(let key) = admission else {
        state.samples.hold()
        if case .withheld(let reason) = admission {
          diagnostic("encode-rejected", state, reason: reason)
          if reason == "cadence" { cadenceWait = state.credit.cadenceWait(now: now, interval: interval) }
        }
        return nil
      }
      if state.stallReported {
        lifecycleDiagnostic.current?(MacVideoLifecycleDiagnostic(
          streamId: id, event: "producer-resumed", generation: state.generation))
        state.stallReported = false
      }
      state.refreshPending = false
      let previousSubmissionAt = state.lastSubmissionAt
      state.lastSubmissionAt = now
      diagnostic("encode-submitted", state)
      state.encodePts = Self.nextEncodePts(
        capturePts: sample.pts,
        previousPts: state.encodePts,
        previousSubmissionAt: previousSubmissionAt,
        now: now)
      return (state.generation, key, state.encodePts)
    }
    guard let (generation, key, pts) = admitted else { return }
    // A refresh or retry re-encodes a sample under a later encoder timestamp;
    // this row, on disk before any output exists, names the capture it shows.
    if MacVideoDiagnostic.path != nil {
      MacVideoDiagnostic.write(["event": "encode-pts", "streamId": id, "generation": generation,
        "ptsUs": CMTimeConvertScale(pts, timescale: 1_000_000, method: .default).value,
        "capturePtsUs": CMTimeConvertScale(sample.pts, timescale: 1_000_000, method: .default).value])
    }
    let properties = key ? [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary : nil
    let status = VTCompressionSessionEncodeFrame(
      encoder, imageBuffer: sample.buffer,
      presentationTimeStamp: pts, duration: .invalid, frameProperties: properties,
      // The refcon carries the generation and whether this submission asked for a key.
      sourceFrameRefcon: UnsafeMutableRawPointer(bitPattern: generation << 1 | (key ? 1 : 0)),
      infoFlagsOut: nil)
    if status != noErr {
      publication.withLock { $0.credit.returned() }
      fail("encoder-failed")
    }
  }

  func refresh() {
    queue.async { [self] in
      let sample = publication.withLock { state -> CapturedSample? in
        state.credit.needsKey = true
        state.refreshPending = true
        guard state.open, state.visible, !state.ended, let current = state.samples.current,
          sampleFence.accepts(current.incarnation)
        else { return nil }
        return current
      }
      if let sample, checkAvailability() { encode(sample) }
      schedulePoster()
    }
  }

  private func schedulePoster() {
    guard let due = publication.withLock({ state -> DispatchTime? in
      guard let due = state.posterDue, !state.posterScheduled else { return nil }
      state.posterScheduled = true
      return due
    }) else { return }
    posterQueue.asyncAfter(deadline: due) { [weak self] in self?.publishPoster() }
  }

  private func publishPoster() {
    let (sample, pending, sampleSeq) = publication.withLock { state -> (CapturedSample?, Data?, UInt64) in
      state.posterScheduled = false
      guard let due = state.posterDue, due <= .now() else { return (nil, nil, 0) }
      return (state.samples.current, state.posterRecord, state.sampleSequence)
    }
    guard let sample else { schedulePoster(); return }
    guard let output = output.current, !output.closedFlag, checkAvailability(),
      canDeliver(generation: sample.generation, incarnation: sample.incarnation),
      let record = pending ?? encodePoster(sample),
      canDeliver(generation: sample.generation, incarnation: sample.incarnation)
    else { return }
    let generation = sample.generation
    let incarnation = sample.incarnation
    let sent = output.sendMedia(record, allowed: { [weak self] in
      guard let self, self.checkAvailability() else { return false }
      return self.canDeliver(generation: generation, incarnation: incarnation)
    })
    let reschedule = publication.withLock { state -> Bool in
      guard state.open, state.visible, state.generation == generation else { return false }
      guard state.sampleSequence == sampleSeq else {
        // A newer sample arrived while this poster was encoding: preserve its pending posterDue
        // so the final resting preview is encoded from the newer picture.
        return state.posterDue != nil
      }
      state.posterRecord = sent ? nil : record
      state.posterDue = sent ? nil : .now() + .milliseconds(50)
      return !sent
    }
    if reschedule { schedulePoster() }
  }

  private func encodePoster(_ sample: CapturedSample) -> Data? {
    var image: CGImage?
    guard VTCreateCGImageFromCVPixelBuffer(sample.buffer, options: nil, imageOut: &image) == noErr,
      let image, let bitmap = try? WindowCapture.resize(image, longerSide: MacVideoLimits.posterMaxLongSide),
      let jpeg = [0.75, 0.4, 0.15].lazy.compactMap({ WindowCapture.encodeJPEG(bitmap, quality: $0) })
        .first(where: { $0.count <= MacVideoLimits.posterMaxBytes })
    else { return nil }
    let header = MacVideoPosterHeader(streamId: id, generation: sample.generation,
      width: bitmap.width, height: bitmap.height)
    return macVideoRecord(header: header, payload: jpeg)
  }

  private func canDeliver(generation: Int, incarnation: OwnerSampleFence.Incarnation? = nil) -> Bool {
    guard eligible() else { return false }
    return publication.withLock {
      $0.open && $0.visible && !$0.ended && $0.generation == generation
        && $0.bindingRevision == binding.window.lifecycleRevision
        && (incarnation.map(sampleFence.accepts) ?? true)
    }
  }

  private struct Header: Encodable {
    let streamId: String
    let generation: Int
    let sequence: Int
    let ptsUs: Int64
    let key: Bool
    let codec: String?
    let width: Int
    let height: Int
  }

  private func encoded(_ sample: CMSampleBuffer, generation: Int) {
    var sent = false
    defer {
      if !sent, publication.withLock({ state in
        guard state.generation == generation else { return false }
        state.credit.lost()
        return true
      }) { retryNewest() }
    }
    guard eligible(), CMSampleBufferDataIsReady(sample),
      let format = CMSampleBufferGetFormatDescription(sample),
      let block = CMSampleBufferGetDataBuffer(sample)
    else { return }
    let attachments =
      CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
      as? [[CFString: Any]]
    let key = (attachments?.first?[kCMSampleAttachmentKey_NotSync] as? Bool) != true
    var paramSets: [(UnsafePointer<UInt8>, Int)] = []
    var paramTotal = 0
    var codec: String?
    var lengthBytes: Int32 = 0
    if key {
      paramSets.reserveCapacity(2)
      for index in 0...1 {
        var pointer: UnsafePointer<UInt8>?
        var length = 0
        guard
          CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
            format, parameterSetIndex: index,
            parameterSetPointerOut: &pointer, parameterSetSizeOut: &length,
            parameterSetCountOut: nil, nalUnitHeaderLengthOut: &lengthBytes) == noErr,
          let pointer, length > 0
        else {
          fail("encoder-failed")
          return
        }
        paramSets.append((pointer, length))
        paramTotal += 4 + length
        if index == 0 && length >= 4 {
          codec = String(format: "avc1.%02X%02X%02X", pointer[1], pointer[2], pointer[3])
        }
      }
    } else {
      guard
        CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
          format, parameterSetIndex: 0,
          parameterSetPointerOut: nil, parameterSetSizeOut: nil, parameterSetCountOut: nil,
          nalUnitHeaderLengthOut: &lengthBytes) == noErr
      else { return }
    }
    guard lengthBytes == 4 else {
      fail("encoder-failed")
      return
    }
    let count = CMBlockBufferGetDataLength(block)
    guard count > 0, paramTotal + count <= Frame.maxBytes else {
      fail("encoder-failed")
      return
    }
    let dimensions = CMVideoFormatDescriptionGetDimensions(format)
    let ptsUs = CMTimeConvertScale(
      CMSampleBufferGetPresentationTimeStamp(sample), timescale: 1_000_000, method: .default
    ).value
    let header: Header? = publication.withLock { state in
      guard state.open, state.visible, !state.ended, state.generation == generation,
        key || state.credit.hasKey else {
        return nil
      }
      state.sequence += 1
      return Header(
        streamId: id, generation: generation, sequence: state.sequence,
        ptsUs: ptsUs, key: key, codec: codec,
        width: Int(dimensions.width), height: Int(dimensions.height))
    }
    guard let header else { return }
    guard let json = try? JSONEncoder().encode(header), json.count <= 16 * 1024 else {
      fail("encoder-failed")
      return
    }
    let recordLength = 4 + json.count + paramTotal + count
    guard recordLength <= Frame.maxBytes else {
      fail("encoder-failed")
      return
    }
    // Single allocation: IPC 4-byte length + envelope 4-byte JSON length + JSON + SPS/PPS + Annex-B payload.
    let avccOffset = 8 + json.count + paramTotal
    var framed = Data(count: 4 + recordLength)
    let copied = framed.withUnsafeMutableBytes { raw -> OSStatus in
      guard let base = raw.baseAddress else { return kCMBlockBufferBadLengthParameterErr }
      let ipcLen = UInt32(recordLength)
      base.storeBytes(of: UInt8(truncatingIfNeeded: ipcLen >> 24), toByteOffset: 0, as: UInt8.self)
      base.storeBytes(of: UInt8(truncatingIfNeeded: ipcLen >> 16), toByteOffset: 1, as: UInt8.self)
      base.storeBytes(of: UInt8(truncatingIfNeeded: ipcLen >> 8), toByteOffset: 2, as: UInt8.self)
      base.storeBytes(of: UInt8(truncatingIfNeeded: ipcLen), toByteOffset: 3, as: UInt8.self)
      let headerLen = UInt32(json.count)
      base.storeBytes(of: UInt8(truncatingIfNeeded: headerLen >> 24), toByteOffset: 4, as: UInt8.self)
      base.storeBytes(of: UInt8(truncatingIfNeeded: headerLen >> 16), toByteOffset: 5, as: UInt8.self)
      base.storeBytes(of: UInt8(truncatingIfNeeded: headerLen >> 8), toByteOffset: 6, as: UInt8.self)
      base.storeBytes(of: UInt8(truncatingIfNeeded: headerLen), toByteOffset: 7, as: UInt8.self)
      json.withUnsafeBytes { jsonRaw in
        if let jsonBase = jsonRaw.baseAddress, json.count > 0 {
          memcpy(base.advanced(by: 8), jsonBase, json.count)
        }
      }
      var cursor = 8 + json.count
      for (pointer, length) in paramSets {
        base.storeBytes(of: UInt8(0), toByteOffset: cursor, as: UInt8.self)
        base.storeBytes(of: UInt8(0), toByteOffset: cursor + 1, as: UInt8.self)
        base.storeBytes(of: UInt8(0), toByteOffset: cursor + 2, as: UInt8.self)
        base.storeBytes(of: UInt8(1), toByteOffset: cursor + 3, as: UInt8.self)
        cursor += 4
        memcpy(base.advanced(by: cursor), pointer, length)
        cursor += length
      }
      return CMBlockBufferCopyDataBytes(
        block, atOffset: 0, dataLength: count, destination: base.advanced(by: cursor))
    }
    guard copied == noErr else { return }
    guard Self.convertAvccToAnnexBInPlace(&framed, from: avccOffset) else {
      fail("encoder-failed")
      return
    }
    let reserved = publication.withLock { state in
      guard state.open, state.visible, !state.ended, state.generation == generation,
        key || state.credit.hasKey else { return false }
      return state.credit.reserve(sequence: header.sequence, bytes: recordLength, now: uptime())
    }
    guard reserved else { return }
    guard let output = output.current,
      output.sendFramedMedia(
        framed,
        allowed: { [weak self] in self?.canDeliver(generation: generation) == true })
    else {
      publication.withLock { if $0.generation == generation { $0.credit.lost(header.sequence) } }
      return
    }
    sent = true
    publication.withLock { state in
      diagnostic("encoded-sent", state)
      guard key, state.open, state.generation == generation, !state.credit.hasKey else {
        return
      }
      state.credit.publishedKey()
      onState(MacVideoState(streamId: id, state: "live", reason: nil,
        generation: generation, width: header.width, height: header.height))
    }
  }

  /// Overwrites 4-byte big-endian AVCC NAL lengths inside `buffer[startOffset...]` with Annex-B
  /// start codes (`00 00 00 01`) in place. Returns `false` if any NAL length is zero, exceeds the
  /// remaining bytes, or leaves trailing unconsumed bytes.
  static func convertAvccToAnnexBInPlace(_ buffer: inout Data, from startOffset: Int = 0) -> Bool {
    let end = buffer.count
    guard startOffset >= 0, startOffset < end else { return false }
    return buffer.withUnsafeMutableBytes { raw in
      let bytes = raw.bindMemory(to: UInt8.self)
      var offset = startOffset
      while offset + 4 <= end {
        let length =
          (Int(bytes[offset]) << 24)
          | (Int(bytes[offset + 1]) << 16)
          | (Int(bytes[offset + 2]) << 8)
          | Int(bytes[offset + 3])
        guard length > 0, length <= end - (offset + 4) else { return false }
        bytes[offset] = 0
        bytes[offset + 1] = 0
        bytes[offset + 2] = 0
        bytes[offset + 3] = 1
        offset += 4 + length
      }
      return offset == end
    }
  }

  func suppress(reason: String) {
    publication.withLock { state in
      guard !state.ended, state.protection != reason else { return }
      let withheld = state.generation
      retirePublication(&state)
      state.protection = reason
      onState(MacVideoState(streamId: id, state: "protected", reason: reason,
        generation: withheld, width: 0, height: 0))
    }
  }

  func fail(_ reason: String) { stop(reason: reason, failed: true) }

  func stop(reason: String = "sharing-stopped", failed: Bool = false) {
    let final: MacVideoState? = publication.withLock { state in
      guard !state.ended else { return nil }
      state.ended = true
      state.open = false
      sampleFence.retire()
      state.samples.clear()
      state.posterDue = nil
      state.posterRecord = nil
      state.refineDue = nil
      state.awaitingResizeFrom = nil
      state.awaitingResizeDeadline = 0
      state.credit.reset()
      return MacVideoState(
        streamId: id, state: failed ? "failed" : "stopped", reason: reason,
        generation: state.generation, width: 0, height: 0)
    }
    guard let final else { return }
    onState(final)
    output.withLock {
      $0?.close()
      $0 = nil
    }
    queue.async { [self] in
      drainEncoder()
      resources.withLock { $0.encoderStopped = true }
    }
    settleCapture()
  }

  /// Both warming and stopping fence publication synchronously. Serialize OS
  /// teardown with a late start or resume, retaining the slot until it settles.
  private func settleCapture() {
    guard let capture = resources.withLock({ $0.stream }) else { return }
    let (ended, visible) = publication.withLock { ($0.ended, $0.visible) }
    guard ended || !visible, resources.withLock({ state in
      // A quick rejoin may already have replaced this capture.
      guard state.stream === capture, state.startComplete, !state.stopping, !state.updating
      else { return false }
      if ended { state.stopping = true }
      else { state.updating = true }
      return true
    }) else { return }
    operations.enqueue { [self] in
      let stopped = await stopCapture(capture)
      if !ended {
        resources.withLock { $0.updating = false }
        if !stopped { fail("capture-failed") }
        if self.ended { settleCapture() }
      }
    }
  }

  private func stopCapture(_ capture: SCStream) async -> Bool {
    guard resources.withLock({ state in
      guard state.stream === capture else { return false }
      state.stoppingStream = true
      return true
    }) else { return true }
    defer { resources.withLock { $0.stoppingStream = false } }
    do {
      try await capture.stopCapture()
      try? capture.removeStreamOutput(self, type: .screen)
      resources.withLock {
        if $0.stream === capture {
          $0.stream = nil
          $0.streamTemplate = nil
          $0.streamUpdater = nil
          $0.streamFps = 0
          $0.streamToken &+= 1
        }
      }
      return true
    } catch {
      // The delegate can independently confirm stop. An error alone is no
      // evidence of settlement, so retain the resource and its capacity slot.
      let stopped = resources.withLock { $0.stream !== capture }
      if !stopped {
        let nativeError = error as NSError
        Log.observe.error("Window video stop unconfirmed: stream=\(self.id, privacy: .public) domain=\(nativeError.domain, privacy: .public) code=\(nativeError.code, privacy: .public)")
      }
      return stopped
    }
  }

  func stream(_ stream: SCStream, didStopWithError error: Error) {
    let unexpected = resources.withLock { state in
      guard state.stream === stream else { return false }
      state.stream = nil
      state.streamTemplate = nil
      state.streamUpdater = nil
      state.streamFps = 0
      state.streamToken &+= 1
      return !state.stopping && !state.stoppingStream
    }
    guard unexpected else { return }
    let nativeError = error as NSError
    Log.observe.error("Window video stream stopped: stream=\(self.id, privacy: .public) domain=\(nativeError.domain, privacy: .public) code=\(nativeError.code, privacy: .public)")
    if checkAvailability() { fail("sharing-stopped") }
  }
}

struct MacVideoResolved {
  let binding: MacVideoBinding
  let allowed: @Sendable () -> Bool
}

/// Bounds for one window-video request, by whether the control connection
/// negotiated the profile and whether this start carries it.
enum MacVideoRegistryLimits {
  static func validCap(_ cap: Int?) -> Bool {
    cap.map { (MacVideoRate.minBitrate...MacVideoRate.maxBitrate).contains($0) } ?? true
  }

  static func valid(_ params: MacWindowVideoRegistry.StartParams, videoProfile: Int?) -> Bool {
    switch params.rate {
    case .legacy:
      return (1...MacVideoLimits.legacyMaxFps).contains(params.maxFps)
    case .negotiated(let cap):
      return videoProfile == 1 && (1...MacVideoLimits.maxFps).contains(params.maxFps) && validCap(cap)
    }
  }
}

/// Control-plane ownership stays on the helper's main actor. The admission
/// lane holds at most one unsettled OS start across all watched windows.
@MainActor
final class MacWindowVideoRegistry {
  final class Entry {
    let producer: any MacVideoProducing
    let control: IPCConnection
    let token = UUID().uuidString
    let valid: Locked<[@Sendable () -> Bool]>
    var sources: [MacVideoSource]
    var revision = 0
    var deadline: TimeInterval?
    let updates = SerialTaskChain()
    var warmUntil: TimeInterval?
    var warmOrder: TimeInterval = 0
    var updating = false
    var startupSettled = false
    var maxLongSide: Int
    let maxFps: Int
    let negotiated: Bool

    init(
      id: String, resolved: MacVideoResolved, sources: [MacVideoSource], control: IPCConnection,
      maxLongSide: Int, maxFps: Int, rate: MacVideoRate.Mode, deadline: TimeInterval,
      makeProducer: ProducerFactory
    ) {
      self.deadline = deadline
      self.sources = sources
      self.control = control
      self.maxLongSide = maxLongSide
      self.maxFps = maxFps
      negotiated = rate != .legacy
      let valid = Locked<[@Sendable () -> Bool]>([])
      self.valid = valid
      producer = makeProducer(
        id, resolved.binding,
        { !control.closedFlag && valid.withLock { $0.contains { $0() } } },
        { state in
          control.send(event: EventEnvelope(event: "display.state", params: state))
        })
      producer.setDiagnosticHandler { diagnostic in
        control.send(event: EventEnvelope(event: "display.diagnostic", params: diagnostic))
      }
      producer.configureRate(maxFps: maxFps, mode: rate)
    }
  }
  typealias ProducerFactory = (
    String, MacVideoBinding, @escaping @Sendable () -> Bool,
    @escaping @Sendable (MacVideoState) -> Void
  ) -> any MacVideoProducing
  private let makeProducer: ProducerFactory
  // Each cause has its own lifetime. Display wake cannot undo a user switch.
  struct PowerState {
    private var sleeping = false
    private var screenOff: Bool
    private var sessionInactive = false

    init(screenOff: Bool = false) {
      self.screenOff = screenOff
    }

    mutating func apply(_ name: Notification.Name) {
      switch name {
      case NSWorkspace.willSleepNotification: sleeping = true
      case NSWorkspace.didWakeNotification: sleeping = false
      case NSWorkspace.screensDidSleepNotification: screenOff = true
      case NSWorkspace.screensDidWakeNotification: screenOff = false
      case NSWorkspace.sessionDidResignActiveNotification: sessionInactive = true
      case NSWorkspace.sessionDidBecomeActiveNotification: sessionInactive = false
      default: break
      }
    }

    var protection: String? {
      if sleeping || sessionInactive { return "locked-screen" }
      return screenOff ? "screen-off" : nil
    }
  }
  private let power: Locked<PowerState>
  private var bindings: [String: MacVideoBinding] = [:]
  private var streams: [String: Entry] = [:]
  private var attachments: [Int: Entry] = [:]
  private var tokens: [String: Entry] = [:]
  private let starts = SerialTaskChain()
  private let retainBinding: (CaptureTarget) -> Bool
  private let resolve: (MacVideoSource, IPCConnection, String?) throws -> MacVideoResolved

  init(
    initialScreenOff: Bool = false,
    makeProducer: ProducerFactory? = nil,
    retainBinding: @escaping (CaptureTarget) -> Bool = { _ in true },
    resolve: @escaping (MacVideoSource, IPCConnection, String?) throws -> MacVideoResolved
  ) {
    let operations = starts
    let power = Locked(PowerState(screenOff: initialScreenOff))
    self.power = power
    self.makeProducer =
      makeProducer ?? { id, binding, authority, onState in
        MacWindowVideoProducer(
          id: id, binding: binding, operations: operations, authority: authority,
          systemProtection: { power.current.protection ?? MacWindowVideoProducer.screenProtection() },
          onState: onState)
      }
    self.retainBinding = retainBinding
    self.resolve = resolve
  }

  func register(_ window: OwnerViewWindow.Binding) -> MacVideoBinding {
    pruneBindings()
    if let current = bindings.values.first(where: { $0.matches(window.target) && $0.unavailable != "window-closed" }) { return current }
    let binding = MacVideoBinding(window)
    bindings[binding.id] = binding
    return binding
  }

  private func pruneBindings() {
    let retained = Set(streams.values.map { $0.producer.binding.id })
    bindings = bindings.filter {
      retained.contains($0.key)
        || (retainBinding($0.value.target) && $0.value.window.unavailableReason != "window-closed")
    }
  }

  /// The app a person's picture request was for, once it succeeded: the
  /// overlay clears that app's connection notice and no other.
  func app(of envelope: RequestEnvelope, connection: IPCConnection) -> AppIdentity? {
    switch envelope.method {
    case "display.start":
      let params = try? envelope.decodeParams(StartParams.self, method: envelope.method)
      return params.flatMap { bindings[$0.target.bindingId] }?.target.app
    case "display.attach":
      return attachments[connection.id]?.producer.binding.target.app
    case "display.demand":
      let params = try? envelope.decodeParams(DemandParams.self, method: envelope.method)
      return params.flatMap { streams[$0.streamId] }?.producer.binding.target.app
    default:
      return nil
    }
  }

  func binding(for target: CaptureTarget) -> MacVideoBinding? {
    bindings.values.first { $0.matches(target) && $0.unavailable != "window-closed" }
  }

  struct ResolveParams: Decodable {
    let source: MacVideoSource
    let ownerInputVersion: Int?
    let expectedWindowId: String?
  }
  struct ResolveResult: Encodable { let target: MacVideoTarget; let windowId: String }
  struct StartParams: Decodable {
    let streamId: String
    let target: MacVideoTarget
    let sources: [MacVideoSource]
    let maxLongSide: Int
    let maxFps: Int
    /// A Host that confirmed the profile always sends `maxBitrate`, null while
    /// uncapped; its absence is a legacy start.
    let rate: MacVideoRate.Mode

    private enum CodingKeys: String, CodingKey {
      case streamId, target, sources, maxLongSide, maxFps, maxBitrate
    }

    init(from decoder: any Decoder) throws {
      let container = try decoder.container(keyedBy: CodingKeys.self)
      streamId = try container.decode(String.self, forKey: .streamId)
      target = try container.decode(MacVideoTarget.self, forKey: .target)
      sources = try container.decode([MacVideoSource].self, forKey: .sources)
      maxLongSide = try container.decode(Int.self, forKey: .maxLongSide)
      maxFps = try container.decode(Int.self, forKey: .maxFps)
      rate = container.contains(.maxBitrate)
        ? .negotiated(cap: try container.decodeIfPresent(Int.self, forKey: .maxBitrate)) : .legacy
    }
  }
  struct StartResult: Encodable { let attachmentToken: String }
  struct WarmDemand: Decodable {
    let sources: [MacVideoSource]
    let durationMs: Int
  }
  struct DemandParams: Decodable {
    let streamId: String
    let revision: Int
    let sources: [MacVideoSource]
    let warm: WarmDemand?
    let maxLongSide: Int?
    /// Absent: unchanged. Present: the viewer cap, null when uncapped.
    let maxBitrate: Int??

    private enum CodingKeys: String, CodingKey {
      case streamId, revision, sources, warm, maxLongSide, maxBitrate
    }

    init(from decoder: any Decoder) throws {
      let container = try decoder.container(keyedBy: CodingKeys.self)
      streamId = try container.decode(String.self, forKey: .streamId)
      revision = try container.decode(Int.self, forKey: .revision)
      sources = try container.decode([MacVideoSource].self, forKey: .sources)
      warm = try container.decodeIfPresent(WarmDemand.self, forKey: .warm)
      maxLongSide = try container.decodeIfPresent(Int.self, forKey: .maxLongSide)
      maxBitrate = container.contains(.maxBitrate)
        ? .some(try container.decodeIfPresent(Int.self, forKey: .maxBitrate)) : .none
    }

    /// Validated against the stream's negotiated mode.
    func linkCap(negotiated: Bool) throws -> Int?? {
      guard case .some(let cap) = maxBitrate else { return .none }
      guard negotiated, MacVideoRegistryLimits.validCap(cap) else {
        throw HelperError(.failed, "Invalid video bitrate.")
      }
      return .some(cap)
    }
  }
  struct StreamParams: Decodable { let streamId: String }
  struct AttachParams: Decodable { let token: String }
  struct Ack: Decodable {
    let type: String
    let sequence: Int
  }
  struct SourceEvent: Encodable {
    let streamId: String
    let source: MacVideoSource
    let reason: String
  }

  private final class Pending {
    let params: StartParams
    let control: IPCConnection
    let deadline: TimeInterval
    let continuation: CheckedContinuation<StartResult, Error>
    var sources: [MacVideoSource]
    var maxLongSide: Int
    var rate: MacVideoRate.Mode
    var revision = 0
    init(_ params: StartParams, _ control: IPCConnection, _ deadline: TimeInterval,
         _ continuation: CheckedContinuation<StartResult, Error>) {
      self.params = params
      self.control = control
      self.deadline = deadline
      self.continuation = continuation
      sources = params.sources
      maxLongSide = params.maxLongSide
      rate = params.rate
    }
  }
  private var pending: Pending?

  private func validate(_ params: StartParams, sources: [MacVideoSource],
                        connection: IPCConnection) throws -> [MacVideoResolved] {
    guard power.current.protection == nil, !connection.closedFlag else {
      throw HelperError(.noSession, "Window sharing authority ended.")
    }
    let resolved = try sources.map { try resolve($0, connection, nil) }
    guard !resolved.isEmpty,
      resolved.allSatisfy({ $0.binding.id == params.target.bindingId && $0.allowed()
        && $0.binding.unavailable == nil })
    else { throw HelperError(.noSession, "The demanded sources no longer name that exact window.") }
    return resolved
  }

  func start(_ envelope: RequestEnvelope, connection: IPCConnection, budget: WorkBudget)
    async throws -> StartResult {
    let params = try envelope.decodeParams(StartParams.self, method: envelope.method)
    guard params.target.kind == "mac-window",
      (320...MacVideoLimits.maxLongSide).contains(params.maxLongSide),
      MacVideoRegistryLimits.valid(params, videoProfile: connection.negotiatedVideoProfile),
      !params.sources.isEmpty,
      params.sources.count <= 8, params.streamId.hasPrefix("dsp_"),
      UUID(uuidString: String(params.streamId.dropFirst(4))) != nil
    else { throw HelperError(.failed, "That window-video request is invalid.") }
    let deadline = ProcessInfo.processInfo.systemUptime
      + min(MacVideoLimits.startupSeconds, max(0, budget.remaining()))
    _ = try validate(params, sources: params.sources, connection: connection)
    guard pending == nil, streams[params.streamId] == nil,
      !streams.values.contains(where: {
        $0.producer.binding.id == params.target.bindingId
          && !$0.producer.ended
      })
    else { throw HelperError(.busy, "This window already has an active or pending video producer.") }
    guard deadline > ProcessInfo.processInfo.systemUptime else {
      timeout(params.streamId, connection)
      throw WorkBudget.requestExpired
    }
    let occupied = streams.values.filter { !$0.producer.resourcesSettled }.count
    let retiringBinding = streams.values.contains {
      $0.producer.binding.id == params.target.bindingId
        && $0.producer.ended && !$0.producer.resourcesSettled
    }
    if occupied >= MacVideoLimits.maxWindows && !retiringBinding {
      guard let warm = streams.values.filter({ $0.warmUntil != nil && !$0.producer.resourcesSettled })
        .min(by: { $0.warmOrder < $1.warmOrder })
      else { throw HelperError(.busy, "Two windows are already visible.") }
      // Publication ends once; the physical slot remains occupied until OS cleanup settles.
      warm.producer.stop(reason: "capacity", failed: false)
    }
    return try await withCheckedThrowingContinuation { continuation in
      pending = Pending(params, connection, deadline, continuation)
      admitPending()
    }
  }

  private func timeout(_ id: String, _ connection: IPCConnection) {
    connection.send(event: EventEnvelope(event: "display.state", params: MacVideoState(
      streamId: id, state: "failed", reason: "capture-timeout", generation: 0, width: 0, height: 0)))
  }

  private func cancelPending(_ error: Error) {
    guard let current = pending else { return }
    pending = nil
    current.continuation.resume(throwing: error)
  }

  private func admitPending() {
    guard let current = pending else { return }
    if ProcessInfo.processInfo.systemUptime >= current.deadline {
      timeout(current.params.streamId, current.control)
      cancelPending(WorkBudget.requestExpired)
      return
    }
    let resolved: [MacVideoResolved]
    do { resolved = try validate(current.params, sources: current.sources, connection: current.control) }
    catch { cancelPending(error); return }
    guard streams.values.filter({ !$0.producer.resourcesSettled }).count < MacVideoLimits.maxWindows,
      !streams.values.contains(where: {
        $0.producer.binding.id == current.params.target.bindingId && !$0.producer.resourcesSettled
      }),
      let first = resolved.first else { return }
    pending = nil
    let entry = Entry(
      id: current.params.streamId, resolved: first, sources: current.sources,
      control: current.control, maxLongSide: current.maxLongSide, maxFps: current.params.maxFps,
      rate: current.rate, deadline: current.deadline, makeProducer: makeProducer)
    entry.revision = current.revision
    entry.valid.withLock { $0 = resolved.map(\.allowed) }
    streams[current.params.streamId] = entry
    tokens[entry.token] = entry
    let producer = entry.producer
    let registry = self
    let size = current.maxLongSide
    let fps = current.params.maxFps
    starts.enqueue {
      // Control and authority can end while another native start occupies the lane.
      guard await registry.authorizeStart(producer.id) else { return }
      await producer.start(maxLongSide: size, maxFps: fps)
      await registry.settled(producer.id, maxLongSide: size)
    }
    current.continuation.resume(returning: StartResult(attachmentToken: entry.token))
  }

  private func authorizeStart(_ id: String) -> Bool {
    guard let entry = streams[id] else { return false }
    reconcile(entry)
    if let deadline = entry.deadline, ProcessInfo.processInfo.systemUptime >= deadline {
      entry.producer.fail("capture-timeout")
    }
    // A stopped producer must still settle its unstarted resource bookkeeping.
    return true
  }

  func perform(_ envelope: RequestEnvelope, connection: IPCConnection) throws -> any Encodable {
    switch envelope.method {
    case "display.resolve":
      let params = try envelope.decodeParams(ResolveParams.self, method: envelope.method)
      if let expected = params.expectedWindowId {
        guard params.source.kind == "task-session",
          expected.range(of: #"^win_[0-9a-f-]{36}$"#, options: .regularExpression) != nil
        else { throw HelperError(.failed, "An expected window requires a task session and a window ID.") }
      }
      let resolved = try resolve(params.source, connection, params.expectedWindowId)
      guard resolved.allowed(), resolved.binding.unavailable == nil else {
        throw HelperError(.noSession, "That window is no longer available.")
      }
      return ResolveResult(
        target: MacVideoTarget(kind: "mac-window", bindingId: resolved.binding.id,
          editingVersion: params.ownerInputVersion == 2 && connection.negotiatedOwnerInputVersion == 2 ? 1 : nil),
        windowId: resolved.binding.target.publicWindowId)
    case "display.demand":
      let params = try envelope.decodeParams(DemandParams.self, method: envelope.method)
      if let current = pending, current.params.streamId == params.streamId,
        current.control === connection {
        guard params.revision > current.revision, params.sources.count <= 8 else { return Wire.EmptyResult() }
        let cap = try params.linkCap(negotiated: current.rate != .legacy)
        if let size = params.maxLongSide {
          guard (320...MacVideoLimits.maxLongSide).contains(size) else {
            throw HelperError(.failed, "Invalid video size.")
          }
          current.maxLongSide = size
        }
        if case .some(let cap) = cap { current.rate = .negotiated(cap: cap) }
        current.sources = params.sources
        current.revision = params.revision
        admitPending()
        return Wire.EmptyResult()
      }
      let entry = try require(params.streamId, connection)
      guard params.revision > entry.revision, params.sources.count <= 8 else {
        return Wire.EmptyResult()
      }
      let cap = try params.linkCap(negotiated: entry.negotiated)
      entry.revision = params.revision
      // A bitrate change is live; it never restarts capture.
      if case .some(let cap) = cap { entry.producer.setLinkCap(cap) }
      if params.sources.isEmpty, let warm = params.warm {
        guard (1...MacVideoLimits.warmMs).contains(warm.durationMs), !warm.sources.isEmpty,
          warm.sources.count <= 8
        else {
          throw HelperError(.failed, "Invalid warm retention.")
        }
        // Warming can retain only authorities already admitted to this producer.
        guard warm.sources.allSatisfy({ entry.sources.contains($0) }) else {
          throw HelperError(.noSession, "Warm retention cannot create authority.")
        }
        entry.deadline = nil
        entry.sources = warm.sources
        let now = ProcessInfo.processInfo.systemUptime
        let until = now + Double(warm.durationMs) / 1_000
        if let current = entry.warmUntil { entry.warmUntil = min(current, until) }
        else {
          entry.warmUntil = until
          entry.warmOrder = now
        }
        entry.producer.setVisible(false)
        let warmEntries = streams.values.filter { $0.warmUntil != nil && !$0.producer.ended }.sorted
        { $0.warmOrder < $1.warmOrder }
        for old in warmEntries.prefix(max(0, warmEntries.count - MacVideoLimits.maxWarmWindows)) {
          old.producer.stop(reason: "capacity", failed: false)
        }
      } else {
        entry.warmUntil = nil
        entry.sources = params.sources
        entry.producer.setVisible(!params.sources.isEmpty)
        if params.sources.isEmpty {
          entry.producer.stop()
        }
      }
      if let size = params.maxLongSide, size != entry.maxLongSide {
        guard (320...MacVideoLimits.maxLongSide).contains(size) else {
          throw HelperError(.failed, "Invalid video size.")
        }
        entry.maxLongSide = size
        entry.producer.resize(maxLongSide: size)
      }
      reconcile(entry)
      return Wire.EmptyResult()
    case "display.refresh":
      let params = try envelope.decodeParams(StreamParams.self, method: envelope.method)
      try require(params.streamId, connection).producer.refresh()
      return Wire.EmptyResult()
    case "display.attach":
      let params = try envelope.decodeParams(AttachParams.self, method: envelope.method)
      guard let entry = tokens.removeValue(forKey: params.token), !entry.control.closedFlag,
        !entry.producer.ended
      else { throw HelperError(.noSession, "That one-use video attachment has ended.") }
      try entry.producer.attach(connection)
      attachments[connection.id] = entry
      let producer = entry.producer
      let ackDecoder = JSONDecoder()
      connection.receiveMedia { frame in
        guard let ack = try? ackDecoder.decode(Ack.self, from: frame), ack.type == "display.ack"
        else {
          connection.close()
          return
        }
        producer.acknowledge(ack.sequence)
      }
      return Wire.EmptyResult()
    default: throw HelperError(.unsupported, "That video operation is unsupported.")
    }
  }

  func stop(_ envelope: RequestEnvelope, connection: IPCConnection, budget: WorkBudget)
    async throws -> Wire.EmptyResult
  {
    let params = try envelope.decodeParams(StreamParams.self, method: envelope.method)
    if let current = pending, current.params.streamId == params.streamId {
      guard current.control === connection else {
        throw HelperError(.noSession, "That video producer has ended.")
      }
      cancelPending(HelperError(.noSession, "That pending video was stopped."))
    }
    guard let entry = streams[params.streamId] else { return Wire.EmptyResult() }
    guard entry.control === connection else {
      throw HelperError(.noSession, "That video producer has ended.")
    }
    entry.producer.stop()
    let clock = ContinuousClock()
    let deadline = clock.now + .seconds(min(MacVideoLimits.stopSeconds, max(0, budget.remaining())))
    while !entry.producer.resourcesSettled {
      guard !Task.isCancelled, clock.now < deadline else {
        throw HelperError(.outcomeUnknown, "Could not confirm that the window capture stopped.")
      }
      try? await clock.sleep(until: min(deadline, clock.now + .milliseconds(50)))
    }
    return Wire.EmptyResult()
  }

  func acknowledge(connection: IPCConnection, frame: Data) -> Bool {
    guard let entry = attachments[connection.id] else { return false }
    guard let ack = try? JSONDecoder().decode(Ack.self, from: frame), ack.type == "display.ack"
    else {
      connection.close()
      return true
    }
    entry.producer.acknowledge(ack.sequence)
    return true
  }

  func attachmentReady(_ connection: IPCConnection) {
    attachments[connection.id]?.producer.refresh()
  }

  /// Media sockets attached to streams owned by `control`.
  func attachedMediaConnectionIDs(for control: IPCConnection) -> [Int] {
    attachments.compactMap { id, entry in entry.control === control ? id : nil }
  }

  private func require(_ id: String, _ connection: IPCConnection) throws -> Entry {
    guard let entry = streams[id], entry.control === connection, !entry.producer.ended else {
      throw HelperError(.noSession, "That video producer has ended.")
    }
    return entry
  }

  func ownerInputTarget(streamID: String, source: MacVideoSource, connection: IPCConnection)
    throws -> (MacVideoBinding, any MacVideoProducing) {
    let entry = try require(streamID, connection)
    guard source.kind == "owner-view", entry.warmUntil == nil, entry.sources.contains(source) else {
      throw HelperError(.noSession, "That owner source is not visible on this stream.")
    }
    let resolved = try resolve(source, connection, nil)
    guard resolved.allowed(), resolved.binding.id == entry.producer.binding.id
    else { throw HelperError(.noSession, "That picture is not current.") }
    // Mid-retirement there is no current mapping; input for the old picture is stale.
    guard entry.producer.inputMap != nil else { throw MacOwnerInput.Refusal("stale") }
    return (resolved.binding, entry.producer)
  }

  private func reconcile(_ entry: Entry) {
    var live: [MacVideoSource] = []
    var allowed: [@Sendable () -> Bool] = []
    for source in entry.sources {
      let current = try? resolve(source, entry.control, nil)
      if let current, current.allowed(), current.binding.id == entry.producer.binding.id {
        live.append(source)
        allowed.append(current.allowed)
      } else {
        let moved = current != nil && current?.binding.id != entry.producer.binding.id
        entry.control.send(
          event: EventEnvelope(
            event: moved ? "display.source-changed" : "display.source-ended",
            params: SourceEvent(
              streamId: entry.producer.id, source: source,
              reason: source.kind == "task-session" ? "session-ended" : "owner-ended")))
      }
    }
    entry.sources = live
    entry.valid.withLock { $0 = allowed }
    if live.isEmpty { entry.producer.stop(reason: "owner-ended", failed: false) }
  }

  func tick() {
    for entry in streams.values {
      reconcile(entry)
      entry.producer.checkLifecycle()
      if let until = entry.warmUntil, ProcessInfo.processInfo.systemUptime >= until {
        entry.producer.stop(reason: "capacity", failed: false)
      }
      if entry.warmUntil != nil || entry.producer.hasFrame || entry.producer.protected { entry.deadline = nil }
      else if entry.deadline == nil {
        entry.deadline = ProcessInfo.processInfo.systemUptime + MacVideoLimits.startupSeconds
      }
      if entry.warmUntil == nil, entry.startupSettled, !entry.updating, !entry.sources.isEmpty,
        power.current.protection == nil, entry.producer.needsResume, entry.producer.canResume
      {
        entry.updating = true
        let producer = entry.producer
        let longSide = entry.maxLongSide
        let fps = entry.maxFps
        let registry = self
        entry.updates.enqueue {
          await producer.resume(maxLongSide: longSide, maxFps: fps)
          await registry.updated(producer.id, maxLongSide: longSide)
        }
      }
      if entry.warmUntil == nil, !entry.producer.hasFrame, let deadline = entry.deadline,
        ProcessInfo.processInfo.systemUptime >= deadline
      {
        entry.producer.fail("capture-timeout")
      }
    }
    streams = streams.filter { !$0.value.producer.ended || !$0.value.producer.resourcesSettled }
    attachments = attachments.filter { !$0.value.producer.resourcesSettled }
    tokens = tokens.filter { !$0.value.producer.ended }
    admitPending()
    pruneBindings()
  }

  private func updated(_ id: String, maxLongSide: Int) {
    guard let entry = streams[id] else { return }
    entry.updating = false
    if entry.maxLongSide != maxLongSide, !entry.producer.ended {
      entry.producer.resize(maxLongSide: entry.maxLongSide)
    }
  }

  private func settled(_ id: String, maxLongSide: Int) {
    guard let entry = streams[id] else { return }
    entry.startupSettled = true
    if entry.maxLongSide != maxLongSide, !entry.producer.ended {
      entry.producer.resize(maxLongSide: entry.maxLongSide)
    }
  }

  func workspaceChanged(_ name: Notification.Name) {
    power.withLock { $0.apply(name) }
    guard let reason = power.current.protection else { return }
    cancelPending(HelperError(.noSession, "This Mac is locked or asleep."))
    for entry in streams.values { entry.producer.suppress(reason: reason) }
  }

  func disconnected(_ connection: IPCConnection) {
    if pending?.control === connection { cancelPending(HelperError(.noSession, "Connection ended.")) }
    if let entry = attachments.removeValue(forKey: connection.id) {
      entry.producer.fail("data-socket-failed")
    }
    for entry in streams.values where entry.control === connection { entry.producer.stop() }
  }

  func close() {
    cancelPending(HelperError(.noSession, "Window sharing stopped."))
    for entry in streams.values { entry.producer.stop() }
    tokens.removeAll()
  }
}
