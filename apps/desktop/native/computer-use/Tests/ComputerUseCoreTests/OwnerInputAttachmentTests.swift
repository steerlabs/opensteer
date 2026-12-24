import AppKit
import ApplicationServices
import Darwin
import XCTest

@testable import ComputerUseCore
@testable import ComputerUseTestSupport
@testable import LockedUseCore

final class OwnerInputAttachmentTests: XCTestCase {
  private let windowId = "win_00000000-0000-4000-8000-000000000042"

  @MainActor
  func testIdleVideoTicksDoNotProbeOwnerInputAccess() {
    let checks = Locked(0)
    let runtime = hostRuntime(
      helperVersion: "test", peerRequirement: .sameUser,
      ownerInputAccess: {
        checks.withLock { $0 += 1 }
        return (true, true)
      })
    defer { runtime.stop() }
    for _ in 0..<600 { runtime.tickOwnerInput() }
    XCTAssertEqual(checks.current, 0)
  }

  private func map(
    generation: Int = 1, crop: CGFloat = 100, windows: [CGWindowID] = [1], revision: Int = 1
  ) -> MacOwnerInputMap {
    .init(
      generation: generation, crop: CGRect(x: 0, y: 0, width: crop, height: crop),
      windows: windows.map { .init(windowID: $0, frame: CGRect(x: 0, y: 0, width: 100, height: 100)) },
      revision: revision)
  }

  private func caret(_ x: Double) -> MacOwnerInput.Context {
    .init(
      contextId: "a", field: .init(kind: "text", multiline: false, sensitive: false),
      caret: .init(x: x, y: 0, height: 0.1))
  }

  /// The caret each tick sends, and the ticks that had to ask the app where it is.
  private func ownerTicks(
    _ count: Int, pictures: (Int) -> UInt64, agentRevision: (Int) -> Int = { _ in 0 },
    app: (Int) -> Double
  ) -> (sent: [Double?], reads: [Int]) {
    var memory = OwnerContextMemory()
    var sent: [Double?] = []
    var reads: [Int] = []
    for tick in 0..<count {
      let now = 1000 + Double(tick) / 10
      if let again = memory.context(
        for: map(), pictures: pictures(tick), agentRevision: agentRevision(tick), now: now)
      {
        sent.append(again.caret?.x)
      } else {
        let read = caret(app(tick))
        memory.remember(read, map: map(), readAt: now)
        reads.append(tick)
        sent.append(read.caret?.x)
      }
    }
    return (sent, reads)
  }

  func testAnIdleOwnerViewSendsOnEveryTickAndAsksTheAppTwiceASecond() {
    let still = ownerTicks(600, pictures: { _ in 1 }, app: { _ in 0.5 })
    XCTAssertEqual(still.sent, Array(repeating: 0.5, count: 600))
    XCTAssertLessThanOrEqual(still.reads.count, 125, "Every tick asked before: 600")
    let blinking = ownerTicks(600, pictures: { UInt64($0 / 5) }, app: { _ in 0.5 })
    XCTAssertEqual(blinking.sent.count, 600)
    XCTAssertLessThanOrEqual(blinking.reads.count, 360)
  }

  func testAMovedCaretIsSentOnTheTickItWasSentOnBefore() {
    // The app's accessibility tree follows its picture, or an agent's action, up to two ticks later.
    for lag in 0...2 {
      for moved in [
        ownerTicks(40, pictures: { $0 >= 17 ? 2 : 1 }, app: { $0 >= 17 + lag ? 0.6 : 0.5 }),
        ownerTicks(
          40, pictures: { _ in 1 }, agentRevision: { $0 >= 17 ? 1 : 0 },
          app: { $0 >= 17 + lag ? 0.6 : 0.5 }),
      ] {
        XCTAssertEqual(moved.sent, (0..<40).map { $0 >= 17 + lag ? 0.6 : 0.5 })
      }
    }
    // A move that no picture showed waits for the next regular read.
    let unseen = ownerTicks(40, pictures: { _ in 1 }, app: { $0 >= 17 ? 0.6 : 0.5 })
    XCTAssertEqual(unseen.sent[17 + 5], 0.6)
  }

  func testAContextIsNeverSentAgainForAnotherGenerationOrWindowOrAfterInput() {
    var memory = OwnerContextMemory()
    func again(_ next: MacOwnerInputMap, now: TimeInterval = 1000.4) -> Bool {
      memory.context(for: next, pictures: 1, agentRevision: 0, now: now) != nil
    }
    _ = again(map(), now: 1000)
    memory.remember(caret(0.5), map: map(), readAt: 1000)
    XCTAssertTrue(again(map()))
    XCTAssertFalse(again(map(generation: 2)))
    XCTAssertFalse(again(map(crop: 90)))
    XCTAssertFalse(again(map(windows: [1, 2])), "A menu or popup opened")
    XCTAssertFalse(again(map(windows: [2])))
    XCTAssertFalse(again(map(revision: 2)))
    XCTAssertFalse(again(map(), now: 1000.5))
    // The app gave no complete answer: ask again on the next tick, as before.
    memory.remember(nil, map: map(), readAt: 1000)
    XCTAssertFalse(again(map()))
    memory.remember(caret(0.5), map: map(), readAt: 1000.39)
    memory.inputEnded(now: 1000.05)
    XCTAssertFalse(again(map()))
  }

