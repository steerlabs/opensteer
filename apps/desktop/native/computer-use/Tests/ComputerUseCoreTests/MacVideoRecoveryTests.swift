import AppKit
import ApplicationServices
import CoreMedia
import CoreVideo
import Darwin
import ImageIO
import ScreenCaptureKit
import VideoToolbox
import XCTest
@testable import ComputerUseCore

final class MacVideoRecoveryTests: XCTestCase {
  func testWakeCannotLiftAnotherSessionsProtection() {
    var state = MacWindowVideoRegistry.PowerState()
    XCTAssertNil(state.protection)
    state.apply(NSWorkspace.screensDidSleepNotification)
    XCTAssertEqual(state.protection, "screen-off")
    state.apply(NSWorkspace.sessionDidResignActiveNotification)
    state.apply(NSWorkspace.willSleepNotification)
    state.apply(NSWorkspace.screensDidWakeNotification)
    state.apply(NSWorkspace.didWakeNotification)
    XCTAssertEqual(state.protection, "locked-screen")
    state.apply(NSWorkspace.screensDidSleepNotification)
    state.apply(NSWorkspace.sessionDidBecomeActiveNotification)
    XCTAssertEqual(state.protection, "screen-off")
    state.apply(NSWorkspace.screensDidWakeNotification)
    XCTAssertNil(state.protection)
  }

  @MainActor
  private func fixture(authority: @escaping @Sendable () -> Bool = { true },
    protection: @escaping @Sendable () -> String? = { nil },
    uptime: @escaping @Sendable () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
    makeEncoder: @escaping MacWindowVideoProducer.EncoderFactory = { width, height, _, _, output, refcon in
      MacVideoRecoveryTests.makeTestEncoder(width, height, output, refcon)
    }) async
    -> (MacWindowVideoProducer, MacVideoBinding, Locked<[MacVideoState]>) {
    let binding = await Task { @WorkActor in
      MacVideoBinding(OwnerViewWindow.Binding(target: CaptureTarget(observationId: "fixture",
        app: AppIdentity(bundleId: "fixture", displayName: "Fixture", teamId: nil),
        process: ProcessStamp.of(getpid())!, windowID: 1, publicWindowId: "win_00000000-0000-4000-8000-000000000042"),
        element: AXUIElementCreateApplication(getpid())))
    }.value
    let states = Locked<[MacVideoState]>([])
    let producer = MacWindowVideoProducer(id: "stream", binding: binding,
      operations: SerialTaskChain(), authority: authority, systemProtection: protection,
      makeEncoder: makeEncoder, uptime: uptime,
      onState: { state in states.withLock { $0.append(state) } })
    return (producer, binding, states)
  }

