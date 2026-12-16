import CoreGraphics
import CoreMedia
import ImageIO
import UniformTypeIdentifiers
import XCTest
@testable import PhoneDisplayCore

final class H264AccessUnitTests: XCTestCase {
  func testPreparedReplayDecodesTheKeyAndPresentsOnlyItsTail() throws {
    let fixtures = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../tests/native/fixtures")
    let key = try Data(contentsOf: fixtures.appendingPathComponent("lime-key-128x128.h264"))
    let delta = try Data(contentsOf: fixtures.appendingPathComponent("blue-delta-128x128.h264"))
    let builder = H264SampleBuilder()
    XCTAssertNil(delta.withUnsafeBytes { builder.build($0, key: false, pts: 0) })
    let first = try XCTUnwrap(key.withUnsafeBytes { builder.build($0, key: true, pts: 1, replayed: true) })
    let tail = try XCTUnwrap(delta.withUnsafeBytes { builder.build($0, key: false, pts: 2) })
    func hidden(_ sample: CMSampleBuffer) -> Bool {
      let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[String: Any]]
      return attachments?.first?[kCMSampleAttachmentKey_DoNotDisplay as String] as? Bool == true
    }
    XCTAssertTrue(hidden(first))
    XCTAssertFalse(hidden(tail))
    XCTAssertEqual(CMSampleBufferGetPresentationTimeStamp(tail).value, 2)
    builder.format = nil
    XCTAssertNil(delta.withUnsafeBytes { builder.build($0, key: false, pts: 3) })
  }

  func testSplitsParameterSetsAndWritesLengthPrefixedUnits() {
    let annexB: [UInt8] = [0, 0, 0, 1, 0x67, 1, 2, 0, 0, 1, 0x68, 3, 0, 0, 0, 1, 0x65, 4, 5, 6, 0, 0, 1, 0x06, 7]
    annexB.withUnsafeBytes { bytes in
      let unit = H264AccessUnit(bytes)
      XCTAssertEqual(unit.sps.map { Array(bytes[$0]) }, [0x67, 1, 2])
      XCTAssertEqual(unit.pps.map { Array(bytes[$0]) }, [0x68, 3])
      XCTAssertEqual(unit.sampleLength, 4 + 4 + 4 + 2)
      var sample = [UInt8](repeating: 0xEE, count: unit.sampleLength)
      sample.withUnsafeMutableBytes { unit.writeSample(from: bytes, into: $0) }
      XCTAssertEqual(sample, [0, 0, 0, 4, 0x65, 4, 5, 6, 0, 0, 0, 2, 0x06, 7])
    }
  }

  func testIgnoresEmptyUnitsAndBytesBeforeTheFirstStartCode() {
    let annexB: [UInt8] = [9, 9, 0, 0, 1, 0, 0, 1, 0x41, 8]
    annexB.withUnsafeBytes { bytes in
      let unit = H264AccessUnit(bytes)
      XCTAssertNil(unit.sps)
      XCTAssertEqual(unit.units.map { Array(bytes[$0]) }, [[0x41, 8]])
    }
  }
}

final class PictureLayoutTests: XCTestCase {
  private func layout() -> PictureLayout {
    PictureLayout(width: 8, height: 6, upscale: true, cornerRadius: 0)
  }

  func testLaysOutLikeTheSharedBrowserPresentation() {
    // Mirrors browserFrameContentRect: aspect-fit and centred; a crop never grows past native size.
    XCTAssertEqual(layout().rect(in: CGSize(width: 400, height: 600)), CGRect(x: 0, y: 150, width: 400, height: 300))
    var crop = layout()
    crop.upscale = false
    XCTAssertEqual(crop.rect(in: CGSize(width: 400, height: 600)), CGRect(x: 196, y: 297, width: 8, height: 6))
    crop.regionWidth = 0
    XCTAssertNil(crop.rect(in: CGSize(width: 400, height: 600)))
    XCTAssertNil(layout().rect(in: .zero))
  }

