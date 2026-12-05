import Foundation

/// The geometry a picture was taken at. A CONFIG carries it, and input maps onto it.
public struct MediaProducerGeometry: Equatable, Sendable {
  /// The page's layout viewport, in CSS pixels.
  public let viewportWidth: Int
  public let viewportHeight: Int
  /// The JPEG's own raster.
  public let captureWidth: Int
  public let captureHeight: Int
  public let deviceScaleFactor: Double
  /// The tab's geometry revision, which a viewer's pointer input carries back.
  public let geometryRevision: Int

  public init(viewportWidth: Int, viewportHeight: Int, captureWidth: Int, captureHeight: Int,
    deviceScaleFactor: Double, geometryRevision: Int) {
    self.viewportWidth = viewportWidth
    self.viewportHeight = viewportHeight
    self.captureWidth = captureWidth
    self.captureHeight = captureHeight
    // Three decimals keep CONFIG's JSON short and identical to what JavaScript would write; the
    // Host admits a scale in (0, 16].
    let scale = (deviceScaleFactor * 1_000).rounded() / 1_000
    self.deviceScaleFactor = scale.isFinite ? min(16, max(0.001, scale)) : 1
    self.geometryRevision = geometryRevision
  }
}

public struct MediaProducerPicture: Equatable, Sendable {
  public let jpeg: Data
  public let geometry: MediaProducerGeometry

  public init(jpeg: Data, geometry: MediaProducerGeometry) {
    self.jpeg = jpeg
    self.geometry = geometry
  }
}

/// What the producer puts on the media link, before the wire encodes it.
public enum MediaProducerRecord: Equatable, Sendable {
  case open
  case config(epoch: UInt32, geometry: MediaProducerGeometry)
  case frame(epoch: UInt32, sequence: UInt32, ptsMicros: UInt64, picture: MediaProducerPicture)
  case close(reason: String)
}

/// One tab's JPEG producer on the media link (docs/browser-streaming.md), with the semantics of
/// the CDP JPEG driver in `packages/browser-runtime-core/src/stream/tab-stream.ts`.
///
/// A phone takes each picture on demand, so a static page can always produce one: the first is
/// taken at once, a keyframe request re-sends the last picture as the next sequence, and a picture
/// whose geometry or size no longer holds is taken again rather than re-sent. Pictures follow the
/// page at the Host's frame rate while the Host acknowledges them, one in flight at a time; a page
/// that has not changed is not sent again and is looked at less often.
public struct MediaProducer: Sendable {
  /// The Host's `MEDIA_MAX_FRAME_PAYLOAD_BYTES`.
  public static let maxJpegBytes = 4 * 1_024 * 1_024
  /// The Host's `MEDIA_MAX_DIMENSION`.
  public static let maxDimension = 16_384
  /// A WebView snapshot is never asked for more often than this.
  static let minIntervalMs = 125.0
  /// An unchanged page is looked at at least this often.
  static let idleIntervalMs = 1_000.0
  /// A picture the Host has not acknowledged by now no longer holds the next one back.
  static let ackTimeoutMs = 1_000.0
  /// A failed picture that is owed is taken again after this.
  static let retryMs = 250.0

  public let stream: UInt32
  /// The upper 16 bits of every epoch: at least the Host's `minGeneration`.
  public let generation: Int
  public private(set) var maxLongSide: Int
  public private(set) var maxFps: Int
  /// A picture is owed: the first, or one after a geometry change or a keyframe request with
  /// nothing current to re-send. It is taken at once, whatever is in flight.
  public private(set) var owed = true
  public private(set) var capturing = false
  public private(set) var closed = false

  private var localEpoch = 1
  private var sequence: UInt32 = 0
  private var configSentEpoch: UInt32?
  private var current: MediaProducerGeometry?
  /// The last picture sent, unless `stale`: it shows the page as it is now.
  private var last: MediaProducerPicture?
  private var stale = false
  private var inFlight: (epoch: UInt32, sequence: UInt32, sentAtMs: Double)?
  private var nextCaptureAtMs = 0.0
  private var unchanged = 0

  public init(stream: UInt32, generation: Int, maxLongSide: Int, maxFps: Int) {
    self.stream = stream
    self.generation = min(0xffff, max(1, generation))
    self.maxLongSide = maxLongSide
    self.maxFps = min(60, max(1, maxFps))
  }

  public var epoch: UInt32 { (UInt32(generation) << 16) | UInt32(localEpoch) }

