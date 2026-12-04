import Foundation
import IphoneApps
import PhoneDisplay

/// This phone's media producers (docs/browser-streaming.md): one `MediaProducer` per Host stream,
/// each picturing one live tab over the media uplink. All of it runs on the main actor, where the
/// WebViews are drawn; nothing is taken while the uplink is down.
@available(iOS 17, *)
@MainActor final class PhoneBrowserMedia {
  /// How soon to look again while another picture holds the WebView.
  private static let busyRetryMs = 50.0

  @MainActor private final class Stream {
    let tab: PhoneBrowserTab
    var producer: MediaProducer
    var geometryRevision: Int
    init(tab: PhoneBrowserTab, producer: MediaProducer) {
      self.tab = tab; self.producer = producer; geometryRevision = tab.geometryRevision
    }
  }

  /// Hears the uplink on its own threads and hands what it hears, in order, to the main actor.
  private final class Relay: PhoneBrowserMediaUplinkListener, @unchecked Sendable {
    weak var owner: PhoneBrowserMedia?
    func mediaUplinkOpened() {
      DispatchQueue.main.async { [weak self] in MainActor.assumeIsolated { self?.owner?.opened() } }
    }
    func mediaUplinkReceived(_ record: Data) {
      DispatchQueue.main.async { [weak self] in MainActor.assumeIsolated { self?.owner?.receive(record) } }
    }
  }

  private unowned let pool: PhoneBrowserPool
  private var streams: [UInt32: Stream] = [:]
  private var order: [UInt32] = []
  private var turn = 0
  private var capturing = false
  private var wake: DispatchWorkItem?
  private let relay = Relay()

  init(pool: PhoneBrowserPool) {
    self.pool = pool
    relay.owner = self
    uplink.listener = relay
  }

  private var uplink: PhoneBrowserMediaUplink { IphoneBrowserTransport.shared.connection.media }
  private var now: Double { Double(DispatchTime.now().uptimeNanoseconds) / 1_000_000 }

  /// The Host's `media.start`: a producer for the tab, or a new budget for the one it has.
  func start(_ input: BrowserMediaStartInput) throws {
    guard input.stream.isFinite, input.stream.rounded() == input.stream, input.stream >= 1, input.stream <= Double(UInt32.max),
      (64...16_384).contains(input.maxLongSide), (1...60).contains(input.maxFps),
      input.minGeneration.map({ (1...0xffff).contains($0) }) ?? true else { throw BrowserRefusal.invalidArgument }
    let stream = UInt32(input.stream)
    let tab = try pool.checked(input, live: true)
    guard let admission = pool.admission else { throw BrowserRefusal.forbidden }
    try admission.viewer(channelId: input.channelId, sessionId: input.sessionId, epoch: input.epoch, control: false)
    if let existing = streams[stream], existing.tab === tab, (input.minGeneration ?? 0) <= existing.producer.generation {
      existing.producer.rated(maxLongSide: input.maxLongSide, maxFps: input.maxFps, nowMs: now)
      return pump()
    }
    // A restarted stream, or another stream of the same tab, is replaced: the Host has moved on from it.
    for (handle, other) in streams where handle == stream || other.tab === tab { remove(handle) }
    let entry = Stream(tab: tab, producer: MediaProducer(stream: stream, generation: input.minGeneration ?? 1,
      maxLongSide: input.maxLongSide, maxFps: input.maxFps))
    streams[stream] = entry
    order.append(stream)
    send(stream, entry.producer.start(nowMs: now))
    pump()
  }

  /// The Host's `media.stop`. The Host asked, so nothing is told back.
  func stop(_ input: BrowserMediaStopInput) throws {
    try pool.gate.check(input.epoch)
    guard input.stream.isFinite, input.stream >= 0, input.stream <= Double(UInt32.max) else { throw BrowserRefusal.invalidArgument }
    remove(UInt32(input.stream))
    pump()
  }

  /// The tab's geometry may have moved: a picture of the old one is taken again, never re-sent.
  func changed(_ tab: PhoneBrowserTab) {
    var owed = false
    for entry in streams.values where entry.tab === tab && refresh(entry) { owed = true }
    if owed { pump() }
  }

  /// The tab is gone, so are its producers.
  func removed(_ tab: PhoneBrowserTab) { end(reason: "tab-closed") { $0.tab === tab } }

  /// The browser was fenced: every producer ends, and the Host starts again.
  func fence() { end(reason: "producer-lost") { _ in true } }