  func testRoundsOnlyAPictureThatFloatsFreeOfTheView() {
    var picture = layout()
    picture.cornerRadius = 15
    // Filling the width, it meets the sides square.
    XCTAssertEqual(picture.radius(in: CGSize(width: 400, height: 600)), 0)
    picture.upscale = false
    XCTAssertEqual(picture.radius(in: CGSize(width: 400, height: 600)), 15)
    XCTAssertEqual(picture.radius(in: CGSize(width: 8, height: 600)), 0)
    XCTAssertEqual(picture.radius(in: .zero), 0)
  }

  func testKeepsAPageAndItsPosterAtTheTopDuringReflow() {
    let bounds = CGSize(width: 400, height: 600)
    let poster = PictureLayout(width: 800, height: 600, upscale: true, cornerRadius: 0, browserPage: true)
    XCTAssertEqual(poster.rect(in: bounds), CGRect(x: 0, y: 0, width: 400, height: 300))
    let frame = MediaConfigBody(
      epoch: 1, codec: 1, viewportWidth: 400, viewportHeight: 600, captureWidth: 800,
      captureHeight: 1200, deviceScaleFactor: 2, geometryRevision: 2
    )
    let page = PictureLayout(width: 800, height: 1200, config: frame, upscale: true, cornerRadius: 0, browserPage: true)
    XCTAssertEqual(page.rect(in: bounds), CGRect(origin: .zero, size: bounds))
  }

  func testFitsAnUncroppedElectronViewportEvenWithADownscaledRaster() {
    let config = MediaConfigBody(
      epoch: 1, codec: 1, viewportWidth: 320, viewportHeight: 240, captureWidth: 159,
      captureHeight: 120, deviceScaleFactor: 1, geometryRevision: 3, captureRevision: 9
    )
    let picture = PictureLayout(width: 159, height: 120, config: config, upscale: true, cornerRadius: 0)
    XCTAssertTrue(picture.upscale)
    XCTAssertEqual(picture.rect(in: CGSize(width: 800, height: 600)), CGRect(x: 0, y: 0, width: 800, height: 600))
    XCTAssertEqual(picture.rect(in: CGSize(width: 160, height: 160)), CGRect(x: 0, y: 20, width: 160, height: 120))
  }

  func testKeepsAGenuineCropAtNativeSizeAndUsesRasterForDisplayWindows() {
    let crop = MediaConfigBody(
      epoch: 1, codec: 1, viewportWidth: 640, viewportHeight: 480, captureWidth: 159,
      captureHeight: 120, deviceScaleFactor: 1, geometryRevision: 3, captureRevision: 9,
      crop: MediaCropRect(x: 0, y: 0, width: 320, height: 240)
    )
    let picture = PictureLayout(width: 159, height: 120, config: crop, upscale: true, cornerRadius: 0, browserPage: true)
    XCTAssertFalse(picture.upscale)
    XCTAssertEqual(picture.rect(in: CGSize(width: 800, height: 600)), CGRect(x: 240, y: 180, width: 320, height: 240))

    let window = MediaConfigBody(
      epoch: 1, codec: 1, viewportWidth: 640, viewportHeight: 480, captureWidth: 320,
      captureHeight: 160, deviceScaleFactor: 1, geometryRevision: 3, displayWindow: true
    )
    let display = PictureLayout(width: 320, height: 160, config: window, upscale: true, cornerRadius: 0)
    XCTAssertEqual(display.rect(in: CGSize(width: 800, height: 600)), CGRect(x: 0, y: 100, width: 800, height: 400))
  }

  func testReportsMagnifiedPixelsUpToTheMediaLimit() {
    XCTAssertEqual(PictureLayout.viewLongSide(pixels: 750, zoomScale: 1), 750)
    XCTAssertEqual(PictureLayout.viewLongSide(pixels: 750, zoomScale: 3), 2250)
    XCTAssertEqual(PictureLayout.viewLongSide(pixels: 750, zoomScale: 0.5), 750)
    XCTAssertEqual(PictureLayout.viewLongSide(pixels: 750, zoomScale: .nan), 750)
    XCTAssertEqual(PictureLayout.viewLongSide(pixels: 1200, zoomScale: 4), 4096)
  }
}