  /// The longest side the next picture may have.
  public var captureLongSide: Int { min(maxLongSide, Self.maxDimension) }

  private var intervalMs: Double { max(Self.minIntervalMs, 1_000 / Double(maxFps)) }

  public mutating func start(nowMs: Double) -> [MediaProducerRecord] {
    owe(nowMs: nowMs)
    return [.open]
  }

  /// When the next picture should be taken, or nil while one is being taken or none is wanted.
  public func captureDueAtMs() -> Double? {
    guard !closed, !capturing else { return nil }
    if owed { return nextCaptureAtMs }
    if let inFlight { return max(nextCaptureAtMs, inFlight.sentAtMs + Self.ackTimeoutMs) }
    return nextCaptureAtMs
  }

  /// Claims the next picture if it is due.
  public mutating func beginCapture(nowMs: Double) -> Bool {
    guard let due = captureDueAtMs(), nowMs >= due else { return false }
    if let inFlight, nowMs - inFlight.sentAtMs >= Self.ackTimeoutMs { self.inFlight = nil }
    capturing = true
    return true
  }

  /// The picture claimed by `beginCapture`, or nil when it could not be taken.
  public mutating func captured(_ picture: MediaProducerPicture?, nowMs: Double) -> [MediaProducerRecord] {
    guard capturing else { return [] }
    capturing = false
    guard !closed else { return [] }
    guard let picture else {
      nextCaptureAtMs = nowMs + (owed ? Self.retryMs : intervalMs)
      return []
    }
    if !owed, !stale, last == picture {
      unchanged += 1
      nextCaptureAtMs = nowMs + min(Self.idleIntervalMs, intervalMs * Double(1 << min(unchanged, 3)))
      return []
    }
    unchanged = 0
    nextCaptureAtMs = nowMs + intervalMs
    return send(picture, nowMs: nowMs)
  }

  public mutating func acknowledged(epoch: UInt32, sequence: UInt32) {
    guard let inFlight, epoch > inFlight.epoch || (epoch == inFlight.epoch && sequence >= inFlight.sequence) else { return }
    self.inFlight = nil
  }

  /// A keyframe request. Epoch 0 means the link (re)opened: OPEN and CONFIG come first again.
  public mutating func keyRequested(epoch: UInt32, nowMs: Double) -> [MediaProducerRecord] {
    var records: [MediaProducerRecord] = []
    if epoch == 0 {
      configSentEpoch = nil
      inFlight = nil
      records.append(.open)
    }
    guard !owed, !stale, let last else {
      owe(nowMs: nowMs)
      return records
    }
    return records + send(last, nowMs: nowMs)
  }

  public mutating func rated(maxLongSide: Int, maxFps: Int, nowMs: Double) {
    if maxFps > 0 { self.maxFps = min(60, maxFps) }
    guard maxLongSide > 0, maxLongSide != self.maxLongSide else { return }
    self.maxLongSide = maxLongSide
    stale = true
    unchanged = 0
    nextCaptureAtMs = min(nextCaptureAtMs, nowMs)
  }

  /// The page's geometry or document changed: the last picture no longer shows it.
  public mutating func geometryChanged(nowMs: Double) {
    stale = true
    owe(nowMs: nowMs)
  }

  /// Ends the producer. A reason is told to the Host; the Host's own stop needs none.
  public mutating func end(reason: String?) -> [MediaProducerRecord] {
    guard !closed else { return [] }
    closed = true
    return reason.map { [.close(reason: $0)] } ?? []
  }

  private mutating func owe(nowMs: Double) {
    owed = true
    unchanged = 0
    nextCaptureAtMs = nowMs
  }

  /// Sends a picture as a keyframe, preceded by CONFIG when its epoch has none yet.
  private mutating func send(_ picture: MediaProducerPicture, nowMs: Double) -> [MediaProducerRecord] {
    var records: [MediaProducerRecord] = []
    if let current, current != picture.geometry, localEpoch < 0xffff {
      localEpoch += 1
      sequence = 0
    }
    current = picture.geometry
    if configSentEpoch != epoch {
      configSentEpoch = epoch
      records.append(.config(epoch: epoch, geometry: picture.geometry))
    }
    sequence += 1
    records.append(.frame(epoch: epoch, sequence: sequence, ptsMicros: UInt64(max(0, nowMs) * 1_000), picture: picture))
    inFlight = (epoch, sequence, nowMs)
    last = picture
    stale = false
    owed = false
    return records
  }
}
