import AppKit
import ApplicationServices
import CoreMedia
import CoreVideo
import Darwin
import ImageIO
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
    _ producer: MacWindowVideoProducer, width: Int, height: Int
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
      topology: group, composition: .init(windowIDs: [1], displayID: nil, crop: root.frame)))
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
}