final class PictureDecoderTests: XCTestCase {
  private func jpeg(width: Int, height: Int) throws -> Data {
    let context = try XCTUnwrap(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
    context.setFillColor(red: 1, green: 0, blue: 0, alpha: 1)
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    let image = try XCTUnwrap(context.makeImage())
    let data = NSMutableData()
    let destination = try XCTUnwrap(CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil))
    CGImageDestinationAddImage(destination, image, nil)
    XCTAssertTrue(CGImageDestinationFinalize(destination))
    return data as Data
  }

  func testDecodesOnlyTheDeclaredRaster() throws {
    let data = try jpeg(width: 32, height: 24)
    XCTAssertEqual(PictureDecoder.decode(data, width: 32, height: 24).map { [$0.width, $0.height] }, [32, 24])
    XCTAssertNil(PictureDecoder.decode(data, width: 24, height: 32))
    XCTAssertNil(PictureDecoder.decode(Data([0xFF, 0xD8, 0xFF]), width: 32, height: 24))
    // A header that declares the size but whose scan data is cut off never draws a partial picture.
    XCTAssertNil(PictureDecoder.decode(data.prefix(data.count / 2), width: 32, height: 24))
  }
}

final class VideoReadinessStateTests: XCTestCase {
  private func header(seq: UInt32, key: Bool) -> MediaFrameHeader {
    MediaFrameHeader(
      flags: key ? .key : [],
      codec: .h264AnnexB,
      stream: 1,
      epoch: 1,
      sequence: seq,
      keySequence: key ? seq : 1,
      payloadLength: 16,
      ptsMicros: UInt64(seq) * 1_000,
      width: 1280,
      height: 720
    )
  }

  func testReadinessQueueBuffersPFramesAcrossTransientBackpressureAndSupersedesOnIdr() {
    let queue = VideoReadinessQueue<String>(maxPending: 3)

    func entry(_ seq: UInt32, key: Bool) -> VideoReadinessQueue<String>.Entry {
      .init(gen: 1, fence: 0, header: header(seq: seq, key: key), config: nil, sample: "f\(seq)")
    }

    // Backpressure: layer not ready, queue buffers IDR + 2 P-frames without dropping.
    if case .queued(let released) = queue.enqueue(entry(1, key: true)) {
      XCTAssertTrue(released.isEmpty)
    } else { XCTFail("Expected queued") }
    if case .queued(let released) = queue.enqueue(entry(2, key: false)) {
      XCTAssertTrue(released.isEmpty)
    } else { XCTFail("Expected queued") }
    if case .queued(let released) = queue.enqueue(entry(3, key: false)) {
      XCTAssertTrue(released.isEmpty)
    } else { XCTFail("Expected queued") }
    XCTAssertEqual(queue.count, 3)

    // Draining while ready admits in strict FIFO order without breaking the P-frame chain.
    var admitted: [UInt32] = []
    var readyBudget = 2
    if case .drained(let items, let hasPending) = queue.drain(
      whileReady: {
        guard readyBudget > 0 else { return false }
        readyBudget -= 1
        return true
      },
      admit: { item in
        admitted.append(item.header.sequence)
        return true
      }
    ) {
      XCTAssertEqual(items.map(\.header.sequence), [1, 2])
      XCTAssertTrue(hasPending)
    } else { XCTFail("Expected drained") }
    XCTAssertEqual(admitted, [1, 2])

    // Newer IDR supersedes remaining queued delta frame and returns its credit.
    if case .queued(let released) = queue.enqueue(entry(4, key: true)) {
      XCTAssertEqual(released.map(\.header.sequence), [3])
    } else { XCTFail("Expected queued with superseded") }

    // Overflow on a delta frame returns all queued entries + incoming entry so credit is preserved.
    _ = queue.enqueue(entry(5, key: false))
    _ = queue.enqueue(entry(6, key: false))
    if case .overflow(let released) = queue.enqueue(entry(7, key: false)) {
      XCTAssertEqual(released.map(\.header.sequence), [4, 5, 6, 7])
    } else { XCTFail("Expected overflow") }
    XCTAssertTrue(queue.isEmpty)
  }