  private func readResponse(_ descriptor: Int32) throws -> [String: Any] {
    var timeout = timeval(tv_sec: 1, tv_usec: 0)
    XCTAssertEqual(
      setsockopt(
        descriptor, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size)), 0)
    var header = [UInt8](repeating: 0, count: 4)
    XCTAssertEqual(recv(descriptor, &header, 4, MSG_WAITALL), 4)
    let size = header.reduce(0) { ($0 << 8) | Int($1) }
    var body = [UInt8](repeating: 0, count: size)
    XCTAssertEqual(recv(descriptor, &body, size, MSG_WAITALL), size)
    return try XCTUnwrap(JSONSerialization.jsonObject(with: Data(body)) as? [String: Any])
  }

  @MainActor
  private func withOwnerViewRuntime(
    lockedUse: (any LockedUseRuntimeServing)? = nil,
    _ body: (HelperRuntime, OverlayController, AppIdentity) async throws -> Void
  ) async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let bundle = root.appendingPathComponent("Fixture.app")
    let contents = bundle.appendingPathComponent("Contents")
    try FileManager.default.createDirectory(at: contents, withIntermediateDirectories: true)
    let identity = "example.owner-view"
    try PropertyListSerialization.data(
      fromPropertyList: [
        "CFBundleIdentifier": identity, "CFBundleName": "Fixture", "CFBundleExecutable": "Fixture",
      ],
      format: .xml, options: 0
    ).write(to: contents.appendingPathComponent("Info.plist"))
    let catalog = AppCatalog(roots: [root], bundles: [bundle])
    let app = try await catalog.resolve(query: identity).identity
    let overlay = OverlayController(drawsWindows: false, onStop: { _ in })
    let runtime = hostRuntime(
      helperVersion: "test", peerRequirement: .sameUser, catalog: catalog,
      overlay: overlay, lockedUse: lockedUse)
    defer { runtime.stop() }
    runtime.openOwnerWindow = { record, id, _, _ in
      let binding = OwnerViewWindow.Binding(
        target: CaptureTarget(
          observationId: id, app: record.identity,
          process: ProcessStamp.of(getpid())!, windowID: 1, publicWindowId: id),
        element: AXUIElementCreateApplication(getpid()))
      return (binding, .init(windowId: id, title: "Fixture"))
    }
    try await body(runtime, overlay, app)
  }

  @MainActor
  func testDisplayAsleepBeforeFirstViewBlocksVideoUntilWake() async throws {
    try await withOwnerViewRuntime { runtime, _, app in
      let control = try peer(1)
      defer {
        control.0.close()
        Darwin.close(control.1)
      }
      runtime.videoProducerFactory = { id, binding, _, _ in
        OwnerViewTestProducer(id: id, binding: binding)
      }
      runtime.workspaceChanged(NSWorkspace.screensDidSleepNotification)
      XCTAssertFalse(runtime.isVideoInitialized)
      let source = try await openView(runtime, peer: control, app: app)
      let resolved = try await request(runtime, control, "display.resolve", ["source": source])
      let target = try XCTUnwrap(resolved["target"] as? [String: Any])
      let refused = try await reply(
        runtime, control, "display.start",
        [
          "streamId": "dsp_\(UUID().uuidString)", "target": target, "sources": [source],
          "maxLongSide": 640, "maxFps": 15,
        ])
      XCTAssertEqual((refused["error"] as? [String: Any])?["code"] as? String, "no-session")
      runtime.workspaceChanged(NSWorkspace.screensDidWakeNotification)
      _ = try await startViewStream(
        runtime, peer: control, source: source, stream: "dsp_\(UUID().uuidString)")
    }
  }

  @MainActor
  func testLockedUseReservationBlocksPointPicker() async throws {
    let lockedUse = OwnerFenceLockedUseRuntime()
    try await withOwnerViewRuntime(lockedUse: lockedUse) { runtime, _, _ in
      let control = try peer(1)
      defer {
        control.0.close()
        Darwin.close(control.1)
      }
      lockedUse.accessFence.reserve()
      defer { lockedUse.accessFence.release() }
      let refused = try await reply(runtime, control, "point.pick", [:])
      XCTAssertEqual((refused["error"] as? [String: Any])?["code"] as? String, "unsupported")
    }
  }

  @MainActor
  func testLockedUseReservationFencesAnExistingOwnerVideoStream() async throws {
    let lockedUse = OwnerFenceLockedUseRuntime()
    try await withOwnerViewRuntime(lockedUse: lockedUse) { runtime, _, app in
      let control = try peer(1)
      defer {
        control.0.close()
        Darwin.close(control.1)
      }
      let authority = Locked<(@Sendable () -> Bool)?>(nil)
      runtime.videoProducerFactory = { id, binding, allowed, _ in
        authority.withLock { $0 = allowed }
        return OwnerViewTestProducer(id: id, binding: binding)
      }
      let source = try await openView(runtime, peer: control, app: app)
      let stream = "dsp_\(UUID().uuidString)"
      _ = try await startViewStream(runtime, peer: control, source: source, stream: stream)
      let isAuthorized = try XCTUnwrap(authority.current)
      XCTAssertTrue(isAuthorized())

      lockedUse.accessFence.reserve()
      XCTAssertFalse(
        isAuthorized(),
        "An already-running producer must lose delivery and resume authority immediately.")
      let refused = try await reply(
        runtime, control, "display.refresh", ["streamId": stream])
      XCTAssertEqual(
        (refused["error"] as? [String: Any])?["code"] as? String, "unsupported")

      lockedUse.accessFence.release()
      XCTAssertTrue(isAuthorized())
    }
  }

  @MainActor
  func testLockedUseReservationFencesAnExistingTaskVideoStream() async throws {
    let lockedUse = OwnerFenceLockedUseRuntime()
    try await withOwnerViewRuntime(lockedUse: lockedUse) { runtime, _, app in
      let control = try peer(1)
      defer {
        control.0.close()
        Darwin.close(control.1)
      }
      let authority = Locked<(@Sendable () -> Bool)?>(nil)
      runtime.videoProducerFactory = { id, binding, allowed, _ in
        authority.withLock { $0 = allowed }
        return OwnerViewTestProducer(id: id, binding: binding)
      }
      _ = try await request(
        runtime, control, "session.open", ["sessionId": "task", "threadTitle": NSNull()])
      let session = try XCTUnwrap(runtime.registry.sessions["task"])
      _ = try await runtime.appState(
        session, SessionApp(access: .read, identity: app), needsControl: false)
      let target = CaptureTarget(
        observationId: "task", app: app, process: ProcessStamp.of(getpid())!, windowID: 1,
        publicWindowId: windowId)
      let binding = OwnerViewWindow.Binding(
        target: target, element: AXUIElementCreateApplication(getpid()))
      runtime.publishCaptureTarget(target, binding: binding, sessionId: "task")
      let source: [String: Any] = [
        "kind": "task-session", "sessionId": "task", "appKey": app.bundleId,
      ]
      _ = try await startViewStream(
        runtime, peer: control, source: source, stream: "dsp_\(UUID().uuidString)")
      let isAuthorized = try XCTUnwrap(authority.current)
      XCTAssertTrue(isAuthorized())

      lockedUse.accessFence.reserve()
      XCTAssertFalse(isAuthorized())
      lockedUse.accessFence.release()
      XCTAssertTrue(isAuthorized())
    }
  }

  @MainActor
  func testLockedUseReservationFencesAMixedOwnerAndTaskVideoStream() async throws {
    let lockedUse = OwnerFenceLockedUseRuntime()
    try await withOwnerViewRuntime(lockedUse: lockedUse) { runtime, _, app in
      let control = try peer(1)
      defer {
        control.0.close()
        Darwin.close(control.1)
      }
      let authority = Locked<(@Sendable () -> Bool)?>(nil)
      runtime.videoProducerFactory = { id, binding, allowed, _ in
        authority.withLock { $0 = allowed }
        return OwnerViewTestProducer(id: id, binding: binding)
      }
      _ = try await request(
        runtime, control, "session.open", ["sessionId": "task", "threadTitle": NSNull()])
      let session = try XCTUnwrap(runtime.registry.sessions["task"])
      _ = try await runtime.appState(
        session, SessionApp(access: .read, identity: app), needsControl: false)
      let owner = try await openView(runtime, peer: control, app: app)
      let target = CaptureTarget(
        observationId: "task", app: app, process: ProcessStamp.of(getpid())!, windowID: 1,
        publicWindowId: windowId)
      let binding = OwnerViewWindow.Binding(
        target: target, element: AXUIElementCreateApplication(getpid()))
      runtime.publishCaptureTarget(target, binding: binding, sessionId: "task")
      let task: [String: Any] = [
        "kind": "task-session", "sessionId": "task", "appKey": app.bundleId,
      ]
      let resolved = try await request(runtime, control, "display.resolve", ["source": owner])
      let videoTarget = try XCTUnwrap(resolved["target"] as? [String: Any])
      _ = try await request(
        runtime, control, "display.start",
        [
          "streamId": "dsp_\(UUID().uuidString)", "target": videoTarget,
          "sources": [owner, task], "maxLongSide": 640, "maxFps": 15,
        ])
      let isAuthorized = try XCTUnwrap(authority.current)
      XCTAssertTrue(isAuthorized())

      lockedUse.accessFence.reserve()
      XCTAssertFalse(isAuthorized())
    }
  }

  private func peer(_ id: Int, input: Int? = nil) throws -> (IPCConnection, Int32) {
    var pair: [Int32] = [0, 0]
    XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &pair), 0)
    let connection = IPCConnection(
      id: id, fileDescriptor: pair[0], onFrame: { _, _ in }, onClose: { _ in })
    connection.markGreeted(protocolVersion: 11, ownerViewVersion: 3, ownerInputVersion: input)
    return (connection, pair[1])
  }

  @MainActor
  private func request(
    _ runtime: HelperRuntime, _ peer: (IPCConnection, Int32),
    _ method: String, _ params: [String: Any]
  ) async throws -> [String: Any] {
    let result = try await reply(runtime, peer, method, params)
    return try XCTUnwrap(result["result"] as? [String: Any], "\(method): \(result)")
  }

  @MainActor
  private func reply(
    _ runtime: HelperRuntime, _ peer: (IPCConnection, Int32),
    _ method: String, _ params: [String: Any], timeoutMs: Int? = nil
  ) async throws -> [String: Any] {
    var envelope: [String: Any] = ["id": 1, "method": method, "params": params]
    if let timeoutMs { envelope["timeoutMs"] = timeoutMs }
    let data = try JSONSerialization.data(withJSONObject: envelope)
    await runtime.handle(connection: peer.0, frame: data)
    return try readResponse(peer.1)
  }

  @MainActor
  private func openView(_ runtime: HelperRuntime, peer: (IPCConnection, Int32), app: AppIdentity)
    async throws -> [String: Any]
  {
    let view = try await request(
      runtime, peer, "view.open",
      [
        "viewId": "view", "generation": 1, "leaseDurationMs": 120_000,
        "target": [
          "kind": "app", "app": ["bundleId": app.bundleId, "displayName": app.displayName],
          "windowId": windowId,
        ],
      ])
    XCTAssertEqual(view["state"] as? String, "ready")
    return ["kind": "owner-view", "viewId": "view", "generation": 1]
  }

  @MainActor
  private func startViewStream(
    _ runtime: HelperRuntime, peer: (IPCConnection, Int32),
    source: [String: Any], stream: String
  ) async throws -> String {
    let resolved = try await request(runtime, peer, "display.resolve", ["source": source])
    XCTAssertEqual(resolved["windowId"] as? String, windowId)
    let target = try XCTUnwrap(resolved["target"] as? [String: Any])
    let started = try await request(
      runtime, peer, "display.start",
      [
        "streamId": stream, "target": target, "sources": [source], "maxLongSide": 640, "maxFps": 15,
      ])
    return try XCTUnwrap(started["attachmentToken"] as? String)
  }

  @MainActor
  func testResolveRequiresThePublicWindowIdAndStartRechecksTheExactBinding() async throws {
    try await withOwnerViewRuntime { runtime, _, app in
      let control = try peer(1, input: 2)
      defer {
        control.0.close()
        Darwin.close(control.1)
      }
      _ = try await request(
        runtime, control, "session.open", ["sessionId": "task", "threadTitle": NSNull()])
      let session = try XCTUnwrap(runtime.registry.sessions["task"])
      _ = try await runtime.appState(
        session, SessionApp(access: .read, identity: app), needsControl: false)
      let appIdentity = app
      @MainActor func publish(_ publicId: String) async {
        let binding = await Task { @WorkActor in
          let element = AXUIElementCreateApplication(getpid())
          // Simulate a WindowServer number reused for a new window lifetime.
          let target = CaptureTarget(
            observationId: "snapshot", app: appIdentity,
            process: ProcessStamp.of(getpid())!, windowID: 1, publicWindowId: publicId,
            windowToken: .init(element: element))
          return OwnerViewWindow.Binding(target: target, element: element)
        }.value
        runtime.publishCaptureTarget(binding.target, binding: binding, sessionId: "task")
      }
      let replacement = "win_00000000-0000-4000-8000-000000000043"
      await publish(windowId)
      let source = ["kind": "task-session", "sessionId": "task", "appKey": app.bundleId]
      let resolved = try await request(
        runtime, control, "display.resolve",
        ["source": source, "expectedWindowId": windowId, "ownerInputVersion": 2])
      XCTAssertEqual(resolved["windowId"] as? String, windowId)
      let oldTarget = try XCTUnwrap(resolved["target"] as? [String: Any])
      XCTAssertEqual(oldTarget["editingVersion"] as? Int, 1)

      await publish(replacement)
      let refused = try await reply(
        runtime, control, "display.resolve",
        ["source": source, "expectedWindowId": windowId])
      XCTAssertEqual((refused["error"] as? [String: Any])?["code"] as? String, "stale-observation")
      let start = try await reply(
        runtime, control, "display.start",
        [
          "streamId": "dsp_\(UUID().uuidString)", "target": oldTarget, "sources": [source],
          "maxLongSide": 640, "maxFps": 15,
        ])
      XCTAssertEqual((start["error"] as? [String: Any])?["code"] as? String, "no-session")
      let selected = try await request(
        runtime, control, "display.resolve",
        ["source": source, "expectedWindowId": replacement])
      XCTAssertEqual(selected["windowId"] as? String, replacement)
      XCTAssertNotEqual(
        (selected["target"] as? [String: Any])?["bindingId"] as? String,
        oldTarget["bindingId"] as? String)

      let owner = try await openView(runtime, peer: control, app: app)
      let invalid = try await reply(
        runtime, control, "display.resolve",
        ["source": owner, "expectedWindowId": windowId])
      XCTAssertEqual((invalid["error"] as? [String: Any])?["code"] as? String, "failed")
    }
  }

  @MainActor
  func testMinimizedOwnerViewKeepsItsExactCaptureWhileProtected() async throws {
    try await withOwnerViewRuntime { runtime, _, app in
      let control = try peer(1)
      defer {
        control.0.close()
        Darwin.close(control.1)
      }
      let started = expectation(description: "capture started")
      let producer = Locked<OwnerViewTestProducer?>(nil)
      runtime.videoProducerFactory = { id, binding, _, _ in
        let created = OwnerViewTestProducer(
          id: id, binding: binding, onStart: { started.fulfill() })
        producer.withLock { $0 = created }
        return created
      }
      let source = try await openView(runtime, peer: control, app: app)
      let stream = "dsp_\(UUID().uuidString)"
      _ = try await startViewStream(runtime, peer: control, source: source, stream: stream)
      await fulfillment(of: [started], timeout: 1)
      let picture = try XCTUnwrap(producer.current)
      picture.binding.window.setMinimized(true)
      _ = try await request(
        runtime, control, "display.demand",
        ["streamId": stream, "revision": 1, "sources": [source]])
      XCTAssertFalse(picture.ended, "Protection must retain owner-view authority")
      let unavailable = try await reply(runtime, control, "display.resolve", ["source": source])
      XCTAssertEqual((unavailable["error"] as? [String: Any])?["code"] as? String, "no-session")

      picture.binding.window.setMinimized(false)
      let restored = try await request(runtime, control, "display.resolve", ["source": source])
      XCTAssertEqual(
        (restored["target"] as? [String: Any])?["bindingId"] as? String,
        picture.binding.id)
    }
  }

  @MainActor
  func testStopWaitsForSettlementAndTimesOutWhenItCannotConfirm() async throws {
    try await withOwnerViewRuntime { runtime, _, app in
      let control = try peer(1)
      defer {
        control.0.close()
        Darwin.close(control.1)
      }
      let stopRequested = expectation(description: "producer received stop")
      let stopRetried = expectation(description: "producer received another stop")
      let started = expectation(description: "capture started")
      let stopCount = Locked(0)
      let producer = Locked<OwnerViewTestProducer?>(nil)
      runtime.videoProducerFactory = { id, binding, _, _ in
        let created = OwnerViewTestProducer(
          id: id, binding: binding,
          settlesOnStop: false, onStart: { started.fulfill() },
          onStop: {
            let count = stopCount.withLock {
              $0 += 1
              return $0
            }
            if count == 1 { stopRequested.fulfill() }
            if count == 2 { stopRetried.fulfill() }
          })
        producer.withLock { $0 = created }
        return created
      }
      let source = try await openView(runtime, peer: control, app: app)
      let stream = "dsp_\(UUID().uuidString)"
      _ = try await startViewStream(runtime, peer: control, source: source, stream: stream)
      await fulfillment(of: [started], timeout: 1)

      let timeout = Task { @MainActor in
        let refused = try await self.reply(
          runtime, control, "display.stop", ["streamId": stream], timeoutMs: 50)
        return (refused["error"] as? [String: Any])?["code"] as? String
      }
      await fulfillment(of: [stopRequested], timeout: 1)
      let timeoutCode = try await timeout.value
      XCTAssertEqual(timeoutCode, "outcome-unknown")
      let picture = try XCTUnwrap(producer.current)
      XCTAssertFalse(picture.resourcesSettled)

      let frame = try JSONSerialization.data(withJSONObject: [
        "id": 2, "method": "display.stop", "params": ["streamId": stream],
      ])
      let stopping = Task { @MainActor in await runtime.handle(connection: control.0, frame: frame)
      }
      await fulfillment(of: [stopRetried], timeout: 1)
      var ready = pollfd(fd: control.1, events: Int16(POLLIN), revents: 0)
      XCTAssertEqual(poll(&ready, 1, 0), 0, "Stop replied while the capture was still retiring")
      picture.settle()
      await stopping.value
      let response = try readResponse(control.1)
      XCTAssertEqual(response["id"] as? Int, 2)
      XCTAssertEqual((response["result"] as? [String: String]), [:])
    }
  }

  @MainActor
  func testPassiveViewClearsConnectionLostAfterAnActWasInterrupted() async throws {
    try await withOwnerViewRuntime { runtime, overlay, app in
      let agent = try peer(1)
      let control = try peer(2)
      let media = try peer(3)
      defer {
        for peer in [agent, control, media] {
          peer.0.close()
          Darwin.close(peer.1)
        }
      }
      let started = expectation(description: "replacement stream is live")
      runtime.videoProducerFactory = { id, binding, _, _ in
        OwnerViewTestProducer(id: id, binding: binding, onStart: { started.fulfill() })
      }
      XCTAssertEqual(overlay.presentation(at: Date()).chips, [:])
      _ = try await request(
        runtime, agent, "session.open", ["sessionId": "task", "threadTitle": "Fixture task"])
      let session = try XCTUnwrap(runtime.registry.sessions["task"])
      let state = try await runtime.appState(
        session, SessionApp(access: .readWrite, identity: app), needsControl: false)
      // The act marks this before running on the work executor. Leave the receipt outstanding.
      overlay.workStarted(on: state)
      agent.0.close()
      runtime.connectionClosed(agent.0)
      XCTAssertEqual(overlay.presentation(at: Date()).chips[state.key]?.look, .connectionLost)

      let source = try await openView(runtime, peer: control, app: app)
      XCTAssertEqual(overlay.presentation(at: Date()).chips, [:])
      let token = try await startViewStream(
        runtime, peer: control, source: source,
        stream: "dsp_\(UUID().uuidString)")
      _ = try await request(runtime, media, "display.attach", ["token": token])
      await fulfillment(of: [started], timeout: 1)
      XCTAssertTrue(
        runtime.ownerAttachments.isEmpty, "A passive viewer never gets an input attachment")
      XCTAssertEqual(overlay.presentation(at: Date()).chips, [:])
      XCTAssertEqual(overlay.presentation(at: Date().addingTimeInterval(61)).chips, [:])
    }
  }

  /// The person typing into a Mac app through Opensteer draws nothing on the
  /// Mac; an agent working in that same app still shows its chip, and that
  /// chip's `Stop` releases the person's input as every `Stop` here has.
  @MainActor
  func testThePersonsOwnInputShowsNothingAndAnAgentInTheSameAppStillDoes() async throws {
    try await withOwnerViewRuntime { runtime, overlay, app in
      let person = try peer(1, input: 2)
      let agent = try peer(2)
      defer {
        for peer in [person, agent] {
          peer.0.close()
          Darwin.close(peer.1)
        }
      }
      let producer = Locked<OwnerViewTestProducer?>(nil)
      runtime.videoProducerFactory = { id, binding, _, _ in
        let created = OwnerViewTestProducer(id: id, binding: binding)
        producer.withLock { $0 = created }
        return created
      }
      let stream = "dsp_\(UUID().uuidString)"
      let source = try await openView(runtime, peer: person, app: app)
      _ = try await startViewStream(runtime, peer: person, source: source, stream: stream)
      let picture = try XCTUnwrap(producer.current)
      let lease = try XCTUnwrap(
        runtime.installOwnerAttachment(
          streamID: stream,
          source: .init(
            kind: "owner-view", sessionId: nil, appKey: nil, viewId: "view", generation: 1),
          connection: person.0, binding: picture.binding, producer: picture, path: "/Fixture.app"))
      XCTAssertTrue(lease.active.current)
      XCTAssertEqual(overlay.presentation(at: Date()).chips, [:], "No chip, no Sharing.")

      _ = try await request(
        runtime, agent, "session.open", ["sessionId": "task", "threadTitle": NSNull()])
      let session = try XCTUnwrap(runtime.registry.sessions["task"])
      let state = try await runtime.appState(
        session, SessionApp(access: .readWrite, identity: app), needsControl: false)
      XCTAssertEqual(
        overlay.presentation(at: Date()).chips[state.key]?.look, .agent(.still))

      runtime.stopFromOverlay(app: state.key)
      XCTAssertEqual(session.cancellation.reason, .stoppedByUser)
      XCTAssertFalse(lease.active.current, "The person's own input is released too.")
      XCTAssertEqual(overlay.presentation(at: Date()).chips, [:])
    }
  }

  @MainActor
  func testReplacementInputWaitsForDisconnectedAttachmentWithinItsBudget() async throws {
    for disconnectDelivered in [true, false] {
      try await assertReplacementWaits(disconnectDelivered: disconnectDelivered)
    }
  }

  @MainActor
  private func assertReplacementWaits(disconnectDelivered: Bool) async throws {
    try await withOwnerViewRuntime { runtime, _, app in
      let oldPeer = try peer(1, input: 2)
      let newPeer = try peer(2, input: 2)
      defer {
        for peer in [oldPeer, newPeer] {
          peer.0.close()
          Darwin.close(peer.1)
        }
      }
      let producer = Locked<OwnerViewTestProducer?>(nil)
      runtime.videoProducerFactory = { id, binding, _, _ in
        let created = OwnerViewTestProducer(id: id, binding: binding)
        producer.withLock { $0 = created }
        return created
      }
      let stream = "dsp_\(UUID().uuidString)"
      let source = try await openView(runtime, peer: newPeer, app: app)
      _ = try await startViewStream(runtime, peer: newPeer, source: source, stream: stream)
      let picture = try XCTUnwrap(producer.current)
      let old = try XCTUnwrap(
        runtime.installOwnerAttachment(
          streamID: stream,
          source: .init(
            kind: "owner-view", sessionId: nil, appKey: nil, viewId: "view", generation: 1),
          connection: oldPeer.0, binding: picture.binding, producer: picture, path: "/Fixture.app"))
      let gate = Locked<CheckedContinuation<Void, Never>?>(nil)
      let entered = expectation(description: "old input is still releasing")
      old.queue.enqueue {
        await withCheckedContinuation { done in
          gate.withLock { $0 = done }
          entered.fulfill()
        }
      }
      await fulfillment(of: [entered], timeout: 1)
      defer {
        gate.withLock { done in
          done?.resume()
          done = nil
        }
      }
      oldPeer.0.close()
      if disconnectDelivered { runtime.connectionClosed(oldPeer.0) }
      func input(geometry: Int) throws -> RequestEnvelope {
        let data = try JSONSerialization.data(withJSONObject: [
          "id": 1, "method": "display.input",
          "params": [
            "streamId": stream, "source": source, "geometry": geometry, "sequence": 1,
            "events": [
              ["kind": "key", "action": "up", "key": "Shift", "code": "ShiftLeft", "modifiers": []]
            ],
          ],
        ])
        return try JSONCoding.decoder.decode(RequestEnvelope.self, from: data)
      }
      let reply = try await runtime.ownerInput(
        input(geometry: 2), connection: newPeer.0,
        budget: WorkBudget(requestEnd: Date().addingTimeInterval(0.05)))
      XCTAssertEqual(
        reply.reason, "unavailable", "The deadline expires while the old attachment is releasing")
      XCTAssertTrue(runtime.ownerAttachments[old.id] === old)
      let release = Task {
        try await Task.sleep(for: .milliseconds(30))
        gate.withLock { done in
          done?.resume()
          done = nil
        }
      }
      _ = try await runtime.ownerInput(
        input(geometry: 1), connection: newPeer.0,
        budget: WorkBudget(requestEnd: Date().addingTimeInterval(2)))
      try await release.value
      XCTAssertTrue(
        runtime.ownerAttachments[old.id]?.connection === newPeer.0,
        "The replacement gets its own attachment after cleanup, even without live AX in this test")
    }
  }

  @MainActor
  func testLegacyDesktopOfferKeepsComputerUseWithoutOwnerInput() async throws {
    for offer in [nil, 1, 2] as [Int?] {
      let runtime = hostRuntime(helperVersion: "test", peerRequirement: .sameUser)
      defer { runtime.stop() }
      var pair: [Int32] = [0, 0]
      XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &pair), 0)
      let connection = IPCConnection(
        id: 42, fileDescriptor: pair[0], onFrame: { _, _ in }, onClose: { _ in })
      defer {
        connection.close()
        Darwin.close(pair[1])
      }
      var params: [String: Any] = ["protocolVersion": 13, "ownerViewVersion": 3]
      if let offer {
        params["ownerInputVersion"] = offer
        params["videoProfile"] = offer
      }
      let frame = try JSONSerialization.data(withJSONObject: [
        "id": 0, "method": "hello", "params": params,
      ])
      await runtime.handle(connection: connection, frame: frame)
      let hello = try readResponse(pair[1])
      XCTAssertEqual(
        (hello["result"] as? [String: Any])?["ownerInputVersion"] as? Int, offer == 2 ? 2 : nil)
      // An older desktop's strict reader must never see an unoffered capability.
      XCTAssertEqual(
        (hello["result"] as? [String: Any])?["videoProfile"] as? Int, offer == 1 ? 1 : nil)
      XCTAssertEqual(connection.negotiatedVideoProfile, offer == 1 ? 1 : nil)
      XCTAssertTrue(connection.isGreeted)
      XCTAssertFalse(connection.closedFlag)
      XCTAssertEqual(connection.negotiatedOwnerViewVersion, 3)
      XCTAssertEqual(connection.negotiatedOwnerInputVersion, offer == 2 ? 2 : nil)
      // Baseline computer-use requests remain readable on the same connection.
      await runtime.handle(
        connection: connection,
        frame: Data(#"{"id":1,"method":"permissions.get","params":{}}"#.utf8))
      let permissions = try readResponse(pair[1])
      XCTAssertNotNil((permissions["result"] as? [String: Any])?["permissions"])
      XCTAssertFalse(connection.closedFlag)
    }
  }

  @MainActor
  private func withHeldAttachment(
    _ test: @MainActor (HelperRuntime, IPCConnection, MacOwnerAttachment) async throws -> Void
  ) async throws {
    let runtime = hostRuntime(helperVersion: "test", peerRequirement: .sameUser)
    defer { runtime.stop() }
    var pair: [Int32] = [0, 0]
    XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &pair), 0)
    let connection = IPCConnection(
      id: 71, fileDescriptor: pair[0], onFrame: { _, _ in }, onClose: { _ in })
    connection.markGreeted(protocolVersion: 11, ownerInputVersion: 2)
    defer {
      connection.close()
      Darwin.close(pair[1])
    }
    let binding = await Task { @WorkActor in
      MacVideoBinding(
        OwnerViewWindow.Binding(
          target: CaptureTarget(
            observationId: "fixture",
            app: AppIdentity(bundleId: "fixture", displayName: "Fixture", teamId: nil),
            process: ProcessStamp.of(getpid())!, windowID: 1,
            publicWindowId: "win_00000000-0000-4000-8000-000000000042"),
          element: AXUIElementCreateApplication(getpid())))
    }.value
    let producer = MacWindowVideoProducer(
      id: "stream", binding: binding, operations: SerialTaskChain(),
      authority: { true }, onState: { _ in })
    defer { producer.stop() }
    let source = MacVideoSource(
      kind: "owner-view", sessionId: nil, appKey: nil, viewId: "view", generation: 1)
    let lease = try XCTUnwrap(
      runtime.installOwnerAttachment(
        streamID: "stream", source: source,
        connection: connection, binding: binding, producer: producer, path: "/Fixture.app"))
    lease.mutations.setHeld(true, attachment: lease.id)
    try await test(runtime, connection, lease)
  }

  @MainActor func testEveryIdleTickSendsAndAnOldContextNeverOutlivesItsChecksOrAttachment()
    async throws
  {
    try await withOwnerViewRuntime { runtime, _, app in
      let person = try peer(1, input: 2)
      defer {
        person.0.close()
        Darwin.close(person.1)
      }
      let producer = Locked<OwnerViewTestProducer?>(nil)
      runtime.videoProducerFactory = { id, binding, _, _ in
        let created = OwnerViewTestProducer(id: id, binding: binding)
        producer.withLock { $0 = created }
        return created
      }
      let stream = "dsp_\(UUID().uuidString)"
      let view = try await openView(runtime, peer: person, app: app)
      _ = try await startViewStream(runtime, peer: person, source: view, stream: stream)
      let picture = try XCTUnwrap(producer.current)
      @MainActor func attach() throws -> MacOwnerAttachment {
        try XCTUnwrap(
          runtime.installOwnerAttachment(
            streamID: stream,
            source: MacVideoSource(
              kind: "owner-view", sessionId: nil, appKey: nil, viewId: "view", generation: 1),
            connection: person.0, binding: picture.binding, producer: picture,
            path: "/Fixture.app"))
      }
      func sentContexts() throws -> [[String: Any]] {
        var next: UInt8 = 0
        var contexts: [[String: Any]] = []
        while recv(person.1, &next, 1, MSG_PEEK | MSG_DONTWAIT) > 0 {
          let event = try readResponse(person.1)
          let message = (event["params"] as? [String: Any])?["message"] as? [String: Any]
          if message?["type"] as? String == "display.editing" {
            contexts.append(try XCTUnwrap(message?["context"] as? [String: Any]))
          }
        }
        return contexts
      }
      @MainActor func tick(_ lease: MacOwnerAttachment) async throws {
        runtime.tickOwnerInput(trusted: true, unlocked: true)
        while lease.contextPending.current { try await Task.sleep(for: .milliseconds(1)) }
      }
      let first = try attach()
      _ = try sentContexts()
      for _ in 0..<5 { try await tick(first) }
      XCTAssertEqual(try sentContexts().count, 5)

      // A test process passes none of the live checks, as a window that went away passes none.
      let map = try XCTUnwrap(picture.inputMap)
      let known = caret(0.5)
      await Task { @PersonInputActor in
        let now = ProcessInfo.processInfo.systemUptime
        first.worker.memory = OwnerContextMemory()
        _ = first.worker.memory.context(for: map, pictures: 0, agentRevision: 0, now: now - 1)
        first.worker.memory.remember(known, map: map, readAt: now)
        XCTAssertNotNil(
          first.worker.memory.context(for: map, pictures: 0, agentRevision: 0, now: now))
      }.value
      try await tick(first)
      let after = try sentContexts()
      XCTAssertEqual(after.count, 1)
      XCTAssertNotEqual(after.first?["contextId"] as? String, known.contextId)
      XCTAssertTrue(after.first?["field"] is NSNull)

      picture.setGeneration(2)
      runtime.tickOwnerInput(trusted: true, unlocked: true)
      await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
        first.queue.enqueue { done.resume() }
      }
      let second = try attach()
      XCTAssertFalse(second.worker === first.worker, "What was read belongs to its attachment")
    }
  }

  @MainActor func testExpiredReleaseBatchClearsHeldInputBeforeRefusing() async throws {
    try await withHeldAttachment { runtime, connection, lease in
      let frame = Data(
        #"{"id":1,"method":"display.input","params":{"streamId":"stream","source":{"kind":"owner-view","viewId":"view","generation":1},"geometry":1,"sequence":1,"events":[{"kind":"key","action":"up","key":"Shift","code":"ShiftLeft","modifiers":[]}]}}"#
          .utf8)
      let envelope = try JSONCoding.decoder.decode(RequestEnvelope.self, from: frame)
      let reply = try await runtime.ownerInput(
        envelope, connection: connection, budget: WorkBudget(requestEnd: .distantPast))
      XCTAssertEqual(reply.outcome, "refused")
      XCTAssertEqual(reply.reason, "unavailable")
      XCTAssertFalse(lease.active.current)
      XCTAssertFalse(lease.mutations.heldByOther("another view"))
      XCTAssertNil(runtime.ownerAttachments[lease.id])
    }
  }

  @MainActor func testUnrenewedHoldReleasesAtItsDeadline() async throws {
    try await withHeldAttachment { runtime, _, lease in
      lease.heldDeadline.withLock { $0 = MacOwnerAttachment.holdDuration }
      XCTAssertFalse(runtime.expireOwnerInputHold(lease, now: 4.999))
      XCTAssertTrue(lease.active.current)
      XCTAssertTrue(lease.mutations.heldByOther("another view"))
      XCTAssertTrue(runtime.expireOwnerInputHold(lease, now: 5))
      await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
        lease.queue.enqueue { done.resume() }
      }
      XCTAssertFalse(lease.active.current)
      XCTAssertFalse(lease.mutations.heldByOther("another view"))
      XCTAssertNil(runtime.ownerAttachments[lease.id])
    }
  }

  @MainActor
  func testResetInvalidatesBatchesDuringFirstVerificationAndDrainsBeforeNextAttachment()
    async throws
  {
    let runtime = hostRuntime(helperVersion: "test", peerRequirement: .sameUser)
    defer { runtime.stop() }
    var pair: [Int32] = [0, 0]
    XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &pair), 0)
    let connection = IPCConnection(
      id: 77, fileDescriptor: pair[0], onFrame: { _, _ in }, onClose: { _ in })
    connection.markGreeted(protocolVersion: 11, ownerInputVersion: 2)
    defer {
      connection.close()
      Darwin.close(pair[1])
    }
    let binding = await Task { @WorkActor in
      MacVideoBinding(
        OwnerViewWindow.Binding(
          target: CaptureTarget(
            observationId: "fixture",
            app: AppIdentity(bundleId: "fixture", displayName: "Fixture", teamId: nil),
            process: ProcessStamp.of(getpid())!, windowID: 1,
            publicWindowId: "win_00000000-0000-4000-8000-000000000042"),
          element: AXUIElementCreateApplication(getpid())))
    }.value
    let producer = MacWindowVideoProducer(
      id: "stream", binding: binding, operations: SerialTaskChain(),
      authority: { true }, onState: { _ in })
    defer { producer.stop() }
    let source = MacVideoSource(
      kind: "owner-view", sessionId: nil, appKey: nil, viewId: "view", generation: 1)
    let entered = expectation(description: "first batch verifying app")
    let verification = Locked<CheckedContinuation<String, Never>?>(nil)
    let attachment = try XCTUnwrap(
      runtime.installOwnerAttachment(
        streamID: "stream", source: source,
        connection: connection, binding: binding, producer: producer, path: "/Fixture.app",
        verification: {
          await withCheckedContinuation { continuation in
            verification.withLock { $0 = continuation }
            entered.fulfill()
          }
        }))
    func batch(_ sequence: Int) async throws -> MacOwnerInput.Result {
      let params = MacOwnerInput.InputParams(
        streamId: "stream", source: source, geometry: 1,
        sequence: sequence, events: [])
      let reservation = try attachment.admission.admit(sequence: sequence, bytes: 10)
      return await withCheckedContinuation { reply in
        if attachment.mailbox.append(
          .init(
            params: params, reservation: reservation,
            deadline: ProcessInfo.processInfo.systemUptime + 5, reply: reply))
        {
          attachment.queue.enqueue { await attachment.worker.drain(attachment) }
        }
      }
    }
    let first = Task { try await batch(0) }
    await fulfillment(of: [entered], timeout: 1)
    attachment.mutations.setHeld(true, attachment: attachment.id)
    let second = Task { try await batch(1) }
    while attachment.admission.pendingBatches < 2 { await Task.yield() }
    let reset = Task { @MainActor in
      await runtime.handle(
        connection: connection,
        frame: Data(
          #"{"id":1,"method":"display.input-reset","params":{"streamId":"stream","source":{"kind":"owner-view","viewId":"view","generation":1}}}"#
            .utf8))
    }
    while attachment.active.current { await Task.yield() }
    XCTAssertEqual(attachment.admission.pendingBatches, 0)
    XCTAssertNil(
      runtime.installOwnerAttachment(
        streamID: "stream", source: source,
        connection: connection, binding: binding, producer: producer, path: "/Fixture.app"),
      "A new attachment must wait for physical cleanup")
    verification.current?.resume(returning: "/Fixture.app")
    await reset.value
    let a = try await first.value
    let b = try await second.value
    XCTAssertEqual(a.outcome, "refused")
    XCTAssertEqual(a.reason, "unavailable")
    XCTAssertEqual(b.outcome, "refused")
    XCTAssertEqual(b.reason, "unavailable")
    _ = try readResponse(pair[1])
    XCTAssertNil(runtime.ownerAttachments[attachment.id])
    try await attachment.mutations.beginAgent()
    attachment.mutations.endAgent()
    let next = try XCTUnwrap(
      runtime.installOwnerAttachment(
        streamID: "stream", source: source,
        connection: connection, binding: binding, producer: producer, path: "/Fixture.app"))
    XCTAssertFalse(next === attachment)
    runtime.connectionClosed(connection)
    await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
      next.queue.enqueue { done.resume() }
    }
  }

  @MainActor
  func testInterleavedVerificationKeepsOneAttachmentAndDisconnectDrainsCleanup() async throws {
    let runtime = HelperRuntime(helperVersion: "test", peerRequirement: .sameUser)
    defer { runtime.stop() }
    var pair: [Int32] = [0, 0]
    XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &pair), 0)
    let connection = IPCConnection(
      id: 77, fileDescriptor: pair[0], onFrame: { _, _ in }, onClose: { _ in })
    defer {
      connection.close()
      Darwin.close(pair[1])
    }
    let id = "first.app:first.app:l1"
    func candidate(_ app: String) async -> (MacOwnerInput.ResetParams, MacWindowVideoProducer) {
      let binding = await Task { @WorkActor in
        let target = CaptureTarget(
          observationId: app,
          app: AppIdentity(bundleId: app, displayName: app, teamId: nil),
          process: ProcessStamp.of(getpid())!, windowID: 1,
          publicWindowId: "win_00000000-0000-4000-8000-000000000042")
        return MacVideoBinding(
          OwnerViewWindow.Binding(
            target: target,
            element: AXUIElementCreateApplication(getpid())))
      }.value
      return (
        MacOwnerInput.ResetParams(
          streamId: app,
          source: MacVideoSource(
            kind: "owner-view", sessionId: nil, appKey: nil, viewId: app, generation: 1)),
        MacWindowVideoProducer(
          id: app, binding: binding, operations: SerialTaskChain(),
          authority: { true }, onState: { _ in })
      )
    }
    let a = await candidate("first.app")
    let b = await candidate("first.app")
    defer {
      a.1.stop()
      b.1.stop()
    }
    var firstVerified: CheckedContinuation<Void, Never>?
    var secondVerified: CheckedContinuation<Void, Never>?
    let first = Task { @MainActor in
      XCTAssertNil(runtime.ownerAttachments[id])
      await withCheckedContinuation { firstVerified = $0 }
      return runtime.installOwnerAttachment(
        streamID: a.0.streamId, source: a.0.source, connection: connection,
        binding: a.1.binding, producer: a.1, path: "/First.app")
    }
    let second = Task { @MainActor in
      XCTAssertNil(runtime.ownerAttachments[id])
      await withCheckedContinuation { secondVerified = $0 }
      return runtime.installOwnerAttachment(
        streamID: b.0.streamId, source: b.0.source, connection: connection,
        binding: b.1.binding, producer: b.1, path: "/Second.app")
    }
    while firstVerified == nil || secondVerified == nil { await Task.yield() }
    firstVerified!.resume()
    let firstResult = await first.value
    let held = try XCTUnwrap(firstResult)
    secondVerified!.resume()
    let duplicate = await second.value
    XCTAssertNil(
      duplicate, "The second verification must refuse the already-live stream/source attachment")
    XCTAssertTrue(
      runtime.ownerAttachments[id] === held,
      "Disconnect and expiry must still reach the first attachment")
    runtime.connectionClosed(connection)
    for lease in [held, duplicate].compactMap({ $0 }) {
      await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
        lease.queue.enqueue { continuation.resume() }
      }
    }
    XCTAssertFalse(held.active.current)
    XCTAssertNil(runtime.ownerAttachments[id])
    do {
      try await held.mutations.beginAgent()
      held.mutations.endAgent()
    } catch { XCTFail("Disconnect stranded the app mutation lane: \(error)") }
  }

  @MainActor
  func testGenerationBumpPreservesFocusSlotWhileCloseAndStopClearIt() async throws {
    try await withOwnerViewRuntime { runtime, _, app in
      let person = try peer(1, input: 2)
      defer {
        person.0.close()
        Darwin.close(person.1)
      }
      let producer = Locked<OwnerViewTestProducer?>(nil)
      runtime.videoProducerFactory = { id, binding, _, _ in
        let created = OwnerViewTestProducer(id: id, binding: binding)
        producer.withLock { $0 = created }
        return created
      }
      let stream = "dsp_\(UUID().uuidString)"
      let sourceDict = try await openView(runtime, peer: person, app: app)
      _ = try await startViewStream(runtime, peer: person, source: sourceDict, stream: stream)
      let picture = try XCTUnwrap(producer.current)
      let source = MacVideoSource(
        kind: "owner-view", sessionId: nil, appKey: nil, viewId: "view", generation: 1)

      let first = try XCTUnwrap(
        runtime.installOwnerAttachment(
          streamID: stream, source: source, connection: person.0,
          binding: picture.binding, producer: picture, path: "/Fixture.app"))
      XCTAssertEqual(runtime.ownerFocusSlots.count, 1)

      // Mid-restart (`inputMap == nil`) recycles the attachment without stopping FocusSlot,
      // and subsequent ticks while still retiring must also keep the idle FocusSlot alive.
      picture.setGeneration(nil)
      runtime.tickOwnerInput(trusted: true, unlocked: true)
      await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
        first.queue.enqueue { done.resume() }
      }
      XCTAssertFalse(first.active.current)
      XCTAssertNil(runtime.ownerAttachments[first.id])
      XCTAssertEqual(
        runtime.ownerFocusSlots.count, 1, "Mid-restart retiring map must not stop FocusSlot")
      runtime.tickOwnerInput(trusted: true, unlocked: true)
      XCTAssertEqual(runtime.ownerFocusSlots.count, 1, "Idle FocusSlot must survive retiring ticks")

      // Capture generation finishes restarting on generation 2: replacement reuses the exact same FocusSlot.
      picture.setGeneration(2)
      let second = try XCTUnwrap(
        runtime.installOwnerAttachment(
          streamID: stream, source: source, connection: person.0,
          binding: picture.binding, producer: picture, path: "/Fixture.app"))
      XCTAssertTrue(
        second.focus === first.focus, "Replacement attachment must keep the same FocusSlot")

      // Pre-dispatch stale batch also preserves FocusSlot while releasing the attachment.
      let staleFrame = try JSONSerialization.data(withJSONObject: [
        "id": 2, "method": "display.input",
        "params": [
          "streamId": stream, "source": sourceDict, "geometry": 1, "sequence": 1,
          "events": [["kind": "mouse", "phase": "move", "button": "none", "x": 0.5, "y": 0.5]],
        ],
      ])
      let staleEnvelope = try JSONCoding.decoder.decode(RequestEnvelope.self, from: staleFrame)
      let staleReply = try await runtime.ownerInput(
        staleEnvelope, connection: person.0,
        budget: WorkBudget(requestEnd: Date().addingTimeInterval(2)))
      XCTAssertEqual(staleReply.outcome, "stale")
      XCTAssertEqual(runtime.ownerFocusSlots.count, 1, "Stale batch must keep idle FocusSlot alive")

      // Closing the owner view stops and removes the idle FocusSlot immediately.
      _ = try await request(
        runtime, person, "view.close",
        [
          "viewId": "view", "generation": 1, "leaseDurationMs": 120_000,
        ])
      XCTAssertTrue(runtime.ownerFocusSlots.isEmpty, "view.close must clear idle FocusSlot")
    }
  }
}

