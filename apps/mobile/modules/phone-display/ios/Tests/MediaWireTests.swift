import Foundation
import XCTest
@testable import PhoneDisplayCore

final class MediaWireTests: XCTestCase {
  private struct WireVectors: Decodable {
    let frameHex: String
    let ackHex: String
    let keyReqHex: String
    let rateHex: String
    let posterHex: String
    let configHex: String
    let subscribeHex: String
    let displaySubscribeHex: String
    let protectedStateHex: String
    let stateHex: String
    let openHex: String
    let jpegConfigHex: String
    let jpegFrameHex: String
    let closeHex: String
  }

  private func dataFromHex(_ hex: String) -> Data {
    var out = Data()
    out.reserveCapacity(hex.count / 2)
    var index = hex.startIndex
    while index < hex.endIndex {
      let next = hex.index(index, offsetBy: 2)
      out.append(UInt8(hex[index..<next], radix: 16)!)
      index = next
    }
    return out
  }

  private func loadVectors() throws -> WireVectors {
    let here = URL(fileURLWithPath: #filePath)
    let repoRoot = here
      .deletingLastPathComponent() // Tests
      .deletingLastPathComponent() // ios
      .deletingLastPathComponent() // phone-display
      .deletingLastPathComponent() // modules
      .deletingLastPathComponent() // mobile
      .deletingLastPathComponent() // apps
      .deletingLastPathComponent() // repo root
    let fixtureUrl = repoRoot.appendingPathComponent("packages/media/fixtures/wire-vectors.json")
    let data = try Data(contentsOf: fixtureUrl)
    return try JSONDecoder().decode(WireVectors.self, from: data)
  }

  func testCanonicalWireVectorsParity() throws {
    let vectors = try loadVectors()

    // 1. FRAME (40B little-endian header + payload)
    let frameData = dataFromHex(vectors.frameHex)
    guard case .frame(let header, let payload) = try MediaWire.decode(frameData) else {
      return XCTFail("Expected FRAME record")
    }
    XCTAssertEqual(header.stream, 0x01020304)
    XCTAssertEqual(header.epoch, 3)
    XCTAssertEqual(header.sequence, 10)
    XCTAssertEqual(header.keySequence, 10)
    XCTAssertEqual(header.codec, .h264AnnexB)
    XCTAssertTrue(header.isKey)
    XCTAssertEqual(header.width, 1920)
    XCTAssertEqual(header.height, 1080)
    XCTAssertEqual(header.payloadLength, 6)
    XCTAssertEqual(payload, Data([0x00, 0x00, 0x00, 0x01, 0x65, 0x88]))
    XCTAssertEqual(try MediaWire.encodeFrame(header, payload: payload), frameData)

    // 2. ACK (16B)
    let ackData = dataFromHex(vectors.ackHex)
    XCTAssertEqual(try MediaWire.decode(ackData), .ack(stream: 0x01020304, epoch: 3, sequence: 10))
    XCTAssertEqual(MediaWire.encodeAck(stream: 0x01020304, epoch: 3, sequence: 10), ackData)

    // 3. KEYREQ (12B)
    let keyReqData = dataFromHex(vectors.keyReqHex)
    XCTAssertEqual(try MediaWire.decode(keyReqData), .keyReq(stream: 0x01020304, epoch: 3))
    XCTAssertEqual(MediaWire.encodeKeyReq(stream: 0x01020304, epoch: 3), keyReqData)

    // 4. RATE (16B)
    let rateData = dataFromHex(vectors.rateHex)
    XCTAssertEqual(
      try MediaWire.decode(rateData),
      .rate(stream: 0x01020304, maxBitrateBps: 4_000_000, maxFps: 30, maxLongSide: 1920)
    )
    XCTAssertEqual(
      MediaWire.encodeRate(stream: 0x01020304, maxBitrateBps: 4_000_000, maxFps: 30, maxLongSide: 1920),
      rateData
    )

    // 5. POSTER (20B header + payload)
    let posterData = dataFromHex(vectors.posterHex)
    guard case .poster(let posterHeader, let posterPayload) = try MediaWire.decode(posterData) else {
      return XCTFail("Expected POSTER record")
    }
    XCTAssertEqual(posterHeader.stream, 0x01020304)
    XCTAssertEqual(posterHeader.epoch, 3)
    XCTAssertEqual(posterHeader.mime, .jpeg)
    XCTAssertEqual(posterHeader.width, 640)
    XCTAssertEqual(posterHeader.height, 360)
    XCTAssertEqual(posterPayload, Data([0xff, 0xd8, 0xff, 0xd9]))

    // 6. CONFIG (12B + JSON)
    let configData = dataFromHex(vectors.configHex)
    guard case .config(let cfgStream, let cfg) = try MediaWire.decode(configData) else {
      return XCTFail("Expected CONFIG record")
    }
    XCTAssertEqual(cfgStream, 0x01020304)
    XCTAssertEqual(cfg.epoch, 3)
    XCTAssertEqual(cfg.codec, MediaCodec.h264AnnexB.rawValue)
    XCTAssertEqual(cfg.viewportWidth, 960)
    XCTAssertEqual(cfg.viewportHeight, 540)
    XCTAssertEqual(cfg.captureWidth, 1920)
    XCTAssertEqual(cfg.captureHeight, 1080)
    XCTAssertEqual(cfg.deviceScaleFactor, 2)
    XCTAssertEqual(cfg.geometryRevision, 1)

    // 7. SUBSCRIBE (12B + JSON): the device's decode limit and the view's size.
    let subscribeData = dataFromHex(vectors.subscribeHex)
    guard case .subscribe(let subscribeStream, let subscribe) = try MediaWire.decode(subscribeData) else {
      return XCTFail("Expected SUBSCRIBE record")
    }
    XCTAssertEqual(subscribeStream, 0)
    let expectedSubscribe = MediaSubscribeBody(
      requestId: "r1",
      target: .browser(sessionId: "bsn_1", surfaceId: "tab_1"),
      mode: "control",
      maxLongSide: 1920,
      viewLongSide: 1280
    )
    XCTAssertEqual(subscribe, expectedSubscribe)
    guard case .subscribe(_, let roundTripped) = try MediaWire.decode(
      try MediaWire.encodeControl(type: .subscribe, stream: 0, body: expectedSubscribe)
    ) else {
      return XCTFail("Expected SUBSCRIBE record")
    }
    XCTAssertEqual(roundTripped, expectedSubscribe)

    let display = MediaSubscribeBody(requestId: "r2", target: .display(source: .tab(tabId: "tab_1")),
      mode: "watch", maxLongSide: 1920, viewLongSide: 640)
    XCTAssertEqual(try MediaWire.decode(dataFromHex(vectors.displaySubscribeHex)), .subscribe(stream: 0, body: display))
    XCTAssertEqual(try MediaWire.decode(try MediaWire.encodeControl(type: .subscribe, stream: 0, body: display)),
      .subscribe(stream: 0, body: display))

    // 8. STATE (12B + JSON)
    let stateData = dataFromHex(vectors.stateHex)
    XCTAssertEqual(
      try MediaWire.decode(stateData),
      .state(stream: 0x01020304, body: MediaStateBody(state: "failed", epoch: 3, reason: "no-picture"))
    )
    XCTAssertEqual(try MediaWire.decode(dataFromHex(vectors.protectedStateHex)),
      .state(stream: 0x01020304, body: MediaStateBody(state: "protected", epoch: 3, reason: "minimized")))
    XCTAssertThrowsError(try MediaWire.decode(try MediaWire.encodeControl(type: .state, stream: 1,
      body: MediaStateBody(state: "protected", epoch: 3))))
  }

  /// What a phone's JPEG producer sends, byte for byte as `@opensteer/media` writes it.
  func testProducerRecordsMatchCanonicalVectors() throws {
    let vectors = try loadVectors()
    let stream: UInt32 = 0x01020304
    let epoch: UInt32 = 0x0002_0001

    let open = dataFromHex(vectors.openHex)
    XCTAssertEqual(try MediaWire.encodeOpen(stream: stream, codec: .jpeg), open)
    XCTAssertEqual(try MediaWire.decode(open),
      .open(stream: stream, body: MediaOpenBody(sessionId: nil, surfaceId: nil, codec: MediaCodec.jpeg.rawValue, requestId: nil)))

    let config = MediaConfigBody(epoch: epoch, codec: MediaCodec.jpeg.rawValue, viewportWidth: 412, viewportHeight: 892,
      captureWidth: 1082, captureHeight: 2342, deviceScaleFactor: 2.625, geometryRevision: 4)
    let configData = dataFromHex(vectors.jpegConfigHex)
    XCTAssertEqual(try MediaWire.encodeConfig(stream: stream, body: config), configData)
    XCTAssertEqual(try MediaWire.decode(configData), .config(stream: stream, body: config))

    let frameData = dataFromHex(vectors.jpegFrameHex)
    let header = MediaFrameHeader(flags: .key, codec: .jpeg, stream: stream, epoch: epoch, sequence: 7, keySequence: 7,
      payloadLength: 4, ptsMicros: 0x0000_0001_0002_0003, width: 1082, height: 2342)
    let jpeg = Data([0xff, 0xd8, 0xff, 0xd9])
    XCTAssertEqual(try MediaWire.encodeFrame(header, payload: jpeg), frameData)
    XCTAssertEqual(try MediaWire.decode(frameData), .frame(header, jpeg))

    let close = dataFromHex(vectors.closeHex)
    XCTAssertEqual(try MediaWire.encodeClose(stream: stream, reason: "tab-closed"), close)
    XCTAssertEqual(try MediaWire.decode(close),
      .close(stream: stream, body: MediaCloseBody(reason: "tab-closed", code: nil, requestId: nil, tryAgain: nil)))
  }

  func testControlJsonWritesNumbersAndStringsAsJavaScriptDoes() throws {
    XCTAssertEqual(try MediaWire.jsonNumber(3), "3")
    XCTAssertEqual(try MediaWire.jsonNumber(2.625), "2.625")
    XCTAssertEqual(try MediaWire.jsonNumber(-0.0), "0")
    XCTAssertThrowsError(try MediaWire.jsonNumber(.nan))
    XCTAssertEqual(MediaWire.jsonString("a\"b\\c\n\u{01}"), "\"a\\\"b\\\\c\\n\\u0001\"")
  }

  func testRejectsUnsupportedVersionForHardUpdateRequired() {
    var bad = MediaWire.encodeAck(stream: 1, epoch: 1, sequence: 1)
    bad[0] = 99
    XCTAssertThrowsError(try MediaWire.decode(bad)) { error in
      XCTAssertEqual(error as? MediaWireError, .unsupportedVersion(99))
    }
  }

  // MARK: - Link client

  /// A link client with an open socket, captured sends and a clock driven by hand.
  private final class LinkHarness {
    let queue = DispatchQueue(label: "test.media-link-client")
    let client: NativeMediaLinkClient
    var sent: [MediaWireRecord] = []
    private var timers: [(dueMs: Int, work: DispatchWorkItem)] = []
    private var nowMs = 0

    init(endpointUrl: String = "", onEmpty: @escaping (NativeMediaLinkClient) -> Void = { _ in }) {
      client = NativeMediaLinkClient(
        endpointUrl: endpointUrl,
        authHeader: "",
        apiVersion: "1",
        queue: queue,
        onEmpty: onEmpty
      )
      client.socketOpen = endpointUrl.isEmpty
      client.sendOverrideForTesting = { [unowned self] data in
        if let record = try? MediaWire.decode(data) { self.sent.append(record) }
      }
      client.schedule = { [unowned self] ms, work in self.timers.append((self.nowMs + ms, work)) }
    }

    func advance(_ ms: Int) {
      nowMs += ms
      let due = timers.filter { $0.dueMs <= nowMs }
      timers.removeAll { $0.dueMs <= nowMs }
      for timer in due where !timer.work.isCancelled { timer.work.perform() }
    }

    func subscribe(
      authHeader: String = "",
      target: MediaSubscribeTarget = .browser(sessionId: "bsn_1", surfaceId: "tab_1"),
      mode: String = "control",
      viewLongSide: Int = 1280,
      states: @escaping (MediaViewState) -> Void = { _ in },
      frames: @escaping (MediaFrameHeader) -> Void = { _ in },
      configs: @escaping (MediaConfigBody) -> Void = { _ in },
      posters: @escaping (MediaPosterHeader) -> Void = { _ in }
    ) -> MediaSubscriptionToken {
      client.subscribeLocked(
        authHeader: authHeader,
        target: target,
        mode: mode,
        viewLongSide: viewLongSide,
        callbacks: MediaSubscriptionCallbacks(
          onState: states,
          onConfig: configs,
          onFrame: { header, _ in frames(header) },
          onPoster: { header, _ in posters(header) }
        )
      )
    }

    /// Decodes as a view does, at decoder output, then lets the link queue run it.
    func decoded(_ token: MediaSubscriptionToken, _ header: MediaFrameHeader) {
      token.decoded(header)
      queue.sync {}
    }

    func released(_ token: MediaSubscriptionToken, _ header: MediaFrameHeader) {
      token.released(header)
      queue.sync {}
    }

    var lastRequestId: String {
      for record in sent.reversed() {
        if case .subscribe(_, let body) = record { return body.requestId }
      }
      return ""
    }

    var subscribes: [MediaSubscribeBody] {
      sent.compactMap { if case .subscribe(_, let body) = $0 { return body } else { return nil } }
    }

    var acks: [UInt32] {
      sent.compactMap { if case .ack(_, _, let sequence) = $0 { return sequence } else { return nil } }
    }

    var keyRequests: Int {
      sent.filter { if case .keyReq = $0 { return true } else { return false } }.count
    }

    func open(stream: UInt32) throws {
      client.handleRecordLocked(
        try MediaWire.encodeControl(
          type: .open,
          stream: stream,
          body: MediaOpenBody(sessionId: "bsn_1", surfaceId: "tab_1", codec: 1, requestId: lastRequestId)
        )
      )
    }

    func state(stream: UInt32, _ value: String, reason: String? = nil) throws {
      client.handleRecordLocked(
        try MediaWire.encodeControl(
          type: .state,
          stream: stream,
          body: MediaStateBody(state: value, epoch: 1, reason: reason)
        )
      )
    }

    func close(stream: UInt32, requestId: String) throws {
      client.handleRecordLocked(try MediaWire.encodeControl(type: .close, stream: stream,
        body: MediaCloseBody(reason: "source-changed", code: 1013, requestId: requestId, tryAgain: true)))
    }

    func config(stream: UInt32, displayWindow: Bool? = nil) throws {
      client.handleRecordLocked(
        try MediaWire.encodeControl(
          type: .config,
          stream: stream,
          body: MediaConfigBody(
            epoch: 1,
            codec: MediaCodec.h264AnnexB.rawValue,
            viewportWidth: 1280,
            viewportHeight: 800,
            captureWidth: 1280,
            captureHeight: 800,
            deviceScaleFactor: 1,
            geometryRevision: 1,
            captureRevision: nil,
            crop: nil,
            displayWindow: displayWindow
          )
        )
      )
    }

    func poster(stream: UInt32) {
      var data = Data([1, MediaRecordType.poster.rawValue, MediaPosterMime.jpeg.rawValue, 0])
      for value in [stream, 1] { withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) } }
      for value in [UInt16(64), UInt16(40)] { withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) } }
      withUnsafeBytes(of: UInt32(4).littleEndian) { data.append(contentsOf: $0) }
      data.append(contentsOf: [0xff, 0xd8, 0xff, 0xd9])
      client.handleRecordLocked(data)
    }

    func frame(stream: UInt32, sequence: UInt32, key: Bool) throws {
      let header = MediaFrameHeader(
        flags: key ? .key : [],
        codec: .h264AnnexB,
        stream: stream,
        epoch: 1,
        sequence: sequence,
        keySequence: key ? sequence : 1,
        payloadLength: 5,
        ptsMicros: UInt64(sequence) * 1_000,
        width: 1280,
        height: 800
      )
      client.handleRecordLocked(try MediaWire.encodeFrame(header, payload: Data([0, 0, 0, 1, key ? 0x65 : 0x41])))
    }
  }

  private func permutations<T>(_ items: [T]) -> [[T]] {
    guard items.count > 1 else { return [items] }
    return items.indices.flatMap { index -> [[T]] in
      var rest = items
      let item = rest.remove(at: index)
      return permutations(rest).map { [item] + $0 }
    }
  }

  func testStaleUntilAFrameOfThisSubscriptionIsDecodedWhateverOrderConfigStateAndPosterTake() throws {
    for order in permutations(["config", "state", "poster", "keyframe"]) {
      let h = LinkHarness()
      var states: [MediaViewState] = []
      var frames: [MediaFrameHeader] = []
      let token = h.subscribe(states: { states.append($0) }, frames: { frames.append($0) })
      try h.open(stream: 3)
      for name in order {
        switch name {
        case "config": try h.config(stream: 3)
        case "state": try h.state(stream: 3, "live")
        case "poster": h.poster(stream: 3)
        default: try h.frame(stream: 3, sequence: 7, key: true)
        }
        XCTAssertEqual(states.last?.stale, true, "\(order) after \(name)")
      }
      XCTAssertEqual(h.acks, [], "\(order)")
      h.decoded(token, frames[0])
      XCTAssertEqual(states.last, MediaViewState(phase: .live, reason: nil, stale: false), "\(order)")
      XCTAssertEqual(h.acks, [7], "\(order)")
      // Nothing after the decoded frame makes this subscription stale again.
      try h.state(stream: 3, "starting")
      try h.config(stream: 3)
      h.poster(stream: 3)
      XCTAssertEqual(states.last, MediaViewState(phase: .connecting, reason: nil, stale: false), "\(order)")
    }
  }

  func testAFrameOfAnEarlierSubscriptionNeverClearsStalenessOrAcknowledges() throws {
    let h = LinkHarness()
    var states: [MediaViewState] = []
    var frames: [MediaFrameHeader] = []
    let watch = h.subscribe(mode: "watch", states: { states.append($0) }, frames: { frames.append($0) })
    try h.open(stream: 3)
    try h.frame(stream: 3, sequence: 10, key: true)
    try h.frame(stream: 3, sequence: 11, key: false)
    h.decoded(watch, frames[0])
    XCTAssertEqual(states.last?.stale, false)

    // A controlling view joins and the channel subscribes again in place on the same stream.
    var controlFrames: [MediaFrameHeader] = []
    let control = h.subscribe(mode: "control", viewLongSide: 1920, frames: { controlFrames.append($0) })
    XCTAssertEqual(h.subscribes.last?.mode, "control")
    try h.open(stream: 3)
    XCTAssertEqual(states.last, MediaViewState(phase: .connecting, reason: nil, stale: true))
    let acks = h.acks
    h.decoded(watch, frames[1])
    XCTAssertEqual(states.last?.stale, true)
    XCTAssertEqual(h.acks, acks)

    try h.frame(stream: 3, sequence: 12, key: true)
    h.decoded(watch, frames[2])
    XCTAssertEqual(states.last?.stale, false)
    XCTAssertEqual(h.acks, acks)
    h.decoded(control, controlFrames[0])
    XCTAssertEqual(h.acks.last, 12)
  }

  func testWatchdogAsksForAKeyframeAt1sAndFailsWithNoPictureAt6sOnlyBeforeTheFirstFrame() throws {
    let h = LinkHarness()
    var states: [MediaViewState] = []
    var frames: [MediaFrameHeader] = []
    let token = h.subscribe(states: { states.append($0) }, frames: { frames.append($0) })
    XCTAssertEqual(h.subscribes.first?.maxLongSide, 4096)
    XCTAssertEqual(h.subscribes.first?.viewLongSide, 1280)
    try h.open(stream: 5)
    h.advance(999)
    XCTAssertEqual(h.keyRequests, 0)
    h.advance(1)
    XCTAssertEqual(h.keyRequests, 1)
    h.advance(4_999)
    XCTAssertEqual(states.last, MediaViewState(phase: .connecting, reason: nil, stale: true))
    h.advance(1)
    XCTAssertEqual(states.last, MediaViewState(phase: .failed, reason: "no-picture", stale: true))

    try h.frame(stream: 5, sequence: 1, key: true)
    h.decoded(token, frames[0])
    XCTAssertEqual(states.last, MediaViewState(phase: .connecting, reason: nil, stale: false))
    h.advance(60_000)
    XCTAssertEqual(states.last?.phase, .connecting)
    XCTAssertEqual(h.keyRequests, 1)
  }

  func testTheHostsFailureIsReportedAtOnceAndAViewJoiningItRetries() throws {
    let h = LinkHarness()
    var states: [MediaViewState] = []
    _ = h.subscribe(states: { states.append($0) })
    try h.open(stream: 5)
    try h.state(stream: 5, "failed", reason: "no-picture")
    XCTAssertEqual(states.last, MediaViewState(phase: .failed, reason: "no-picture", stale: true))
    h.advance(10_000)
    XCTAssertEqual(h.keyRequests, 0)

    try h.state(stream: 5, "asleep")
    XCTAssertEqual(states.last, MediaViewState(phase: .failed, reason: "asleep", stale: true))
    _ = h.subscribe()
    XCTAssertEqual(h.subscribes.count, 2)
    XCTAssertEqual(states.last, MediaViewState(phase: .connecting, reason: nil, stale: true))
  }

  func testJoiningControlViewUpgradesAndLeavingDowngradesTheSubscription() throws {
    let h = LinkHarness()
    let watch = h.subscribe(mode: "watch", viewLongSide: 480)
    try h.open(stream: 5)
    let control = h.subscribe(mode: "control", viewLongSide: 1920)
    XCTAssertEqual(h.subscribes.last?.mode, "control")
    XCTAssertEqual(h.subscribes.last?.viewLongSide, 1920)
    h.client.unsubscribeTokenLocked(control)
    XCTAssertEqual(h.subscribes.last?.mode, "watch")
    XCTAssertEqual(h.subscribes.last?.viewLongSide, 480)
    h.client.unsubscribeTokenLocked(watch)
    guard case .unsubscribe? = h.sent.last else { return XCTFail("Expected UNSUBSCRIBE") }
  }
  func testDisplayAliasesShareConfigAndCreditAndCloseIndependently() throws {
    let h = LinkHarness()
    var first: [MediaFrameHeader] = [], second: [MediaFrameHeader] = []
    var states: [MediaViewState] = [], configs: [MediaConfigBody] = [], posters: [MediaPosterHeader] = []
    let watch = h.subscribe(target: .display(source: .taskSession(sessionId: "cus_1", appKey: "notes")),
      frames: { first.append($0) })
    try h.open(stream: 5)
    try h.config(stream: 5, displayWindow: true)
    h.poster(stream: 5)
    try h.state(stream: 5, "live")
    let owner = h.subscribe(target: .display(source: .ownerView(viewId: "cv_1", generation: 4)),
      states: { states.append($0) }, frames: { second.append($0) },
      configs: { configs.append($0) }, posters: { posters.append($0) })
    let ownerRequest = h.lastRequestId
    try h.open(stream: 5)
    XCTAssertEqual(configs.last?.displayWindow, true)
    XCTAssertEqual(posters.count, 1)
    XCTAssertEqual(states.last, MediaViewState(phase: .live, reason: nil, stale: true))

    try h.frame(stream: 5, sequence: 1, key: true)
    XCTAssertEqual(first, second)
    h.decoded(watch, first[0])
    XCTAssertEqual(h.acks, [])
    h.decoded(owner, second[0])
    h.decoded(watch, first[0])
    XCTAssertEqual(h.acks, [1])

    try h.state(stream: 5, "protected", reason: "minimized")
    XCTAssertEqual(states.last, MediaViewState(phase: .protected, reason: "minimized", stale: true))
    h.poster(stream: 5)
    try h.frame(stream: 5, sequence: 2, key: true)
    h.advance(7_000)
    XCTAssertEqual(first.count, 1)
    XCTAssertEqual(second.count, 1)
    XCTAssertEqual(posters.count, 1)
    XCTAssertEqual(states.last?.phase, .protected)

    try h.close(stream: 5, requestId: ownerRequest)
    try h.state(stream: 5, "live")
    try h.frame(stream: 5, sequence: 3, key: true)
    XCTAssertEqual(second.count, 1)
    h.decoded(watch, first[1])
    XCTAssertEqual(h.acks, [1, 3])
    h.advance(250)
    XCTAssertEqual(h.subscribes.count, 3)
  }

  func testAViewThatReleasesAFrameWithoutDecodingItNeverHoldsBackAnotherViewOfThePicture() throws {
    let h = LinkHarness()
    var first: [MediaFrameHeader] = [], second: [MediaFrameHeader] = []
    var hiddenStates: [MediaViewState] = []
    let shown = h.subscribe(target: .display(source: .taskSession(sessionId: "cus_1", appKey: "notes")),
      frames: { first.append($0) })
    try h.open(stream: 5)
    try h.state(stream: 5, "live")
    let hidden = h.subscribe(target: .display(source: .ownerView(viewId: "cv_1", generation: 4)),
      states: { hiddenStates.append($0) }, frames: { second.append($0) })
    try h.open(stream: 5)

    try h.frame(stream: 5, sequence: 1, key: true)
    try h.frame(stream: 5, sequence: 2, key: false)
    XCTAssertEqual(first, second)
    h.decoded(shown, first[0])
    h.decoded(shown, first[1])
    XCTAssertEqual(h.acks, [])
    // The other view has no layer for these frames: it releases them, and the picture goes on.
    hidden.released(second[0])
    h.queue.sync {}
    XCTAssertEqual(h.acks, [1])
    hidden.released(second[1])
    h.queue.sync {}
    XCTAssertEqual(h.acks, [1, 2])
    // Releasing never says a picture was drawn.
    XCTAssertEqual(hiddenStates.last, MediaViewState(phase: .live, reason: nil, stale: true))

    // A later decoded frame of the releasing view still ends its staleness and acknowledges.
    try h.frame(stream: 5, sequence: 3, key: true)
    h.decoded(hidden, second[2])
    XCTAssertEqual(hiddenStates.last, MediaViewState(phase: .live, reason: nil, stale: false))
    XCTAssertEqual(h.acks, [1, 2])
    h.decoded(shown, first[2])
    XCTAssertEqual(h.acks, [1, 2, 3])
  }

  func testAViewThatNeitherDecodesNorReleasesAFrameStillHoldsTheAcknowledgement() throws {
    let h = LinkHarness()
    var first: [MediaFrameHeader] = [], second: [MediaFrameHeader] = []
    let shown = h.subscribe(target: .display(source: .taskSession(sessionId: "cus_1", appKey: "notes")),
      frames: { first.append($0) })
    try h.open(stream: 5)
    try h.state(stream: 5, "live")
    let behind = h.subscribe(target: .display(source: .ownerView(viewId: "cv_1", generation: 4)),
      frames: { second.append($0) })
    try h.open(stream: 5)

    for sequence in UInt32(1)...6 { try h.frame(stream: 5, sequence: sequence, key: sequence == 1) }
    for header in first { h.decoded(shown, header) }
    XCTAssertEqual(h.acks, [])
    // A view that has really fallen behind holds the acknowledgement at its own progress.
    h.decoded(behind, second[1])
    XCTAssertEqual(h.acks, [2])
    h.advance(60_000)
    XCTAssertEqual(h.acks, [2])
  }

  func testIdleResubscribeWithNewAuthStaysPooledForTheNextRotation() {
    var pooled: NativeMediaLinkClient?
    let h = LinkHarness(endpointUrl: "wss://media.invalid") { _ in pooled = nil }
    pooled = h.client
    var sockets: [URLSessionWebSocketTask] = []
    h.client.startSocketOverrideForTesting = { sockets.append($0) }
    h.queue.sync {
      let first = h.subscribe(authHeader: "A")
      h.client.urlSession(.shared, webSocketTask: sockets[0], didOpenWithProtocol: nil)
      h.client.unsubscribeTokenLocked(first)
      let second = h.subscribe(authHeader: "B")
      XCTAssertTrue(pooled === h.client)
      h.client.urlSession(.shared, webSocketTask: sockets[1], didOpenWithProtocol: nil)
      h.advance(15_000)
      pooled?.updateAuthHeaderLocked("C")
      XCTAssertEqual(sockets.map { $0.originalRequest?.value(forHTTPHeaderField: "Authorization") },
        ["A", "B", "C"])
      h.client.unsubscribeTokenLocked(second)
    }
  }

  func testLastUnsubscribeCancelsRotationBeforePrimaryCloseAndLateOpen() {
    var evictions = 0
    let h = LinkHarness(endpointUrl: "wss://media.invalid") { _ in evictions += 1 }
    var sockets: [URLSessionWebSocketTask] = []
    h.client.startSocketOverrideForTesting = { sockets.append($0) }
    h.queue.sync {
      let token = h.subscribe(authHeader: "A")
      h.client.urlSession(.shared, webSocketTask: sockets[0], didOpenWithProtocol: nil)
      h.client.updateAuthHeaderLocked("B")
      h.client.unsubscribeTokenLocked(token)
      h.client.urlSession(.shared, webSocketTask: sockets[0], didCloseWith: .normalClosure, reason: nil)
      h.client.urlSession(.shared, webSocketTask: sockets[1], didOpenWithProtocol: nil)
      h.advance(30_000)
      XCTAssertFalse(h.client.socketOpen)
      XCTAssertEqual(evictions, 1)
      XCTAssertEqual(sockets.count, 2)
      XCTAssertEqual(h.subscribes.count, 1)
    }
  }

  func testSeamlessAuthRotationKeepsLiveChannelUnstaledAndHonorsMidSwapProtectionAndRevocation() throws {
    let h = LinkHarness()
    var states: [MediaViewState] = []
    var frames: [MediaFrameHeader] = []
    let token = h.subscribe(states: { states.append($0) }, frames: { frames.append($0) })
    try h.open(stream: 3)
    try h.state(stream: 3, "live")
    try h.frame(stream: 3, sequence: 10, key: true)
    h.decoded(token, frames[0])
    XCTAssertEqual(states.last, MediaViewState(phase: .live, reason: nil, stale: false))
    let stateCountBefore = states.count
    let firstRequestId = h.subscribes.last?.requestId

    // Promote onto rotated socket: sends fresh SUBSCRIBE without flashing connecting/stale.
    h.client.promoteRotatedSubscriptionsLocked(nextAuthHeader: "Bearer rotated-token")
    XCTAssertEqual(h.subscribes.count, 2)
    XCTAssertNotEqual(h.subscribes.last?.requestId, firstRequestId)
    XCTAssertEqual(states.count, stateCountBefore)

    // OPEN + transient starting state + fresh IDR keep the picture live and resume ACKs.
    try h.open(stream: 9)
    try h.state(stream: 9, "starting")
    XCTAssertEqual(states.count, stateCountBefore)
    try h.frame(stream: 9, sequence: 1, key: true)
    h.decoded(token, frames[1])
    XCTAssertEqual(states.count, stateCountBefore)
    XCTAssertEqual(h.acks.last, 1)

    // Mid-rotation protection still takes effect immediately.
    h.client.promoteRotatedSubscriptionsLocked(nextAuthHeader: "Bearer rotated-token-2")
    try h.open(stream: 11)
    try h.state(stream: 11, "protected", reason: "screen-locked")
    XCTAssertEqual(states.last, MediaViewState(phase: .protected, reason: "screen-locked", stale: true))

    // Auth rejection during successor handshake fails the live client immediately.
    try h.state(stream: 11, "live")
    try h.frame(stream: 11, sequence: 2, key: true)
    h.decoded(token, frames[2])
    XCTAssertEqual(states.last, MediaViewState(phase: .live, reason: nil, stale: false))
    h.client.failAuthRotationLocked(failedAuth: "Bearer revoked", code: 1008, authRejected: true)
    XCTAssertEqual(states.last, MediaViewState(phase: .failed, reason: "auth-expired", stale: true))
  }

  func testRotatedChannelFallsBackToStaleAndWatchdogWhenNoFrameArrivesInTime() throws {
    let h = LinkHarness()
    var states: [MediaViewState] = []
    var frames: [MediaFrameHeader] = []
    let token = h.subscribe(states: { states.append($0) }, frames: { frames.append($0) })
    try h.open(stream: 3)
    try h.state(stream: 3, "live")
    try h.frame(stream: 3, sequence: 1, key: true)
    h.decoded(token, frames[0])
    XCTAssertEqual(states.last, MediaViewState(phase: .live, reason: nil, stale: false))

    // Promote onto rotated socket; Host sends OPEN + STATE("live") but stalls before any frame.
    h.client.promoteRotatedSubscriptionsLocked(nextAuthHeader: "Bearer rotated-stalled")
    try h.open(stream: 7)
    try h.state(stream: 7, "live")
    h.advance(999)
    XCTAssertEqual(states.last, MediaViewState(phase: .live, reason: nil, stale: false))

    // At 1 s without a frame on the rotated socket, channel flips stale, requests a keyframe,
    // and arms the normal 6 s no-picture watchdog.
    h.advance(1)
    XCTAssertEqual(states.last, MediaViewState(phase: .live, reason: nil, stale: true))
    XCTAssertEqual(h.keyRequests, 1)
    h.advance(6_000)
    XCTAssertEqual(states.last, MediaViewState(phase: .failed, reason: "no-picture", stale: true))
  }

  func testRotatedChannelKeepsDeadlineUntilFrameDecodesAndRetriesTransientRotationFailures() throws {
    let h = LinkHarness()
    var states: [MediaViewState] = []
    var frames: [MediaFrameHeader] = []
    var dialedTokens: [String] = []
    h.client.authRotationOverrideForTesting = { dialedTokens.append($0) }
    let token = h.subscribe(states: { states.append($0) }, frames: { frames.append($0) })
    try h.open(stream: 3)
    try h.state(stream: 3, "live")
    try h.frame(stream: 3, sequence: 1, key: true)
    h.decoded(token, frames[0])
    XCTAssertEqual(states.last, MediaViewState(phase: .live, reason: nil, stale: false))

    // Transient successor dial failure keeps live stream up and retries rotation on backoff,
    // AND re-delivering the same token also retries cleanly.
    h.client.updateAuthHeaderLocked("Bearer fresh-token")
    XCTAssertEqual(dialedTokens, ["Bearer fresh-token"])
    h.client.failAuthRotationLocked(failedAuth: "Bearer fresh-token", code: 1006, authRejected: false)
    XCTAssertEqual(states.last, MediaViewState(phase: .live, reason: nil, stale: false))
    h.advance(1_000)
    XCTAssertEqual(dialedTokens, ["Bearer fresh-token", "Bearer fresh-token"])
    h.client.failAuthRotationLocked(failedAuth: "Bearer fresh-token", code: 1006, authRejected: false)
    h.client.updateAuthHeaderLocked("Bearer fresh-token")
    XCTAssertEqual(dialedTokens, ["Bearer fresh-token", "Bearer fresh-token", "Bearer fresh-token"])

    // Promote onto rotated socket; a frame arrives and is released undecoded -> deadline stays armed!
    h.client.promoteRotatedSubscriptionsLocked(nextAuthHeader: "Bearer fresh-token")
    try h.open(stream: 8)
    try h.state(stream: 8, "live")
    try h.frame(stream: 8, sequence: 1, key: true)
    h.released(token, frames[1])
    h.advance(1_000)
    XCTAssertEqual(states.last, MediaViewState(phase: .live, reason: nil, stale: true))
    XCTAssertEqual(h.keyRequests, 1)
    h.advance(6_000)
    XCTAssertEqual(states.last, MediaViewState(phase: .failed, reason: "no-picture", stale: true))
  }

  func testAsyncPoolSubscribeReturnsImmediatelyAndCancelsCleanlyBeforeAttach() {
    let queue = DispatchQueue(label: "test.pool.cancel")
    var createdClients = 0
    let pool = NativeMediaLinkPool(queue: queue) { endpointUrl, authHeader, apiVersion, q, onEmpty in
      createdClients += 1
      return NativeMediaLinkClient(
        endpointUrl: endpointUrl,
        authHeader: authHeader,
        apiVersion: apiVersion,
        queue: q,
        onEmpty: onEmpty
      )
    }

    // Hold `queue` so subscribe's async block cannot run yet.
    let gate = DispatchSemaphore(value: 0)
    let entered = DispatchSemaphore(value: 0)
    queue.async {
      entered.signal()
      gate.wait()
    }
    entered.wait()

    var callbackCount = 0
    let token = pool.subscribe(
      endpointUrl: "wss://media.invalid/v1/media",
      authHeader: "Bearer tok",
      apiVersion: "1",
      target: .browser(sessionId: "bsn_1", surfaceId: "tab_1"),
      mode: "control",
      viewLongSide: 1280,
      callbacks: MediaSubscriptionCallbacks(
        onAttached: { _ in callbackCount += 1 },
        onState: { _ in callbackCount += 1 },
        onConfig: { _ in callbackCount += 1 },
        onFrame: { _, _ in callbackCount += 1 },
        onPoster: { _, _ in callbackCount += 1 }
      )
    )
    // Cancel before the async attach executes on `queue`: must never create a client or fire callbacks.
    token.unsubscribe()
    gate.signal()
    queue.sync {}

    XCTAssertEqual(createdClients, 0)
    XCTAssertEqual(callbackCount, 0)
    XCTAssertEqual(pool.pooledClientCountForTesting, 0)
  }

  func testAsyncPoolSubscribePreservesOrderingAndReplaysPreAttachDemand() throws {
    let queue = DispatchQueue(label: "test.pool.order")
    var capturedClient: NativeMediaLinkClient?
    var sent: [MediaWireRecord] = []
    let pool = NativeMediaLinkPool(queue: queue) { endpointUrl, authHeader, apiVersion, q, onEmpty in
      let client = NativeMediaLinkClient(
        endpointUrl: "",
        authHeader: authHeader,
        apiVersion: apiVersion,
        queue: q,
        onEmpty: onEmpty
      )
      client.socketOpen = true
      client.sendOverrideForTesting = { data in
        if let rec = try? MediaWire.decode(data) { sent.append(rec) }
      }
      capturedClient = client
      return client
    }

    let gate = DispatchSemaphore(value: 0)
    let entered = DispatchSemaphore(value: 0)
    queue.async {
      entered.signal()
      gate.wait()
    }
    entered.wait()

    var events: [String] = []
    var attachedToken: MediaSubscriptionToken?
    let token = pool.subscribe(
      endpointUrl: "wss://media.invalid/v1/media",
      authHeader: "Bearer tok",
      apiVersion: "1",
      target: .browser(sessionId: "bsn_1", surfaceId: "tab_1"),
      mode: "control",
      viewLongSide: 800,
      callbacks: MediaSubscriptionCallbacks(
        onAttached: { t in
          attachedToken = t
          events.append("attached")
        },
        onState: { _ in events.append("state") },
        onConfig: { _ in events.append("config") },
        onFrame: { _, _ in events.append("frame") },
        onPoster: { _, _ in events.append("poster") }
      )
    )
    // Queue viewLongSide update BEFORE async attach runs.
    token.setViewLongSide(1600)
    gate.signal()
    queue.sync {}

    XCTAssertTrue(attachedToken === token)
    XCTAssertEqual(events, ["attached", "state"])
    let client = try XCTUnwrap(capturedClient)
    let requestId: String = try {
      for rec in sent {
        if case .subscribe(_, let body) = rec { return body.requestId }
      }
      throw XCTSkip("Missing subscribe")
    }()

    try queue.sync {
      client.handleRecordLocked(
        try MediaWire.encodeControl(
          type: .open,
          stream: 4,
          body: MediaOpenBody(sessionId: "bsn_1", surfaceId: "tab_1", codec: 1, requestId: requestId)
        )
      )
      client.handleRecordLocked(
        try MediaWire.encodeControl(
          type: .config,
          stream: 4,
          body: MediaConfigBody(
            epoch: 1, codec: 1, viewportWidth: 1280, viewportHeight: 800,
            captureWidth: 1280, captureHeight: 800, deviceScaleFactor: 1, geometryRevision: 1
          )
        )
      )
      let header = MediaFrameHeader(
        flags: .key, codec: .h264AnnexB, stream: 4, epoch: 1, sequence: 1,
        keySequence: 1, payloadLength: 5, ptsMicros: 1_000, width: 1280, height: 800
      )
      client.handleRecordLocked(try MediaWire.encodeFrame(header, payload: Data([0, 0, 0, 1, 0x65])))
    }

    XCTAssertEqual(events, ["attached", "state", "config", "frame"])
    // Pre-attach setViewLongSide(1600) took effect as soon as the stream opened via syncRateLocked.
    let rates = sent.compactMap { rec -> Int? in
      if case .rate(_, _, _, let maxLongSide) = rec { return Int(maxLongSide) }
      return nil
    }
    XCTAssertEqual(rates.last, 1600)
    token.unsubscribe()
    queue.sync {}
  }

  func testPreconnectWarmsSocketWithoutSubscribingAdoptsCleanlyAndCleansUpOnIdleBackgroundAndLogout() {
    let queue = DispatchQueue(label: "test.pool.preconnect")
    var created: [NativeMediaLinkClient] = []
    var sockets: [URLSessionWebSocketTask] = []
    var timers: [(dueMs: Int, work: DispatchWorkItem)] = []
    var nowMs = 0
    var sentSubscribes = 0

    let pool = NativeMediaLinkPool(queue: queue) { endpointUrl, authHeader, apiVersion, q, onEmpty in
      let client = NativeMediaLinkClient(
        endpointUrl: endpointUrl,
        authHeader: authHeader,
        apiVersion: apiVersion,
        queue: q,
        onEmpty: onEmpty
      )
      client.startSocketOverrideForTesting = { sockets.append($0) }
      client.sendOverrideForTesting = { data in
        if case .subscribe = try? MediaWire.decode(data) { sentSubscribes += 1 }
      }
      client.schedule = { ms, work in timers.append((nowMs + ms, work)) }
      created.append(client)
      return client
    }

    func advance(_ ms: Int) {
      queue.sync {
        nowMs += ms
        let due = timers.filter { $0.dueMs <= nowMs }
        timers.removeAll { $0.dueMs <= nowMs }
        for timer in due where !timer.work.isCancelled { timer.work.perform() }
      }
    }

    // 1. Preconnect opens a socket with auth header WITHOUT sending SUBSCRIBE.
    pool.preconnect(endpointUrl: "wss://media.invalid/v1/media", authHeader: "Bearer pre-1", apiVersion: "1")
    queue.sync {}
    XCTAssertEqual(created.count, 1)
    XCTAssertEqual(sockets.count, 1)
    XCTAssertEqual(sockets[0].originalRequest?.value(forHTTPHeaderField: "Authorization"), "Bearer pre-1")
    XCTAssertEqual(sentSubscribes, 0)
    XCTAssertEqual(pool.pooledClientCountForTesting, 1)

    // 2. Subsequent subscribe adopts the preconnected client and open socket immediately.
    queue.sync {
      created[0].urlSession(.shared, webSocketTask: sockets[0], didOpenWithProtocol: nil)
    }
    let token = pool.subscribe(
      endpointUrl: "wss://media.invalid/v1/media",
      authHeader: "Bearer pre-1",
      apiVersion: "1",
      target: .browser(sessionId: "bsn_1", surfaceId: "tab_1"),
      mode: "control",
      viewLongSide: 1280,
      callbacks: MediaSubscriptionCallbacks(
        onState: { _ in }, onConfig: { _ in }, onFrame: { _, _ in }, onPoster: { _, _ in }
      )
    )
    queue.sync {}
    XCTAssertEqual(created.count, 1)
    XCTAssertEqual(sockets.count, 1)
    XCTAssertEqual(sentSubscribes, 1)

    // Unsubscribe returns to idle 15 s window, then idle timer evicts cleanly.
    token.unsubscribe()
    queue.sync {}
    advance(14_999)
    XCTAssertEqual(pool.pooledClientCountForTesting, 1)
    advance(1)
    XCTAssertEqual(pool.pooledClientCountForTesting, 0)

    // 3. Backgrounding closes idle preconnected clients immediately.
    pool.preconnect(endpointUrl: "wss://media.invalid/v1/media", authHeader: "Bearer pre-2", apiVersion: "1")
    queue.sync {}
    XCTAssertEqual(pool.pooledClientCountForTesting, 1)
    pool.closeIdleClients()
    queue.sync {}
    XCTAssertEqual(pool.pooledClientCountForTesting, 0)

    // 4. Logout (empty auth token) evicts an idle preconnected client immediately.
    pool.preconnect(endpointUrl: "wss://media.invalid/v1/media", authHeader: "Bearer pre-3", apiVersion: "1")
    queue.sync {}
    XCTAssertEqual(pool.pooledClientCountForTesting, 1)
    pool.preconnect(endpointUrl: "wss://media.invalid/v1/media", authHeader: "", apiVersion: "1")
    queue.sync {}
    XCTAssertEqual(pool.pooledClientCountForTesting, 0)
  }

  func testBurstDecodedCompletionsCoalesceIntoSingleHighestCumulativeAck() throws {
    let h = LinkHarness()
    var frames: [MediaFrameHeader] = []
    let token = h.subscribe(frames: { frames.append($0) })
    try h.open(stream: 7)
    try h.state(stream: 7, "live")
    for seq in UInt32(1)...5 {
      try h.frame(stream: 7, sequence: seq, key: seq == 1)
    }

    // Hold link queue while 5 frame completions arrive in a burst.
    let gate = DispatchSemaphore(value: 0)
    let entered = DispatchSemaphore(value: 0)
    h.queue.async {
      entered.signal()
      gate.wait()
    }
    entered.wait()

    for header in frames {
      token.decoded(header)
    }
    gate.signal()
    h.queue.sync {}

    // All 5 completions must coalesce into a single highest cumulative ACK (5).
    XCTAssertEqual(h.acks, [5])
  }

  func testCancelBetweenPoolAcquisitionAndBindNeverOrphansClientsOrLeaksIdleSockets() {
    let queue = DispatchQueue(label: "test.pool.cancel-race")
    var clients: [NativeMediaLinkClient] = []
    var sockets: [URLSessionWebSocketTask] = []
    var timers: [(dueMs: Int, work: DispatchWorkItem)] = []
    var nowMs = 0

    var cancelDuringFactory: (() -> Void)?
    let pool = NativeMediaLinkPool(queue: queue) { endpointUrl, authHeader, apiVersion, q, onEmpty in
      let client = NativeMediaLinkClient(
        endpointUrl: endpointUrl,
        authHeader: authHeader,
        apiVersion: apiVersion,
        queue: q,
        onEmpty: onEmpty
      )
      client.startSocketOverrideForTesting = { sockets.append($0) }
      client.schedule = { ms, work in timers.append((nowMs + ms, work)) }
      clients.append(client)
      cancelDuringFactory?()
      cancelDuringFactory = nil
      return client
    }

    func advance(_ ms: Int) {
      queue.sync {
        nowMs += ms
        let due = timers.filter { $0.dueMs <= nowMs }
        timers.removeAll { $0.dueMs <= nowMs }
        for timer in due where !timer.work.isCancelled { timer.work.perform() }
      }
    }

    let noopCallbacks = MediaSubscriptionCallbacks(
      onState: { _ in }, onConfig: { _ in }, onFrame: { _, _ in }, onPoster: { _, _ in }
    )

    // 1. Fresh client created in pool.subscribe, then token cancelled right before subscribeLocked binds:
    //    must immediately evict the empty client instead of leaking it in the pool.
    let gate1 = DispatchSemaphore(value: 0)
    let entered1 = DispatchSemaphore(value: 0)
    queue.async { entered1.signal(); gate1.wait() }
    entered1.wait()
    var firstToken: MediaSubscriptionToken?
    cancelDuringFactory = { firstToken?.unsubscribe() }
    firstToken = pool.subscribe(
      endpointUrl: "wss://media.invalid/v1/media",
      authHeader: "Bearer tok-1",
      apiVersion: "1",
      target: .browser(sessionId: "bsn_1", surfaceId: "tab_1"),
      mode: "control",
      viewLongSide: 1280,
      callbacks: noopCallbacks
    )
    gate1.signal()
    queue.sync {}
    XCTAssertEqual(clients.count, 1)
    XCTAssertEqual(sockets.count, 0)
    XCTAssertEqual(pool.pooledClientCountForTesting, 0)

    // 2. Existing idle preconnected client (same auth): subscribe cancels idle close timer, then
    //    token cancels right before bindLocked -> must re-arm 15 s idle close so socket closes & evicts.
    pool.preconnect(endpointUrl: "wss://media.invalid/v1/media", authHeader: "Bearer pre-same", apiVersion: "1")
    queue.sync {}
    XCTAssertEqual(pool.pooledClientCountForTesting, 1)
    let preconnectedSame = clients.last!
    queue.sync {
      preconnectedSame.urlSession(.shared, webSocketTask: sockets.last!, didOpenWithProtocol: nil)
    }
    let gate2 = DispatchSemaphore(value: 0)
    let entered2 = DispatchSemaphore(value: 0)
    queue.async { entered2.signal(); gate2.wait() }
    entered2.wait()
    var secondToken: MediaSubscriptionToken?
    preconnectedSame.beforeBindOverrideForTesting = {
      secondToken?.unsubscribe()
      preconnectedSame.beforeBindOverrideForTesting = nil
    }
    secondToken = pool.subscribe(
      endpointUrl: "wss://media.invalid/v1/media",
      authHeader: "Bearer pre-same",
      apiVersion: "1",
      target: .browser(sessionId: "bsn_1", surfaceId: "tab_1"),
      mode: "control",
      viewLongSide: 1280,
      callbacks: noopCallbacks
    )
    gate2.signal()
    queue.sync {}
    XCTAssertEqual(pool.pooledClientCountForTesting, 1)
    advance(14_999)
    XCTAssertEqual(pool.pooledClientCountForTesting, 1)
    advance(1)
    XCTAssertEqual(pool.pooledClientCountForTesting, 0)

    // 3. Existing idle preconnected client with CHANGED auth: updateAuthHeaderLocked(subscribing: true)
    //    closes the old socket without calling onEmpty, then token cancels right before bindLocked ->
    //    must immediately evict the socketless client from the pool.
    pool.preconnect(endpointUrl: "wss://media.invalid/v1/media", authHeader: "Bearer pre-old", apiVersion: "1")
    queue.sync {}
    XCTAssertEqual(pool.pooledClientCountForTesting, 1)
    let preconnectedChanged = clients.last!
    let gate3 = DispatchSemaphore(value: 0)
    let entered3 = DispatchSemaphore(value: 0)
    queue.async { entered3.signal(); gate3.wait() }
    entered3.wait()
    var thirdToken: MediaSubscriptionToken?
    preconnectedChanged.beforeBindOverrideForTesting = {
      thirdToken?.unsubscribe()
      preconnectedChanged.beforeBindOverrideForTesting = nil
    }
    thirdToken = pool.subscribe(
      endpointUrl: "wss://media.invalid/v1/media",
      authHeader: "Bearer pre-new",
      apiVersion: "1",
      target: .browser(sessionId: "bsn_1", surfaceId: "tab_1"),
      mode: "control",
      viewLongSide: 1280,
      callbacks: noopCallbacks
    )
    gate3.signal()
    queue.sync {}
    XCTAssertEqual(pool.pooledClientCountForTesting, 0)
  }

  func testLateOldStreamDecodedCallbackNeverOverwritesNewStreamProgressBeforeDrain() throws {
    let queue = DispatchQueue(label: "test.pool.per-stream-progress")
    var capturedClient: NativeMediaLinkClient?
    var sent: [MediaWireRecord] = []
    let pool = NativeMediaLinkPool(queue: queue) { _, authHeader, apiVersion, q, onEmpty in
      let client = NativeMediaLinkClient(
        endpointUrl: "",
        authHeader: authHeader,
        apiVersion: apiVersion,
        queue: q,
        onEmpty: onEmpty
      )
      client.socketOpen = true
      client.sendOverrideForTesting = { data in
        if let rec = try? MediaWire.decode(data) { sent.append(rec) }
      }
      capturedClient = client
      return client
    }

    var states: [MediaViewState] = []
    var frames: [MediaFrameHeader] = []
    let token = pool.subscribe(
      endpointUrl: "wss://media.invalid/v1/media",
      authHeader: "Bearer tok",
      apiVersion: "1",
      target: .browser(sessionId: "bsn_1", surfaceId: "tab_1"),
      mode: "control",
      viewLongSide: 1280,
      callbacks: MediaSubscriptionCallbacks(
        onState: { states.append($0) },
        onConfig: { _ in },
        onFrame: { header, _ in frames.append(header) },
        onPoster: { _, _ in }
      )
    )
    queue.sync {}
    let client = try XCTUnwrap(capturedClient)

    func latestRequestId() -> String {
      for rec in sent.reversed() {
        if case .subscribe(_, let body) = rec { return body.requestId }
      }
      return ""
    }

    // Stream 1 delivers frame seq 9.
    try queue.sync {
      client.handleRecordLocked(
        try MediaWire.encodeControl(
          type: .open,
          stream: 1,
          body: MediaOpenBody(sessionId: "bsn_1", surfaceId: "tab_1", codec: 1, requestId: latestRequestId())
        )
      )
      client.handleRecordLocked(
        try MediaWire.encodeControl(type: .state, stream: 1, body: MediaStateBody(state: "live", epoch: 1))
      )
      let oldHeader = MediaFrameHeader(
        flags: .key, codec: .h264AnnexB, stream: 1, epoch: 1, sequence: 9, keySequence: 9,
        payloadLength: 5, ptsMicros: 9_000, width: 1280, height: 800
      )
      client.handleRecordLocked(try MediaWire.encodeFrame(oldHeader, payload: Data([0, 0, 0, 1, 0x65])))

      // Stream switches to stream 2 (stale = true) and delivers seq 1.
      client.handleRecordLocked(
        try MediaWire.encodeControl(
          type: .open,
          stream: 2,
          body: MediaOpenBody(sessionId: "bsn_1", surfaceId: "tab_1", codec: 1, requestId: latestRequestId())
        )
      )
      client.handleRecordLocked(
        try MediaWire.encodeControl(type: .state, stream: 2, body: MediaStateBody(state: "live", epoch: 1))
      )
      let newHeader = MediaFrameHeader(
        flags: .key, codec: .h264AnnexB, stream: 2, epoch: 1, sequence: 1, keySequence: 1,
        payloadLength: 5, ptsMicros: 1_000, width: 1280, height: 800
      )
      client.handleRecordLocked(try MediaWire.encodeFrame(newHeader, payload: Data([0, 0, 0, 1, 0x65])))
    }
    XCTAssertEqual(frames.count, 2)
    XCTAssertEqual(states.last, MediaViewState(phase: .live, reason: nil, stale: true))

    // Hold link queue: new stream 2 decoded(seq: 1) arrives FIRST, then late old stream 1 decoded(seq: 9)
    // arrives BEFORE drain. Stream 1 must NOT overwrite stream 2's pending progress!
    let gate = DispatchSemaphore(value: 0)
    let entered = DispatchSemaphore(value: 0)
    queue.async { entered.signal(); gate.wait() }
    entered.wait()

    token.decoded(frames[1]) // stream 2, seq 1
    token.decoded(frames[0]) // late stream 1, seq 9
    gate.signal()
    queue.sync {}

    XCTAssertEqual(states.last, MediaViewState(phase: .live, reason: nil, stale: false))
    let acks = sent.compactMap { rec -> (UInt32, UInt32)? in
      if case .ack(let stream, _, let seq) = rec { return (stream, seq) }
      return nil
    }
    XCTAssertEqual(acks.count, 1)
    XCTAssertEqual(acks.first?.0, 2)
    XCTAssertEqual(acks.first?.1, 1)

    token.unsubscribe()
    queue.sync {}
  }

}