  func testThrottledKeyframeRequestSchedulesTrailingRetryAndCancelsWhenSatisfied() {
    var throttle = KeyframeRequestThrottle(minIntervalSeconds: 1.0)
    XCTAssertEqual(throttle.request(now: 10.0), .sendNow)

    // Second request 250ms later is throttled and schedules a trailing retry in 750ms.
    XCTAssertEqual(throttle.request(now: 10.25), .scheduleTrailing(afterSeconds: 0.75))
    // Third request while trailing is already armed does not duplicate timers.
    XCTAssertEqual(throttle.request(now: 10.5), .alreadyScheduled)

    // Trailing timer fires while still waiting -> sends KEYREQ and updates clock.
    XCTAssertTrue(throttle.fireTrailing(now: 11.0, stillWaiting: true))
    // Immediately throttled again for next 1.0s.
    XCTAssertEqual(throttle.request(now: 11.25), .scheduleTrailing(afterSeconds: 0.75))

    // Keyframe arrives before trailing retry -> cancels trailing retry cleanly.
    throttle.markSatisfied()
    XCTAssertFalse(throttle.fireTrailing(now: 12.0, stillWaiting: true))
  }

  func testLatestPictureDecodeGateBoundsToOneActiveOnePendingAndDiscardsLatePosters() {
    let gate = LatestPictureDecodeGate<String>()

    // First JPEG starts immediately.
    if case .startNow = gate.submit("jpeg-1", isPoster: false, hasLiveVideo: false) {} else {
      XCTFail("Expected startNow")
    }
    // Second JPEG queues as pending; third supersedes second and returns it for credit release.
    if case .queued(let superseded) = gate.submit("jpeg-2", isPoster: false, hasLiveVideo: false) {
      XCTAssertNil(superseded)
    } else { XCTFail("Expected queued") }
    if case .queued(let superseded) = gate.submit("jpeg-3", isPoster: false, hasLiveVideo: false) {
      XCTAssertEqual(superseded, "jpeg-2")
    } else { XCTFail("Expected superseded jpeg-2") }

    // A lower-priority poster must never evict a pending live JPEG frame.
    if case .dropped = gate.submit("poster-1", isPoster: true, hasLiveVideo: false) {} else {
      XCTFail("Expected poster dropped behind pending jpeg")
    }

    // Completing active advances directly to newest pending ("jpeg-3").
    XCTAssertEqual(gate.finishActive(), "jpeg-3")
    XCTAssertNil(gate.finishActive())
    XCTAssertFalse(gate.hasActive)

    // Late posters are always discarded once live video is active.
    if case .dropped = gate.submit("poster-late", isPoster: true, hasLiveVideo: true) {} else {
      XCTFail("Expected late poster dropped")
    }
  }

  private final class RecordingToken: MediaSubscriptionToken {
    var decodedSequences: [UInt32] = []
    var releasedSequences: [UInt32] = []
    var keyRequests = 0

    func decoded(_ header: MediaFrameHeader) { decodedSequences.append(header.sequence) }
    func released(_ header: MediaFrameHeader) { releasedSequences.append(header.sequence) }
    func requestKeyframe() { keyRequests += 1 }
    func setViewLongSide(_ longSide: Int) {}
    func unsubscribe() {}
  }

  private final class StrictQueueDisplayTarget: SampleBufferDisplayTarget {
    let queue: DispatchQueue
    var events: [String] = []
    var isReady = true
    var failed = false
    var needsFlush = false
    var clearFailOnFlush = false

    init(queue: DispatchQueue) {
      self.queue = queue
    }

    var isReadyForMoreMediaData: Bool {
      dispatchPrecondition(condition: .onQueue(queue))
      return isReady
    }

    var isFailed: Bool {
      dispatchPrecondition(condition: .onQueue(queue))
      return failed
    }