private final class OwnerFenceLockedUseRuntime: LockedUseRuntimeServing, @unchecked Sendable {
  let accessFence = LockedUseAccessFence()
  let login: LockedUseConsoleSession? = nil

  func prepareIfLocked(
    runID: String?, sessionID: String, negotiated: Bool, gate: LockedUsePreparationGate
  ) async throws -> LockedUseLease? { nil }
  func permits(sessionID: String, lease: LockedUseLease?) async -> Bool { true }
  func cleanupConfirmed(sessionID: String) async -> Bool { true }
  func end(sessionID: String, lease: LockedUseLease) async throws {}
  func refresh(idle _: Bool) async -> Bool { true }
}

/// No capture, focus or input posting. Start and attach still pass through the real video registry.
private final class OwnerViewTestProducer: MacVideoProducing {
  let id: String
  let binding: MacVideoBinding
  private let onStart: @Sendable () -> Void
  private let onStop: @Sendable () -> Void
  private let settlesOnStop: Bool
  private let stopped = Locked(false)
  private let settled = Locked(false)
  private let generation = Locked<Int?>(1)
  var ended: Bool { stopped.current }
  var resourcesSettled: Bool { settled.current }
  var hasFrame: Bool { !ended }
  var needsResume: Bool { false }
  var canResume: Bool { false }
  var inputVisible: Bool { true }
  var inputMap: MacOwnerInputMap? {
    generation.current.map { .init(generation: $0, crop: .zero, windows: [], revision: 1) }
  }

  init(
    id: String, binding: MacVideoBinding, settlesOnStop: Bool = true,
    onStart: @escaping @Sendable () -> Void = {}, onStop: @escaping @Sendable () -> Void = {}
  ) {
    self.id = id
    self.binding = binding
    self.onStart = onStart
    self.onStop = onStop
    self.settlesOnStop = settlesOnStop
  }
  func setGeneration(_ value: Int?) { generation.withLock { $0 = value } }
  func start(maxLongSide: Int, maxFps: Int) async { onStart() }
  func resume(maxLongSide: Int, maxFps: Int) async {}
  func configureRate(maxFps: Int, mode: MacVideoRate.Mode) {}
  func setLinkCap(_ cap: Int?) {}
  func attach(_ connection: IPCConnection) throws {}
  func acknowledge(_ sequence: Int) {}
  func refresh() {}
  func setVisible(_ visible: Bool) {}
  func checkLifecycle() {}
  func invalidateProfile() {}
  func suppress(reason: String) {}
  func fail(_ reason: String) { stop(reason: reason, failed: true) }
  func stop(reason: String, failed: Bool) {
    stopped.withLock { $0 = true }
    if settlesOnStop { settle() }
    onStop()
  }
  func settle() { settled.withLock { $0 = true } }
}