  private func opened() {
    let now = now
    for stream in order {
      guard let entry = streams[stream] else { continue }
      _ = refresh(entry)
      send(stream, entry.producer.keyRequested(epoch: 0, nowMs: now))
    }
    pump()
  }

  private func receive(_ record: Data) {
    guard let decoded = try? MediaWire.decode(record) else { return }
    let now = now
    switch decoded {
    case .ack(let stream, let epoch, let sequence):
      streams[stream]?.producer.acknowledged(epoch: epoch, sequence: sequence)
    case .keyReq(let stream, let epoch):
      guard let entry = streams[stream] else { return }
      _ = refresh(entry)
      send(stream, entry.producer.keyRequested(epoch: epoch, nowMs: now))
    case .rate(let stream, _, let maxFps, let maxLongSide):
      streams[stream]?.producer.rated(maxLongSide: Int(maxLongSide), maxFps: Int(maxFps), nowMs: now)
    case .close(let stream, _):
      remove(stream)
    default:
      return
    }
    pump()
  }

  /// Whether the tab's geometry moved on since the producer last heard.
  private func refresh(_ entry: Stream) -> Bool {
    guard entry.geometryRevision != entry.tab.geometryRevision else { return false }
    entry.geometryRevision = entry.tab.geometryRevision
    entry.producer.geometryChanged(nowMs: now)
    return true
  }

  private func remove(_ stream: UInt32) {
    guard let entry = streams.removeValue(forKey: stream) else { return }
    order.removeAll { $0 == stream }
    _ = entry.producer.end(reason: nil)
  }

  private func end(reason: String, _ which: (Stream) -> Bool) {
    for stream in order {
      guard let entry = streams[stream], which(entry) else { continue }
      streams.removeValue(forKey: stream)
      send(stream, entry.producer.end(reason: reason))
    }
    order.removeAll { streams[$0] == nil }
    pump()
  }

  /// Takes the next picture that is due, one at a time across tabs, and wakes when the next one is.
  private func pump() {
    wake?.cancel()
    wake = nil
    guard !order.isEmpty, uplink.isConnected, !capturing else { return }
    guard pool.capture.idle else { return schedule(afterMs: Self.busyRetryMs) }
    let now = now
    for offset in order.indices {
      let stream = order[(turn + offset) % order.count]
      guard let entry = streams[stream], entry.producer.beginCapture(nowMs: now) else { continue }
      turn = (turn + offset + 1) % order.count
      capturing = true
      Task { @MainActor in
        let picture = await pool.capture.media(entry.tab, longSide: entry.producer.captureLongSide)
        capturing = false
        let records = entry.producer.captured(picture, nowMs: self.now)
        if streams[stream] === entry { send(stream, records) }
        pump()
      }
      return
    }
    guard let due = streams.values.compactMap({ $0.producer.captureDueAtMs() }).min() else { return }
    schedule(afterMs: max(1, due - now))
  }

  private func schedule(afterMs delay: Double) {
    let item = DispatchWorkItem { [weak self] in MainActor.assumeIsolated { self?.pump() } }
    wake = item
    DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(Int(delay.rounded(.up))), execute: item)
  }

  private func send(_ stream: UInt32, _ records: [MediaProducerRecord]) {
    for record in records {
      guard let bytes = try? encode(stream, record), uplink.send(bytes) else { return }
    }
  }

  private func encode(_ stream: UInt32, _ record: MediaProducerRecord) throws -> Data {
    switch record {
    case .open:
      return try MediaWire.encodeOpen(stream: stream, codec: .jpeg)
    case .config(let epoch, let geometry):
      return try MediaWire.encodeConfig(stream: stream, body: MediaConfigBody(epoch: epoch, codec: MediaCodec.jpeg.rawValue,
        viewportWidth: Double(geometry.viewportWidth), viewportHeight: Double(geometry.viewportHeight),
        captureWidth: Double(geometry.captureWidth), captureHeight: Double(geometry.captureHeight),
        deviceScaleFactor: geometry.deviceScaleFactor, geometryRevision: geometry.geometryRevision))
    case .frame(let epoch, let sequence, let ptsMicros, let picture):
      return try MediaWire.encodeFrame(MediaFrameHeader(flags: .key, codec: .jpeg, stream: stream, epoch: epoch,
        sequence: sequence, keySequence: sequence, payloadLength: UInt32(picture.jpeg.count), ptsMicros: ptsMicros,
        width: UInt16(picture.geometry.captureWidth), height: UInt16(picture.geometry.captureHeight)), payload: picture.jpeg)
    case .close(let reason):
      return try MediaWire.encodeClose(stream: stream, reason: reason)
    }
  }
}
