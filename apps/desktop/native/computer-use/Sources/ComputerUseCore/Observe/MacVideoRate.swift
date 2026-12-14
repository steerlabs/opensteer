import Foundation

/// What one window encoder spends and how often it submits a frame.
///
/// Low-latency rate control keeps each frame sharp by skipping frames when bits
/// are short, so a scarce budget is better spent on fewer, evenly spaced frames
/// than on frames the encoder would drop unevenly. The budget is the least of a
/// size-based ceiling, the Host's cap for its slowest visible viewer and this
/// Mac's own estimate of its link to the Host.
struct MacVideoRate: Equatable {
  enum Mode: Equatable {
    /// A Host without the negotiated profile: the original encoder, unchanged.
    case legacy
    /// The Host's cap for its slowest visible viewer; nil while uncapped.
    case negotiated(cap: Int?)
  }

  struct Plan: Equatable {
    let bitrate: Int
    let fps: Int
  }

  static let minBitrate = 150_000
  static let maxBitrate = 20_000_000
  /// Synced with `MEDIA_UNPROVEN_CEILING_BPS` in `packages/media/src/rate.ts`
  /// so up to 3024x1964 Retina Mac windows sustain 60 fps on gigabit LAN before saturation proof.
  static let unprovenCeiling = 18_000_000
  static let legacyBitrate = 2_500_000
  static let ceilingBitsPerPixel = 0.15
  /// The Host's `legibleLongSide` shrinks display pictures to keep this at the slowest cadence.
  static let cadenceBitsPerPixel = 0.05
  static let cadences = [60, 30, 20, 15, 10]

  let maxFps: Int
  private(set) var mode: Mode
  private(set) var uplink = MacVideoUplink()

  init(maxFps: Int, mode: Mode) {
    self.maxFps = maxFps
    self.mode = mode
  }

  /// A legacy start never accepts a cap later.
  mutating func setLinkCap(_ cap: Int?) {
    guard case .negotiated = mode else { return }
    mode = .negotiated(cap: cap)
  }

  /// The uncapped full-quality bitrate target for this picture size and frame rate.
  func targetCeiling(width: Int, height: Int) -> Int {
    guard case .negotiated = mode else { return Self.legacyBitrate }
    let sized = Int(Double(max(1, width * height)) * Double(maxFps) * Self.ceilingBitsPerPixel)
    return max(Self.minBitrate, min(max(sized, 1_500_000), Self.maxBitrate))
  }

  /// True when either the viewer's link cap or this Mac's uplink estimate constrains
  /// a negotiated encoder below its full-quality bitrate target for this raster size.
  func isConstrained(width: Int, height: Int) -> Bool {
    guard case .negotiated = mode else { return false }
    return plan(width: width, height: height).bitrate < targetCeiling(width: width, height: height)
  }

  /// The budget before this Mac's own link estimate.
  func ceiling(width: Int, height: Int) -> Int {
    guard case .negotiated(let cap) = mode else { return Self.legacyBitrate }
    return max(Self.minBitrate, min(targetCeiling(width: width, height: height), cap ?? Self.maxBitrate))
  }

  func plan(width: Int, height: Int) -> Plan {
    guard mode != .legacy else { return Plan(bitrate: Self.legacyBitrate, fps: maxFps) }
    let bitrate = min(ceiling(width: width, height: height), uplink.estimate ?? .max)
    let pixels = Double(max(1, width * height))
    let fps = Self.cadences.first {
      $0 <= maxFps && Double(bitrate) / (pixels * Double($0)) >= Self.cadenceBitsPerPixel
    } ?? min(maxFps, Self.cadences.last!)
    return Plan(bitrate: bitrate, fps: fps)
  }

  /// One Host acknowledgement of this producer's media, `delay` after sending.
  /// Returns whether the plan may have changed.
  mutating func acknowledged(delay: TimeInterval, now: TimeInterval, width: Int, height: Int) -> Bool {
    guard mode != .legacy else { return false }
    return uplink.acknowledged(delay: delay, now: now, ceiling: ceiling(width: width, height: height))
  }
}

/// This Mac's estimate of its own link to the Host. Loopback never queues; an
/// enrolled Mac reaching a remote Host over a slow uplink does. Only sustained
/// delay beyond the path's own round trip is queueing, so a distant fast Host
/// or a single late ACK burst keeps its budget: a quarter less on confirmed
/// queueing, a quarter more every two seconds of clear flow, and no estimate
/// once back at the ceiling.
struct MacVideoUplink: Equatable {
  struct QueueObservation: Equatable {
    let observedAt: TimeInterval
    let since: TimeInterval
  }

  static let queueing: TimeInterval = 0.25
  static let clearThreshold: TimeInterval = 0.04
  static let reduceInterval: TimeInterval = 1
  static let recoverAfter: TimeInterval = 2
  static let baselineWindow: TimeInterval = 10

  private(set) var estimate: Int?
  private var reducedAt = -TimeInterval.infinity
  private var healthySince: TimeInterval?
  private var queue: QueueObservation?
  /// Recent acknowledgement delays; their least is the path's round trip.
  private var delays: [(at: TimeInterval, delay: TimeInterval)] = []

  static func == (a: Self, b: Self) -> Bool {
    a.estimate == b.estimate &&
      a.reducedAt == b.reducedAt &&
      a.healthySince == b.healthySince &&
      a.queue == b.queue
  }

  /// Returns whether the estimate changed.
  mutating func acknowledged(delay: TimeInterval, now: TimeInterval, ceiling: Int) -> Bool {
    delays.removeAll { now - $0.at > Self.baselineWindow }
    let previous = delays.last
    delays.append((now, delay))
    let baseline = delays.map(\.delay).min() ?? delay
    let excess = delay - baseline
    if excess >= Self.queueing {
      healthySince = nil
      let confirmWindow = max(0.4, 2 * baseline)
      if previous == nil || (now - delay - previous!.at) > confirmWindow {
        queue = nil
      }
      queue = QueueObservation(
        observedAt: queue?.observedAt ?? now,
        since: min(queue?.since ?? now, now - excess)
      )
      guard
        let currentQueue = queue,
        now - delay > currentQueue.observedAt,
        now - currentQueue.since >= confirmWindow,
        now - reducedAt >= Self.reduceInterval
      else {
        return false
      }
      reducedAt = now
      let next = max(MacVideoRate.minBitrate, Int(Double(min(ceiling, estimate ?? .max)) * 0.75))
      defer { estimate = next }
      return next != estimate
    }
    queue = nil
    guard let value = estimate else { return false }
    if excess >= Self.clearThreshold {
      healthySince = nil
      return false
    }
    guard let since = healthySince else {
      healthySince = now
      return false
    }
    guard now - since >= Self.recoverAfter else { return false }
    healthySince = now
    let next = Int(Double(value) * 1.25)
    estimate = next >= ceiling ? nil : next
    return true
  }
}