    var requiresFlushToResumeDecoding: Bool {
      dispatchPrecondition(condition: .onQueue(queue))
      return needsFlush
    }

    func enqueue(_ sample: CMSampleBuffer) {
      dispatchPrecondition(condition: .onQueue(queue))
      events.append("enqueue:\(CMSampleBufferGetPresentationTimeStamp(sample).value)")
    }

    func flush() {
      dispatchPrecondition(condition: .onQueue(queue))
      events.append("flush")
      needsFlush = false
      if clearFailOnFlush { failed = false }
    }

    func flushAndRemoveImage() {
      dispatchPrecondition(condition: .onQueue(queue))
      events.append("flushAndRemoveImage")
      needsFlush = false
    }

    func requestMediaDataWhenReady(
      on targetQueue: DispatchQueue, using block: @escaping @Sendable () -> Void
    ) {
      dispatchPrecondition(condition: .onQueue(queue))
      XCTAssertTrue(targetQueue === queue)
      events.append("requestMediaDataWhenReady")
    }

    func stopRequestingMediaData() {
      dispatchPrecondition(condition: .onQueue(queue))
      events.append("stopRequestingMediaData")
    }
  }

  func testVideoDisplayWorkerSerializesAllDisplayTargetCallsAndPreventsPostProtectedEnqueue() throws {
    let fixtures = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../tests/native/fixtures")
    let keyPayload = try Data(contentsOf: fixtures.appendingPathComponent("lime-key-128x128.h264"))
    let deltaPayload = try Data(contentsOf: fixtures.appendingPathComponent("blue-delta-128x128.h264"))

    let videoQueue = DispatchQueue(label: "test.video-display-worker")
    let target = StrictQueueDisplayTarget(queue: videoQueue)
    let worker = VideoDisplayWorker(displayTarget: target, videoQueue: videoQueue, now: { 10.0 })
    let token1 = RecordingToken()
    var enqueuedSequences: [UInt32] = []
    var clearedPictures: [UInt64] = []
    worker.onSamplesEnqueued = { entries in
      enqueuedSequences.append(contentsOf: entries.map(\.header.sequence))
    }
    worker.onRecoveryClearedPicture = { gen in
      clearedPictures.append(gen)
    }

    // 1. New generation with target switch clears image strictly on videoQueue.
    worker.resetForNewGeneration(gen: 1, canRender: true, flushMode: .flushAndRemoveImage)
    worker.attachToken(gen: 1, token: token1)
    let keyHeader = MediaFrameHeader(
      flags: .key, codec: .h264AnnexB, stream: 1, epoch: 1, sequence: 1, keySequence: 1,
      payloadLength: UInt32(keyPayload.count), ptsMicros: 1_000, width: 128, height: 128
    )
    let deltaHeader = MediaFrameHeader(
      flags: [], codec: .h264AnnexB, stream: 1, epoch: 1, sequence: 2, keySequence: 1,
      payloadLength: UInt32(deltaPayload.count), ptsMicros: 2_000, width: 128, height: 128
    )

    // 2. Enqueue pre-protected frame, then STATE: protected fence, then stale-fence frame:
    //    flushAndRemoveImage runs strictly after pre-protected enqueue, and stale-fence frame is rejected.
    worker.handleFrame(gen: 1, fence: 0, header: keyHeader, payload: keyPayload)
    worker.applyProtectedFence(gen: 1, fence: 1)
    worker.handleFrame(gen: 1, fence: 0, header: deltaHeader, payload: deltaPayload)
    videoQueue.sync {}

    XCTAssertEqual(target.events, ["flushAndRemoveImage", "enqueue:1000", "flushAndRemoveImage"])
    XCTAssertEqual(enqueuedSequences, [1])
    XCTAssertEqual(token1.releasedSequences, [2])

    // 3. Target switch (gen 2) with flushAndRemoveImage blocks stale gen 1 frames after flush.
    let token2 = RecordingToken()
    worker.resetForNewGeneration(gen: 2, canRender: true, flushMode: .flushAndRemoveImage)
    worker.attachToken(gen: 2, token: token2)
    worker.handleFrame(gen: 1, fence: 1, header: keyHeader, payload: keyPayload)
    worker.handleFrame(gen: 2, fence: 0, header: keyHeader, payload: keyPayload)
    videoQueue.sync {}

    XCTAssertEqual(
      target.events,
      ["flushAndRemoveImage", "enqueue:1000", "flushAndRemoveImage", "flushAndRemoveImage", "enqueue:1000"]
    )

    // 4. Recovery checks status on videoQueue; unrecoverable failure runs flushAndRemoveImage on videoQueue.
    videoQueue.sync { target.failed = true }
    worker.recover(gen: 2, onlyIfFailedOrNeedsFlush: true)
    videoQueue.sync {}
    XCTAssertEqual(clearedPictures, [2])
    XCTAssertEqual(target.events.suffix(2), ["flush", "flushAndRemoveImage"])
    XCTAssertEqual(token2.keyRequests, 1)

    // 5. Hidden flush and shutdown execute exclusively on videoQueue without touching target on caller thread.
    worker.flushForHidden()
    worker.shutdown(releaseTargetOnMain: false)
    videoQueue.sync {}
    XCTAssertEqual(target.events.suffix(3), ["flush", "stopRequestingMediaData", "flushAndRemoveImage"])
  }