  private static func makeTestEncoder(
    _ width: Int, _ height: Int, _ output: @escaping VTCompressionOutputCallback,
    _ refcon: UnsafeMutableRawPointer?
  ) -> VTCompressionSession? {
    var session: VTCompressionSession?
    guard VTCompressionSessionCreate(allocator: nil, width: Int32(width), height: Int32(height),
      codecType: kCMVideoCodecType_H264, encoderSpecification: nil, imageBufferAttributes: nil,
      compressedDataAllocator: nil, outputCallback: output, refcon: refcon,
      compressionSessionOut: &session) == noErr, let session else { return nil }
    guard
      VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AllowFrameReordering,
        value: kCFBooleanFalse) == noErr,
      VTSessionSetProperty(session, key: kVTCompressionPropertyKey_RealTime,
        value: kCFBooleanTrue) == noErr
    else {
      VTCompressionSessionInvalidate(session)
      return nil
    }
    return session
  }

  /// Every block the encoding queue was given before now has run.
  @MainActor
  private func settle(_ producer: MacWindowVideoProducer) async {
    await withCheckedContinuation { continuation in producer.queue.async { continuation.resume() } }
  }

  @MainActor
  func testAProtectedSpellIsNoEncoderSilenceButAStuckQueueStillFails() async {
    let clock = Locked<TimeInterval>(0)
    let protection = Locked<String?>("locked-screen")
    let (producer, _, states) = await fixture(
      protection: { protection.current }, uptime: { clock.current })
    defer { producer.stop() }
    // Ten seconds locked: every lifecycle pass still hears from the encoding queue.
    for second in 1...10 {
      clock.withLock { $0 = TimeInterval(second) }
      producer.checkLifecycle()
      await settle(producer)
    }
    XCTAssertEqual(states.current.last?.state, "protected")
    protection.withLock { $0 = nil }
    clock.withLock { $0 = 11 }
    producer.checkLifecycle()
    await settle(producer)
    XCTAssertFalse(producer.ended, "Unlocking after a long protected spell must not end the view")
    XCTAssertTrue(states.current.allSatisfy { $0.state != "failed" })

    // A queue that stops answering fails the view even while it is protected.
    protection.withLock { $0 = "locked-screen" }
    let release = DispatchSemaphore(value: 0)
    producer.queue.async { release.wait() }
    defer { release.signal() }
    for second in 12...18 {
      clock.withLock { $0 = TimeInterval(second) }
      producer.checkLifecycle()
    }
    XCTAssertTrue(producer.ended)
    XCTAssertEqual(states.current.last?.state, "failed")
    XCTAssertEqual(states.current.last?.reason, "encoder-failed")
  }

  @MainActor
  func testEncoderPreparationAttemptsTheWinningFallbackOnce() async throws {
    let lowLatencyAttempts = Locked<[Bool]>([])
    let (producer, _, _) = await fixture(makeEncoder: { width, height, _, configuration, output, refcon in
      lowLatencyAttempts.withLock { $0.append(configuration.lowLatency) }
      guard !configuration.lowLatency else { return nil }
      return Self.makeTestEncoder(width, height, output, refcon)
    })
    defer { producer.stop() }
    producer.configureRate(maxFps: 30, mode: .negotiated(cap: nil))

    try await producer.prepareEncoder(width: 320, height: 240)

    XCTAssertEqual(lowLatencyAttempts.current, [true, false])
  }

  @MainActor
  func testSlowEncoderPreparationKeepsTheEncodingQueueHealthy() async throws {
    let clock = Locked<TimeInterval>(0)
    let entered = expectation(description: "encoder factory entered")
    let release = DispatchSemaphore(value: 0)
    let (producer, _, states) = await fixture(uptime: { clock.current }) {
      width, height, _, _, output, refcon in
      entered.fulfill()
      guard release.wait(timeout: .now() + 5) == .success else { return nil }
      return Self.makeTestEncoder(width, height, output, refcon)
    }
    defer { release.signal(); producer.stop() }
    let preparing = Task { try await producer.prepareEncoder(width: 320, height: 240) }
    await fulfillment(of: [entered], timeout: 2)

    for second in [4.0, 8.0, 12.0] {
      clock.withLock { $0 = second }
      producer.checkLifecycle()
      let responsive = expectation(description: "encoding queue responded at \(second)")
      producer.queue.async { responsive.fulfill() }
      await fulfillment(of: [responsive], timeout: 1)
    }
    XCTAssertFalse(producer.ended)
    XCTAssertTrue(states.current.allSatisfy { $0.state != "failed" })

    release.signal()
    try await preparing.value
  }

  @MainActor
  func testStopWhileCreatingAnEncoderInvalidatesTheLateSession() async throws {
    let entered = expectation(description: "encoder factory entered")
    let release = DispatchSemaphore(value: 0)
    let created = Locked<VTCompressionSession?>(nil)
    let (producer, _, states) = await fixture(makeEncoder: { width, height, _, _, output, refcon in
      entered.fulfill()
      guard release.wait(timeout: .now() + 5) == .success else { return nil }
      let session = Self.makeTestEncoder(width, height, output, refcon)
      created.withLock { $0 = session }
      return session
    })
    defer { release.signal(); producer.stop() }
    let preparing = Task { try await producer.prepareEncoder(width: 320, height: 240) }
    await fulfillment(of: [entered], timeout: 2)

    let stopped = expectation(description: "stop returned and the encoding queue drained")
    DispatchQueue.global().async {
      producer.stop()
      producer.queue.async { stopped.fulfill() }
    }
    await fulfillment(of: [stopped], timeout: 1)
    XCTAssertTrue(producer.ended)
    XCTAssertEqual(states.current.map(\.state), ["stopped"])

    release.signal()
    try await preparing.value
    let session = try XCTUnwrap(created.current)
    XCTAssertEqual(
      VTSessionSetProperty(session, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue),
      kVTInvalidSessionErr)
    XCTAssertEqual(states.current.map(\.state), ["stopped"])
  }

  @MainActor
  func testPlanInvalidationKeepsTheExactViewRecoverable() async {
    for message in ["This window's ownership changed; observe again.",
                    "This app changed while it was being observed."] {
      let (producer, binding, states) = await fixture()
      defer { producer.stop() }
      for _ in 0..<3 {
        producer.startFailed(HelperError(.staleObservation, message), operation: "plan")
        XCTAssertFalse(producer.ended, "A stale plan must not permanently end the view")
        XCTAssertTrue(producer.needsResume, "The lifecycle pass must plan again, even before a first frame")
        XCTAssertFalse(producer.hasFrame)
        XCTAssertNil(producer.inputMap, "No input may use an invalidated capture plan")
        XCTAssertTrue(states.current.allSatisfy { $0.state != "failed" })
        XCTAssertTrue(states.current.allSatisfy { $0.state != "protected" })
        XCTAssertTrue(producer.binding === binding, "Recovery must keep the exact window binding")
      }
    }
  }

  @MainActor
  func testDefinitiveWindowLossAndOtherFailuresRemainTerminal() async {
    for error in [SessionWindows.closed,
                  HelperError(.unsupported, "Capture is unsupported")] {
      let (producer, _, states) = await fixture()
      producer.startFailed(error, operation: "plan")
      XCTAssertTrue(producer.ended)
      XCTAssertFalse(producer.needsResume)
      XCTAssertNil(producer.inputMap)
      XCTAssertEqual(states.current.last?.state, "failed")
      if error == SessionWindows.closed { XCTAssertEqual(states.current.last?.reason, "window-closed") }
    }
    let (producer, binding, states) = await fixture()
    binding.window.liveness.close()
    producer.startFailed(HelperError(.staleObservation, "Association changed"), operation: "plan")
    XCTAssertTrue(producer.ended)
    XCTAssertFalse(producer.needsResume)
    XCTAssertEqual(states.current.last?.reason, "window-closed")
  }

  @MainActor
  func testGenerationsAreSharedAcrossCaptures() async {
    let (first, _, _) = await fixture()
    let firstGeneration = first.generation
    first.stop()
    let (second, _, _) = await fixture()
    defer { second.stop() }
    XCTAssertGreaterThan(second.generation, firstGeneration)
    let secondGeneration = second.generation
    second.invalidateProfile()
    XCTAssertGreaterThan(second.generation, secondGeneration)
  }

  @MainActor
  private func open(
    _ producer: MacWindowVideoProducer, width: Int, height: Int,
    streamUpdater: MacWindowVideoProducer.StreamUpdater? = nil
  ) async throws -> OwnerSampleFence.Incarnation {
    let root = WindowIdentity(windowID: 1, title: nil,
      frame: CGRect(x: 0, y: 0, width: width, height: height))
    let entry = AppWindows.Entry(window: ObservedWindow(windowID: 1, frame: root.frame),
      layer: 0, onScreen: true, alpha: 1)
    let group = WindowGroup(revision: 0, root: root, members: [entry], crop: root.frame,
      displayID: nil, nativeScale: 1, alone: true, blockedBy: [],
      signature: .init(associated: [1], windows: [entry], modalIDs: [], blockers: [], focused: 1,
        menuBarOpen: false, hidden: false, lifecycle: 0))
    try await producer.prepareEncoder(width: width, height: height)
    return try XCTUnwrap(producer.beginPublication(generation: producer.generation,
      revision: producer.binding.window.lifecycleRevision,
      topology: group, composition: .init(windowIDs: [1], displayID: nil, crop: root.frame),
      raster: MacVideoRaster(source: root.frame.size, cropLongSide: CGFloat(width), nativeScale: 2),
      streamTemplate: .init(sourceRect: .zero, scalesToFit: true, showsCursor: false,
        captureResolution: .best, capturesAudio: false, queueDepth: 3,
        pixelFormat: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange),
      streamUpdater: streamUpdater, streamFps: 60))
  }

  private func submit(
    _ producer: MacWindowVideoProducer, width: Int, height: Int,
    incarnation: OwnerSampleFence.Incarnation
  ) throws {
    var buffer: CVPixelBuffer?
    XCTAssertEqual(CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
      nil, &buffer), kCVReturnSuccess)
    let pixels = try XCTUnwrap(buffer)
    CVPixelBufferLockBaseAddress(pixels, [])
    for plane in 0..<CVPixelBufferGetPlaneCount(pixels) {
      memset(CVPixelBufferGetBaseAddressOfPlane(pixels, plane), 0x84,
        CVPixelBufferGetBytesPerRowOfPlane(pixels, plane) * CVPixelBufferGetHeightOfPlane(pixels, plane))
    }
    CVPixelBufferUnlockBaseAddress(pixels, [])
    producer.queue.sync {
      producer.acceptSample(pixels, pts: CMTime(value: 1, timescale: 30), incarnation: incarnation)
    }
  }

  private func attach(_ producer: MacWindowVideoProducer) throws -> (IPCConnection, Int32) {
    var pair: [Int32] = [0, 0]
    XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &pair), 0)
    let connection = IPCConnection(id: 1, fileDescriptor: pair[0], onFrame: { _, _ in }, onClose: { _ in })
    try producer.attach(connection)
    connection.enableMedia()
    return (connection, pair[1])
  }

  private func readRecord(_ fd: Int32, waitMs: Int32 = 1000) throws -> ([String: Any], Data)? {
    var ready = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
    guard poll(&ready, 1, waitMs) == 1 else { return nil }
    var prefix = [UInt8](repeating: 0, count: 4)
    XCTAssertEqual(recv(fd, &prefix, 4, MSG_WAITALL), 4)
    let size = prefix.reduce(0) { ($0 << 8) | Int($1) }
    guard size > 4 else { return nil }
    var body = [UInt8](repeating: 0, count: size)
    XCTAssertEqual(recv(fd, &body, size, MSG_WAITALL), size)
    let length = body.prefix(4).reduce(0) { ($0 << 8) | Int($1) }
    let header = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(body[4..<(4 + length)])) as? [String: Any])
    return (header, Data(body[(4 + length)...]))
  }

  @MainActor
  func testResizeStartsANewGenerationWithAKeyframeAndNoProtection() async throws {
    let (producer, _, states) = await fixture()
    let (connection, fd) = try attach(producer)
    defer { producer.stop(); connection.close(); Darwin.close(fd) }
    let first = try await open(producer, width: 320, height: 240)
    try submit(producer, width: 320, height: 240, incarnation: first)
    let (initial, _) = try XCTUnwrap(readRecord(fd))
    XCTAssertEqual(initial["key"] as? Bool, true)
    XCTAssertEqual(producer.inputMap?.generation, initial["generation"] as? Int)

    try submit(producer, width: 320, height: 160, incarnation: first)
    XCTAssertTrue(producer.needsResume)
    XCTAssertNil(producer.inputMap)
    let second = try await open(producer, width: 320, height: 160)
    try submit(producer, width: 320, height: 240, incarnation: first)
    try submit(producer, width: 320, height: 160, incarnation: second)
    let (resized, _) = try XCTUnwrap(readRecord(fd))
    XCTAssertEqual(resized["generation"] as? Int, producer.generation)
    XCTAssertGreaterThan(try XCTUnwrap(resized["generation"] as? Int),
      try XCTUnwrap(initial["generation"] as? Int))
    XCTAssertEqual(resized["key"] as? Bool, true)
    XCTAssertEqual(resized["height"] as? Int, 160)
    XCTAssertEqual(producer.inputMap?.generation, resized["generation"] as? Int)
    XCTAssertEqual(states.current.map(\.state), ["starting", "live", "starting", "live"])
  }

  @MainActor
  func testQuietSampleProducesOneBoundedPosterAndRefreshReplaysItAsAVideoKey() async throws {
    let (producer, _, _) = await fixture()
    let (connection, fd) = try attach(producer)
    defer { producer.stop(); connection.close(); Darwin.close(fd) }
    let incarnation = try await open(producer, width: 960, height: 720)
    producer.refresh()
    try submit(producer, width: 960, height: 720, incarnation: incarnation)
    let (initial, _) = try XCTUnwrap(readRecord(fd))
    XCTAssertEqual(initial["key"] as? Bool, true)
    producer.acknowledge(try XCTUnwrap(initial["sequence"] as? Int))

    let (header, jpeg) = try XCTUnwrap(readRecord(fd, waitMs: 1500))
    XCTAssertEqual(Set(header.keys), ["streamId", "generation", "poster", "width", "height"])
    XCTAssertEqual(header["streamId"] as? String, producer.id)
    XCTAssertEqual(header["generation"] as? Int, producer.generation)
    XCTAssertEqual(header["poster"] as? String, "jpeg")
    XCTAssertEqual(header["width"] as? Int, 640)
    XCTAssertEqual(header["height"] as? Int, 480)
    XCTAssertLessThanOrEqual(jpeg.count, 512 * 1024)
    let source = try XCTUnwrap(CGImageSourceCreateWithData(jpeg as CFData, nil))
    let image = try XCTUnwrap(CGImageSourceCreateImageAtIndex(source, 0, nil))
    XCTAssertEqual(image.width, 640)
    XCTAssertEqual(image.height, 480)

    producer.refresh()
    let (refreshed, _) = try XCTUnwrap(readRecord(fd))
    XCTAssertEqual(refreshed["generation"] as? Int, producer.generation)
    XCTAssertEqual(refreshed["key"] as? Bool, true)
    XCTAssertGreaterThan(try XCTUnwrap(refreshed["sequence"] as? Int),
      try XCTUnwrap(initial["sequence"] as? Int))
    XCTAssertGreaterThanOrEqual(try XCTUnwrap(refreshed["ptsUs"] as? Int),
      try XCTUnwrap(initial["ptsUs"] as? Int))
    XCTAssertNil(try readRecord(fd, waitMs: 1100), "Refreshing must not schedule another poster")
  }

  @MainActor
  func testProtectionPurgesRetainedPixelsAndPendingPosters() async throws {
    let protection = Locked<String?>(nil)
    let (producer, _, states) = await fixture(protection: { protection.current })
    let (connection, fd) = try attach(producer)
    defer { producer.stop(); connection.close(); Darwin.close(fd) }
    for reason in ["minimized", "locked-screen", "permission-required"] {
      let incarnation = try await open(producer, width: 320, height: 240)
      producer.refresh()
      try submit(producer, width: 320, height: 240, incarnation: incarnation)
      let (frame, _) = try XCTUnwrap(readRecord(fd))
      let generation = try XCTUnwrap(frame["generation"] as? Int)
      protection.withLock { $0 = reason }
      XCTAssertFalse(producer.checkAvailability())
      XCTAssertEqual(states.current.last?.state, "protected")
      XCTAssertEqual(states.current.last?.reason, reason)
      XCTAssertEqual(states.current.last?.generation, generation)
      XCTAssertTrue(producer.needsResume)
      XCTAssertNil(producer.inputMap)
      protection.withLock { $0 = nil }
      _ = try await open(producer, width: 320, height: 240)
      producer.refresh()
      try submit(producer, width: 320, height: 240, incarnation: incarnation)
      XCTAssertNil(try readRecord(fd, waitMs: 1100), "Purged pixels must not produce a key or poster")
    }
  }

  @MainActor
  func testStopDeadlineAndRevocationFenceLateInvalidations() async {
    for reason in ["sharing-stopped", "capture-timeout", "permission-required"] {
      let (producer, _, states) = await fixture()
      producer.startFailed(HelperError(.staleObservation, "Association changed"), operation: "plan")
      XCTAssertTrue(producer.needsResume)
      producer.stop(reason: reason, failed: reason != "sharing-stopped")
      let count = states.current.count
      producer.startFailed(HelperError(.staleObservation, "Association changed again"), operation: "plan")
      XCTAssertTrue(producer.ended)
      XCTAssertFalse(producer.needsResume)
      XCTAssertEqual(states.current.count, count, "Late planning must not revive a terminal view")
      XCTAssertEqual(states.current.last?.reason, reason)
    }
    let (producer, _, states) = await fixture(authority: { false })
    producer.startFailed(HelperError(.staleObservation, "Association changed"), operation: "plan")
    XCTAssertTrue(producer.ended)
    XCTAssertFalse(producer.needsResume)
    XCTAssertEqual(states.current.last?.reason, "owner-ended")
  }

  @MainActor
  func testNextEncodePtsUsesRealWallClockDeltaOnReencode() async throws {
    let base = CMTime(value: 1_000_000, timescale: 1_000_000)
    // Forward motion PTS passes through unchanged.
    let forward = MacWindowVideoProducer.nextEncodePts(
      capturePts: CMTime(value: 1_033_333, timescale: 1_000_000),
      previousPts: base,
      previousSubmissionAt: 10.0,
      now: 10.033)
    XCTAssertEqual(CMTimeConvertScale(forward, timescale: 1_000_000, method: .default).value, 1_033_333)

    // Same-PTS re-encode after 250ms advances by 250_000us (not +1ms).
    let reencoded = MacWindowVideoProducer.nextEncodePts(
      capturePts: base, previousPts: base, previousSubmissionAt: 10.0, now: 10.25)
    XCTAssertEqual(CMTimeConvertScale(reencoded, timescale: 1_000_000, method: .default).value, 1_250_000)

    // Immediate retry clamps floor to 1/60s (~16_667us).
    let floored = MacWindowVideoProducer.nextEncodePts(
      capturePts: base, previousPts: base, previousSubmissionAt: 10.0, now: 10.001)
    XCTAssertEqual(CMTimeConvertScale(floored, timescale: 1_000_000, method: .default).value, 1_016_667)

    // Long idle refresh clamps ceiling to 1.0s (1_000_000us).
    let capped = MacWindowVideoProducer.nextEncodePts(
      capturePts: base, previousPts: base, previousSubmissionAt: 10.0, now: 15.0)
    XCTAssertEqual(CMTimeConvertScale(capped, timescale: 1_000_000, method: .default).value, 2_000_000)

    // End-to-end refresh with advancing clock emits real elapsed ΔPTS on the wire.
    let clock = Locked<TimeInterval>(10.0)
    let (producer, _, _) = await fixture(uptime: { clock.current })
    let (connection, fd) = try attach(producer)
    defer { producer.stop(); connection.close(); Darwin.close(fd) }
    let incarnation = try await open(producer, width: 320, height: 240)
    try submit(producer, width: 320, height: 240, incarnation: incarnation)
    let (first, _) = try XCTUnwrap(readRecord(fd))
    let firstPts = try XCTUnwrap(first["ptsUs"] as? Int)
    producer.acknowledge(try XCTUnwrap(first["sequence"] as? Int))

    clock.withLock { $0 = 10.3 }
    producer.refresh()
    let (refreshed, _) = try XCTUnwrap(readRecord(fd))
    let refreshedPts = try XCTUnwrap(refreshed["ptsUs"] as? Int)
    XCTAssertEqual(refreshedPts - firstPts, 300_000, accuracy: 2_000)
  }

  @MainActor
  func testResizeReversalWhileBuildingKeepsTheInstalledEncoder() async throws {
    let building = expectation(description: "building 1920")
    let release = DispatchSemaphore(value: 0)
    let (producer, _, _) = await fixture(makeEncoder: { width, height, _, _, output, refcon in
      if width == 1920 {
        building.fulfill()
        guard release.wait(timeout: .now() + 5) == .success else { return nil }
      }
      return Self.makeTestEncoder(width, height, output, refcon)
    })
    let (connection, fd) = try attach(producer)
    defer { release.signal(); producer.stop(); connection.close(); Darwin.close(fd) }
    producer.configureRate(maxFps: 60, mode: .negotiated(cap: nil))
    let updated = expectation(description: "latest cadence applied after construction")
    let incarnation = try await open(producer, width: 1280, height: 720) { config in
      XCTAssertEqual(config.width, 1280)
      XCTAssertEqual(config.minimumFrameInterval.timescale, 15)
      updated.fulfill()
    }
    let generation = producer.generation
    producer.resize(maxLongSide: 1920)
    await fulfillment(of: [building], timeout: 2)
    producer.resize(maxLongSide: 1280)
    // This cadence change runs on the same stream lane, after the suspended build.
    producer.setLinkCap(800_000)
    await settle(producer)
    release.signal()
    await fulfillment(of: [updated], timeout: 2)
    XCTAssertEqual(producer.generation, generation)
    try submit(producer, width: 1280, height: 720, incarnation: incarnation)
    let (header, _) = try XCTUnwrap(readRecord(fd))
    XCTAssertEqual(header["width"] as? Int, 1280)
  }

  @MainActor
  func testCapDropDuringResizeRetargetsTheReplacementBeforeUpdatingTheStream() async throws {
    let building = expectation(description: "building at the original rate")
    let release = DispatchSemaphore(value: 0)
    let replacement = Locked<VTCompressionSession?>(nil)
    let (producer, _, _) = await fixture(makeEncoder: { width, height, plan, _, output, refcon in
      let session = Self.makeTestEncoder(width, height, output, refcon)
      if width == 1920 {
        XCTAssertGreaterThan(plan.bitrate, 800_000)
        replacement.withLock { $0 = session }
        building.fulfill()
        guard release.wait(timeout: .now() + 5) == .success else { return nil }
      }
      return session
    })
    defer { release.signal(); producer.stop() }
    producer.configureRate(maxFps: 60, mode: .negotiated(cap: nil))
    let updated = expectation(description: "new raster at capped rate")
    _ = try await open(producer, width: 1280, height: 720) { config in
      XCTAssertEqual(config.width, 1920)
      XCTAssertEqual(config.minimumFrameInterval.timescale, 10)
      updated.fulfill()
    }
    producer.resize(maxLongSide: 1920)
    await fulfillment(of: [building], timeout: 2)
    producer.setLinkCap(800_000)
    await settle(producer)
    release.signal()
    await fulfillment(of: [updated], timeout: 2)
    let session = try XCTUnwrap(replacement.current)
    var bitrate: Unmanaged<CFTypeRef>?
    XCTAssertEqual(VTSessionCopyProperty(session, key: kVTCompressionPropertyKey_AverageBitRate,
      allocator: nil, valueOut: &bitrate), noErr)
    XCTAssertEqual(bitrate?.takeRetainedValue() as? Int, 800_000)
  }

  @MainActor
  func testResizeReversalRecomputesCadenceAfterStreamUpdate() async throws {
    let (producer, _, _) = await fixture()
    defer { producer.stop() }
    producer.configureRate(maxFps: 60, mode: .negotiated(cap: nil))
    let updating = expectation(description: "1920 update in flight")
    let restored = expectation(description: "1280 restored with its own cadence")
    let release = Locked<CheckedContinuation<Void, Never>?>(nil)
    _ = try await open(producer, width: 1280, height: 720) { config in
      if config.width == 1920 {
        await withCheckedContinuation { continuation in
          release.withLock { $0 = continuation }
          updating.fulfill()
        }
      } else {
        XCTAssertEqual(config.width, 1280)
        XCTAssertEqual(config.minimumFrameInterval.timescale, 15)
        restored.fulfill()
      }
    }
    producer.resize(maxLongSide: 1920)
    await fulfillment(of: [updating], timeout: 2)
    producer.resize(maxLongSide: 1280)
    producer.setLinkCap(800_000)
    await settle(producer)
    release.current?.resume()
    await fulfillment(of: [restored], timeout: 2)
    XCTAssertFalse(producer.needsResume)
  }

  @MainActor
  func testCadenceReversalWhileStreamUpdateIsInFlightRestoresSixtyFps() async throws {
    let (producer, _, _) = await fixture()
    defer { producer.stop() }
    producer.configureRate(maxFps: 60, mode: .negotiated(cap: nil))
    let updating = expectation(description: "15 fps update in flight")
    let restored = expectation(description: "60 fps restored")
    let release = Locked<CheckedContinuation<Void, Never>?>(nil)
    _ = try await open(producer, width: 1280, height: 720) { config in
      if config.minimumFrameInterval.timescale == 15 {
        await withCheckedContinuation { continuation in
          release.withLock { $0 = continuation }
          updating.fulfill()
        }
      } else {
        XCTAssertEqual(config.minimumFrameInterval.timescale, 60)
        restored.fulfill()
      }
    }
    producer.setLinkCap(800_000)
    await fulfillment(of: [updating], timeout: 2)
    producer.setLinkCap(nil)
    await settle(producer)
    release.current?.resume()
    await fulfillment(of: [restored], timeout: 2)
    XCTAssertFalse(producer.needsResume)
  }

  @MainActor
  func testLiveStreamReconfigureResizesInPlaceDropsOldSizeBuffersAndFallsBackOnError() async throws {
    let clock = Locked<TimeInterval>(10.0)
    let (producer, _, _) = await fixture(uptime: { clock.current })
    let (connection, fd) = try attach(producer)
    defer { producer.stop(); connection.close(); Darwin.close(fd) }
    producer.configureRate(maxFps: 60, mode: .negotiated(cap: nil))

    let applied = Locked<[(width: Int, height: Int, fps: Int, srgb: Bool)]>([])
    let shouldFail = Locked(false)
    let updated = Locked<XCTestExpectation?>(nil)
    let template = MacWindowVideoProducer.StreamConfigurationTemplate(
      sourceRect: .zero,
      scalesToFit: true,
      showsCursor: false,
      captureResolution: .best,
      capturesAudio: false,
      queueDepth: 3,
      pixelFormat: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)
    let raster = MacVideoRaster(
      source: CGSize(width: 640, height: 480), cropLongSide: 640, nativeScale: 1)
    let root = WindowIdentity(windowID: 1, title: nil, frame: CGRect(x: 0, y: 0, width: 640, height: 480))
    let entry = AppWindows.Entry(window: ObservedWindow(windowID: 1, frame: root.frame),
      layer: 0, onScreen: true, alpha: 1)
    let group = WindowGroup(revision: 0, root: root, members: [entry], crop: root.frame,
      displayID: nil, nativeScale: 1, alone: true, blockedBy: [],
      signature: .init(associated: [1], windows: [entry], modalIDs: [], blockers: [], focused: 1,
        menuBarOpen: false, hidden: false, lifecycle: 0))
    try await producer.prepareEncoder(width: 640, height: 480)
    let incarnation = try XCTUnwrap(producer.beginPublication(
      generation: producer.generation,
      revision: producer.binding.window.lifecycleRevision,
      topology: group,
      composition: .init(windowIDs: [1], displayID: nil, crop: root.frame),
      raster: raster,
      streamTemplate: template,
      streamUpdater: { config in
        let fps = config.minimumFrameInterval.timescale > 0
          ? Int(Int64(config.minimumFrameInterval.timescale) / max(1, config.minimumFrameInterval.value))
          : 0
        let srgb = (config.colorSpaceName as String?) == (CGColorSpace.sRGB as String)
        applied.withLock { $0.append((config.width, config.height, fps, srgb)) }
        let exp = updated.withLock { current -> XCTestExpectation? in
          let e = current; current = nil; return e
        }
        exp?.fulfill()
        if shouldFail.current {
          throw HelperError(.failed, "updateConfiguration rejected")
        }
      },
      streamFps: 60))

    try submit(producer, width: 640, height: 480, incarnation: incarnation)
    let (initial, _) = try XCTUnwrap(readRecord(fd))
    let initialGen = try XCTUnwrap(initial["generation"] as? Int)
    producer.acknowledge(try XCTUnwrap(initial["sequence"] as? Int))

    // Live resize to maxLongSide 320 updates SCStream in place without retiring the stream.
    let resizedExp = expectation(description: "live resize updated SCStream")
    updated.withLock { $0 = resizedExp }
    producer.resize(maxLongSide: 320)
    await fulfillment(of: [resizedExp], timeout: 2)
    XCTAssertFalse(producer.needsResume)
    XCTAssertEqual(applied.current.last?.width, 320)
    XCTAssertEqual(applied.current.last?.height, 240)
    XCTAssertEqual(applied.current.last?.srgb, true)
    XCTAssertGreaterThan(producer.generation, initialGen)

    // In-flight pre-resize pixel buffer at old 640x480 drops cleanly without retiring the stream.
    try submit(producer, width: 640, height: 480, incarnation: incarnation)
    XCTAssertFalse(producer.needsResume)
    XCTAssertNil(try readRecord(fd, waitMs: 120))

    // First post-resize 320x240 buffer emits a keyframe on the new generation.
    try submit(producer, width: 320, height: 240, incarnation: incarnation)
    let (resized, _) = try XCTUnwrap(readRecord(fd))
    XCTAssertEqual(resized["generation"] as? Int, producer.generation)
    XCTAssertEqual(resized["width"] as? Int, 320)
    XCTAssertEqual(resized["height"] as? Int, 240)
    XCTAssertEqual(resized["key"] as? Bool, true)
    producer.acknowledge(try XCTUnwrap(resized["sequence"] as? Int))

    // Link cap change drops plan.fps (60 -> 15) -> live updateConfiguration updates minimumFrameInterval!
    let fpsExp = expectation(description: "live fps updated SCStream")
    updated.withLock { $0 = fpsExp }
    producer.setLinkCap(200_000)
    await fulfillment(of: [fpsExp], timeout: 2)
    XCTAssertFalse(producer.needsResume)
    XCTAssertLessThan(applied.current.last?.fps ?? 60, 60)

    // If updateConfiguration throws on a resize, fall back cleanly to retireGeometry().
    shouldFail.withLock { $0 = true }
    let failExp = expectation(description: "live resize threw")
    updated.withLock { $0 = failExp }
    producer.resize(maxLongSide: 640)
    await fulfillment(of: [failExp], timeout: 2)
    // Wait briefly for catch block to run retireGeometry().
    let deadline = Date().addingTimeInterval(1.0)
    while !producer.needsResume && Date() < deadline {
      try await Task.sleep(nanoseconds: 10_000_000)
    }
    XCTAssertTrue(producer.needsResume)
  }

  func testIdleTopologyPollingStretchesToFiveSecondsWhenQuiet() {
    // Active (within 1s of last activity): polls every 0.5s.
    XCTAssertFalse(MacWindowVideoProducer.shouldPollTopology(
      now: 10.4, changed: false, needsDiscovery: false, minimized: false,
      lastActivityAt: 10.0, lastPollAt: 10.0))
    XCTAssertTrue(MacWindowVideoProducer.shouldPollTopology(
      now: 10.5, changed: false, needsDiscovery: false, minimized: false,
      lastActivityAt: 10.0, lastPollAt: 10.0))

    // Quiet (> 1s since last activity): stretches poll interval to 5.0s.
    XCTAssertFalse(MacWindowVideoProducer.shouldPollTopology(
      now: 14.9, changed: false, needsDiscovery: false, minimized: false,
      lastActivityAt: 10.0, lastPollAt: 10.0))
    XCTAssertTrue(MacWindowVideoProducer.shouldPollTopology(
      now: 15.0, changed: false, needsDiscovery: false, minimized: false,
      lastActivityAt: 10.0, lastPollAt: 10.0))

    // Any AX change, discovery need, or minimized state overrides idle stretch immediately.
    XCTAssertTrue(MacWindowVideoProducer.shouldPollTopology(
      now: 11.5, changed: true, needsDiscovery: false, minimized: false,
      lastActivityAt: 10.0, lastPollAt: 11.4))
    XCTAssertTrue(MacWindowVideoProducer.shouldPollTopology(
      now: 11.5, changed: false, needsDiscovery: true, minimized: false,
      lastActivityAt: 10.0, lastPollAt: 11.4))
    XCTAssertTrue(MacWindowVideoProducer.shouldPollTopology(
      now: 11.5, changed: false, needsDiscovery: false, minimized: true,
      lastActivityAt: 10.0, lastPollAt: 11.4))
  }

  @MainActor
  func testPostMotionRefineFiresOnceOnConstrainedLinkAndPurgesOnProtection() async throws {
    let clock = Locked<TimeInterval>(10.0)
    let protection = Locked<String?>(nil)
    let (producer, _, _) = await fixture(
      protection: { protection.current }, uptime: { clock.current })
    let (connection, fd) = try attach(producer)
    defer { producer.stop(); connection.close(); Darwin.close(fd) }

    // Constrained negotiated link (400 kbps on 640x480 -> below targetCeiling).
    producer.configureRate(maxFps: 60, mode: .negotiated(cap: 400_000))
    let incarnation = try await open(producer, width: 640, height: 480)
    try submit(producer, width: 640, height: 480, incarnation: incarnation)
    let (initial, _) = try XCTUnwrap(readRecord(fd))
    XCTAssertEqual(initial["key"] as? Bool, true)
    let initialPts = try XCTUnwrap(initial["ptsUs"] as? Int)
    producer.acknowledge(try XCTUnwrap(initial["sequence"] as? Int))

    // Advance fake clock 260ms so when the 250ms quiescence refine timer fires, real ΔPTS is reflected.
    clock.withLock { $0 = 10.26 }
    let (refined, _) = try XCTUnwrap(readRecord(fd, waitMs: 700))
    XCTAssertEqual(refined["key"] as? Bool, false, "Quiescence refine should emit a delta frame")
    XCTAssertEqual(refined["generation"] as? Int, producer.generation)
    let refinedPts = try XCTUnwrap(refined["ptsUs"] as? Int)
    XCTAssertEqual(refinedPts - initialPts, 260_000, accuracy: 2_000)
    producer.acknowledge(try XCTUnwrap(refined["sequence"] as? Int))

    // Next quiet record is the poster (not a looping refine frame).
    let (poster, _) = try XCTUnwrap(readRecord(fd, waitMs: 1200))
    XCTAssertEqual(poster["poster"] as? String, "jpeg")

    // Entering protection purges retained pixels and cancels any pending refine pass.
    clock.withLock { $0 = 11.5 }
    try submit(producer, width: 640, height: 480, incarnation: incarnation)
    _ = try XCTUnwrap(readRecord(fd))
    protection.withLock { $0 = "screen-off" }
    XCTAssertFalse(producer.checkAvailability())
    XCTAssertNil(try readRecord(fd, waitMs: 400), "Protected state must not emit refine or poster frames")
  }
}
