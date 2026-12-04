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
    let replayThroughHex: String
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

    // 7. REPLAY_THROUGH (12B + JSON)
    let replayData = dataFromHex(vectors.replayThroughHex)
    guard case .replayThrough(let replayStream, let replay) = try MediaWire.decode(replayData) else {
      return XCTFail("Expected REPLAY_THROUGH record")
    }
    XCTAssertEqual(replayStream, 0x01020304)
    XCTAssertEqual(replay.epoch, 3)
    XCTAssertEqual(replay.sequence, 14)
  }

  func testRejectsUnsupportedVersionForHardUpdateRequired() {
    var bad = MediaWire.encodeAck(stream: 1, epoch: 1, sequence: 1)
    bad[0] = 99
    XCTAssertThrowsError(try MediaWire.decode(bad)) { error in
      XCTAssertEqual(error as? MediaWireError, .unsupportedVersion(99))
    }
  }

  func testMediaLinkClientClearsLastConfigAndFiresStreamResetOnInstanceChangeAndClose() throws {
    let queue = DispatchQueue(label: "test.media-link-client")
    let client = NativeMediaLinkClient(
      endpointUrl: "",
      authHeader: "",
      apiVersion: "1",
      queue: queue,
      onEmpty: { _ in }
    )

    var resetCount = 0
    var receivedConfigs: [MediaConfigBody] = []
    let token1 = client.subscribeLocked(
      sessionId: "bsn_1",
      surfaceId: "tab_1",
      mode: "control",
      maxLongSide: 1280,
      callbacks: MediaSubscriptionCallbacks(
        onStatus: { _, _ in },
        onConfig: { cfg in receivedConfigs.append(cfg) },
        onReplayThrough: { _ in },
        onFrame: { _, _ in },
        onPoster: { _, _ in },
        onStreamReset: { resetCount += 1 }
      )
    )
    _ = token1

    // Open instance A and deliver CONFIG.
    let openA = try MediaWire.encodeControl(
      type: .open,
      stream: 1,
      body: MediaOpenBody(
        sessionId: "bsn_1",
        surfaceId: "tab_1",
        codec: MediaCodec.h264AnnexB.rawValue,
        requestId: "ios_sub_1",
        instanceId: "inst-A"
      )
    )
    client.handleRecordLocked(openA)
    let cfgA = MediaConfigBody(
      epoch: 0x00010001,
      codec: MediaCodec.h264AnnexB.rawValue,
      viewportWidth: 1280,
      viewportHeight: 800,
      captureWidth: 1280,
      captureHeight: 800,
      deviceScaleFactor: 1,
      geometryRevision: 1,
      captureRevision: 1,
      crop: nil
    )
    client.handleRecordLocked(try MediaWire.encodeControl(type: .config, stream: 1, body: cfgA))
    XCTAssertEqual(receivedConfigs.count, 1)
    XCTAssertEqual(resetCount, 0)

    // Same instanceId OPEN does NOT fire onStreamReset or clear lastConfig.
    client.handleRecordLocked(openA)
    XCTAssertEqual(resetCount, 0)

    // New instanceId OPEN fires onStreamReset and clears cached lastConfig.
    let openB = try MediaWire.encodeControl(
      type: .open,
      stream: 2,
      body: MediaOpenBody(
        sessionId: "bsn_1",
        surfaceId: "tab_1",
        codec: MediaCodec.h264AnnexB.rawValue,
        requestId: "ios_sub_1",
        instanceId: "inst-B"
      )
    )
    client.handleRecordLocked(openB)
    XCTAssertEqual(resetCount, 1)

    // A joining listener after instance reset does NOT receive stale cfgA.
    var joiner1Configs: [MediaConfigBody] = []
    let token2 = client.subscribeLocked(
      sessionId: "bsn_1",
      surfaceId: "tab_1",
      mode: "watch",
      maxLongSide: 640,
      callbacks: MediaSubscriptionCallbacks(
        onStatus: { _, _ in },
        onConfig: { cfg in joiner1Configs.append(cfg) },
        onReplayThrough: { _ in },
        onFrame: { _, _ in },
        onPoster: { _, _ in }
      )
    )
    _ = token2
    XCTAssertEqual(joiner1Configs.count, 0)

    // Deliver cfgB, then CLOSE -> fires onStreamReset and clears lastConfig again!
    let cfgB = MediaConfigBody(
      epoch: 0x00020001,
      codec: MediaCodec.h264AnnexB.rawValue,
      viewportWidth: 1440,
      viewportHeight: 900,
      captureWidth: 1440,
      captureHeight: 900,
      deviceScaleFactor: 1,
      geometryRevision: 2,
      captureRevision: 2,
      crop: nil
    )
    client.handleRecordLocked(try MediaWire.encodeControl(type: .config, stream: 2, body: cfgB))
    XCTAssertEqual(joiner1Configs.count, 1)

    let closeRec = try MediaWire.encodeControl(
      type: .close,
      stream: 2,
      body: MediaCloseBody(reason: "producer-lost", code: 1013, requestId: nil, tryAgain: true)
    )
    client.handleRecordLocked(closeRec)
    XCTAssertEqual(resetCount, 2)

    var joiner2Configs: [MediaConfigBody] = []
    let token3 = client.subscribeLocked(
      sessionId: "bsn_1",
      surfaceId: "tab_1",
      mode: "watch",
      maxLongSide: 640,
      callbacks: MediaSubscriptionCallbacks(
        onStatus: { _, _ in },
        onConfig: { cfg in joiner2Configs.append(cfg) },
        onReplayThrough: { _ in },
        onFrame: { _, _ in },
        onPoster: { _, _ in }
      )
    )
    _ = token3
    XCTAssertEqual(joiner2Configs.count, 0)
  }

  func testJoiningControlViewOmitsHaveDowngradingResubscribesWatchAndCaughtUpFires() throws {
    let queue = DispatchQueue(label: "test.media-link-client.demand")
    let client = NativeMediaLinkClient(
      endpointUrl: "",
      authHeader: "",
      apiVersion: "1",
      queue: queue,
      onEmpty: { _ in }
    )
    var sentRecords: [MediaWireRecord] = []
    client.socketOpen = true
    client.sendOverrideForTesting = { data in
      if let decoded = try? MediaWire.decode(data) {
        sentRecords.append(decoded)
      }
    }

    var watchCaughtUp: [UInt32] = []
    let watchToken = client.subscribeLocked(
      sessionId: "bsn_demand",
      surfaceId: "tab_demand",
      mode: "watch",
      maxLongSide: 480,
      callbacks: MediaSubscriptionCallbacks(
        onStatus: { _, _ in },
        onCaughtUp: { epoch in watchCaughtUp.append(epoch) },
        onConfig: { _ in },
        onReplayThrough: { _ in },
        onFrame: { _, _ in },
        onPoster: { _, _ in }
      )
    )
    guard case .subscribe(_, let initialSub)? = sentRecords.last else {
      return XCTFail("Expected initial SUBSCRIBE")
    }
    XCTAssertEqual(initialSub.mode, "watch")
    XCTAssertEqual(initialSub.maxLongSide, 480)
    XCTAssertNil(initialSub.have)

    // Host opens stream, sends CONFIG, STATE(live), and frame 1 so `have` is populated.
    client.handleRecordLocked(
      try MediaWire.encodeControl(
        type: .open,
        stream: 5,
        body: MediaOpenBody(
          sessionId: "bsn_demand",
          surfaceId: "tab_demand",
          codec: MediaCodec.h264AnnexB.rawValue,
          requestId: initialSub.requestId,
          instanceId: "inst-demand"
        )
      )
    )
    let cfg = MediaConfigBody(
      epoch: 7,
      codec: MediaCodec.h264AnnexB.rawValue,
      viewportWidth: 1280,
      viewportHeight: 800,
      captureWidth: 1280,
      captureHeight: 800,
      deviceScaleFactor: 1,
      geometryRevision: 1,
      captureRevision: 1,
      crop: nil
    )
    client.handleRecordLocked(try MediaWire.encodeControl(type: .config, stream: 5, body: cfg))
    client.handleRecordLocked(
      try MediaWire.encodeControl(
        type: .state,
        stream: 5,
        body: MediaStateBody(state: "live", epoch: 7)
      )
    )
    XCTAssertEqual(watchCaughtUp, [])
    let frameHeader = MediaFrameHeader(
      flags: .key,
      codec: .h264AnnexB,
      stream: 5,
      epoch: 7,
      sequence: 12,
      keySequence: 12,
      payloadLength: 4,
      ptsMicros: 1_000,
      width: 1280,
      height: 800
    )
    client.handleRecordLocked(try MediaWire.encodeFrame(frameHeader, payload: Data([0, 0, 0, 1])))

    // Caught-up STATE(live, caughtUp: true) notifies listeners with the exact epoch.
    client.handleRecordLocked(
      try MediaWire.encodeControl(
        type: .state,
        stream: 5,
        body: MediaStateBody(state: "live", epoch: 7, caughtUp: true)
      )
    )
    XCTAssertEqual(watchCaughtUp, [7])

    // Joining control view receives cached config AND sends SUBSCRIBE(mode: "control") WITHOUT `have`!
    var controlConfigs: [MediaConfigBody] = []
    let controlToken = client.subscribeLocked(
      sessionId: "bsn_demand",
      surfaceId: "tab_demand",
      mode: "control",
      maxLongSide: 1920,
      callbacks: MediaSubscriptionCallbacks(
        onStatus: { _, _ in },
        onConfig: { c in controlConfigs.append(c) },
        onReplayThrough: { _ in },
        onFrame: { _, _ in },
        onPoster: { _, _ in }
      )
    )
    XCTAssertEqual(controlConfigs, [cfg])
    guard case .subscribe(_, let upgradeSub)? = sentRecords.last else {
      return XCTFail("Expected upgrade SUBSCRIBE")
    }
    XCTAssertEqual(upgradeSub.mode, "control")
    XCTAssertEqual(upgradeSub.maxLongSide, 1920)
    XCTAssertNil(upgradeSub.have)

    // Host replays frame 12 under the upgraded subscription so `have` is set again.
    client.handleRecordLocked(
      try MediaWire.encodeControl(
        type: .open,
        stream: 5,
        body: MediaOpenBody(
          sessionId: "bsn_demand",
          surfaceId: "tab_demand",
          codec: MediaCodec.h264AnnexB.rawValue,
          requestId: upgradeSub.requestId,
          instanceId: "inst-demand"
        )
      )
    )
    client.handleRecordLocked(try MediaWire.encodeFrame(frameHeader, payload: Data([0, 0, 0, 1])))

    // Control view leaves while watch remains -> re-sends SUBSCRIBE(mode: "watch", maxLongSide: 480) WITH `have`!
    client.unsubscribeTokenLocked(controlToken)
    guard case .subscribe(_, let downgradeSub)? = sentRecords.last else {
      return XCTFail("Expected downgrade SUBSCRIBE")
    }
    XCTAssertEqual(downgradeSub.mode, "watch")
    XCTAssertEqual(downgradeSub.maxLongSide, 480)
    XCTAssertEqual(
      downgradeSub.have,
      MediaHaveCursor(epoch: 7, sequence: 12, instanceId: "inst-demand")
    )

    // Last watch leaves -> sends UNSUBSCRIBE.
    client.unsubscribeTokenLocked(watchToken)
    guard case .unsubscribe = sentRecords.last else {
      return XCTFail("Expected UNSUBSCRIBE when last listener leaves")
    }
  }
}