  func testMalformedSampleNotifiesRecoveryBeforeFlushAndSteadyVideoGateFencesStaleRev() {
    let videoQueue = DispatchQueue(label: "test.malformed-sample-recovery")
    let target = StrictQueueDisplayTarget(queue: videoQueue)
    let worker = VideoDisplayWorker(displayTarget: target, videoQueue: videoQueue, now: { 10.0 })
    let gate = SteadyVideoGate()
    let token = RecordingToken()
    var recoveryGens: [UInt64] = []
    worker.onRecoveryStarted = { gen in
      gate.invalidate()
      recoveryGens.append(gen)
    }

    worker.resetForNewGeneration(gen: 3, canRender: true, flushMode: .flush)
    worker.attachToken(gen: 3, token: token)
    let revBefore = gate.currentRev()
    XCTAssertTrue(gate.markLive(gen: 3, fence: 0, config: nil, expectedRev: revBefore))
    XCTAssertTrue(gate.matches(gen: 3, fence: 0, config: nil))

    // Malformed keyframe payload fails sample construction -> must fire onRecoveryStarted
    // (invalidating SteadyVideoGate and bumping rev) before flushing displayTarget.
    let badKey = MediaFrameHeader(
      flags: .key, codec: .h264AnnexB, stream: 1, epoch: 1, sequence: 1, keySequence: 1,
      payloadLength: 4, ptsMicros: 1_000, width: 128, height: 128
    )
    worker.handleFrame(gen: 3, fence: 0, header: badKey, payload: Data([0xde, 0xad, 0xbe, 0xef]))
    videoQueue.sync {}

    XCTAssertEqual(recoveryGens, [3])
    XCTAssertFalse(gate.matches(gen: 3, fence: 0, config: nil))
    // A delayed main-thread completion holding the pre-invalidation rev cannot re-arm the gate.
    XCTAssertFalse(gate.markLive(gen: 3, fence: 0, config: nil, expectedRev: revBefore))
    XCTAssertFalse(gate.matches(gen: 3, fence: 0, config: nil))
    // A fresh sample captured at the post-invalidation rev can arm cleanly.
    let revAfter = gate.currentRev()
    XCTAssertNotEqual(revAfter, revBefore)
    XCTAssertTrue(gate.markLive(gen: 3, fence: 0, config: nil, expectedRev: revAfter))
    XCTAssertTrue(gate.matches(gen: 3, fence: 0, config: nil))
    XCTAssertEqual(token.releasedSequences, [1])
    XCTAssertEqual(token.keyRequests, 1)
    worker.shutdown(releaseTargetOnMain: false)
    videoQueue.sync {}
  }
}
