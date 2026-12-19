import CoreGraphics
import Foundation
import XCTest

@testable import ComputerUseCore
@testable import ComputerUseTestSupport

/// `Tests/Fixtures/helper-wire.json` — one realistic frame body per method,
/// per event, the action request, and the error envelope, **encoded by
/// the helper's own wire values and result types**.
///
/// The protocol package parses every entry with the matching zod schema, so
/// this file is the contract pinned from both sides: the Swift types cannot
/// change shape without rewriting it, and the schemas cannot change without the
/// parse failing. Regenerate with:
///
///     OPENSTEER_WRITE_WIRE_FIXTURE=1 swift test --filter HelperWireFixtureTests
final class HelperWireFixtureTests: XCTestCase {
  private static let sessionId = "cus_4a7c2f18-9b3e-4d61-8a02-5f6c1d9e0b74"
  private static let observationId = "9f2c41ab7e0d5638"

  /// A 2×2 all-white JPEG, encoded here rather than pasted, so the fixture's
  /// base64 is a picture a decoder actually accepts.
  @MainActor
  private static func tinyJPEGBase64() throws -> String {
    let width = 2
    let height = 2
    let context = try XCTUnwrap(
      CGContext(
        data: nil,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
      )
    )
    context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    let image = try XCTUnwrap(context.makeImage())
    let data = try XCTUnwrap(WindowCapture.encodeJPEG(image, quality: WindowCapture.primaryQuality))
    return data.base64EncodedString()
  }

  /// The fixture's own top level. Encoded by `JSONEncoder`, not built up as a
  /// dictionary of `Any` and re-serialised, so every number in the file is
  /// printed exactly as the helper prints it on the wire.
  private struct Fixture: Encodable {
    let error: AnyEncodable
    let events: [String: AnyEncodable]
    let requests: [String: AnyEncodable]
    let results: [String: AnyEncodable]
  }

  @MainActor
  private func fixture() throws -> Fixture {
    let notes = AppIdentity(bundleId: "com.apple.Notes", displayName: "Notes", teamId: nil)
    let chrome = AppIdentity(
      bundleId: "com.google.Chrome",
      displayName: "Google Chrome",
      teamId: "EQHXZ8M8AV"
    )
    let permissions = PermissionsState(accessibility: .granted, screenRecording: .granted)

    // A 900×620 point window on a 2× display, at the size the helper
    // delivers it, with the tree the helper's own walker and formatter write.
    let windowFrame = CGRect(x: 240, y: 118, width: 900, height: 620)
    let size = WindowCapture.targetSize(points: windowFrame.size, captureScale: 2)
    let coordinates = ObservationCoordinates(
      cropOrigin: .zero, scale: CGFloat(size.width) / windowFrame.width,
      geometry: Observation.Geometry(width: size.width, height: size.height))
    func at(_ x: CGFloat, _ y: CGFloat, _ width: CGFloat, _ height: CGFloat) -> CGRect {
      CGRect(x: windowFrame.minX + x, y: windowFrame.minY + y, width: width, height: height)
    }
    let window = FakeElementNode.node(
      "AXWindow", title: "Shopping list", frame: windowFrame,
      children: [
        FakeElementNode.node(
          "AXToolbar", frame: at(0, 0, 900, 52),
          children: [
            FakeElementNode.node("AXButton", title: "New Note", frame: at(12, 12, 96, 28)),
            FakeElementNode.node(
              "AXButton", title: "Delete", frame: at(120, 12, 72, 28), enabled: false),
          ]),
        FakeElementNode.node(
          "AXTextArea", value: "Milk, eggs, bread", frame: at(220, 64, 664, 540), focused: true),
      ])
    let rendered = TreeFormatter.render(
      ElementTreeWalker.walk(root: window, windowFrame: windowFrame), coordinates: coordinates)

    let windowInfo = WindowInfo(
      ref: "window-1", windowId: "win_00000000-0000-4000-8000-000000000042", title: "Shopping list", focused: true, main: true, minimized: false,
      onScreen: true, modal: false, current: true, frame: Observation.Rect(windowFrame))
    let observation = Observation(
      snapshot: Self.observationId,
      app: notes,
      window: Observation.WindowSummary(
        ref: "window-1", windowId: "win_00000000-0000-4000-8000-000000000042",
        title: "Shopping list",
        frame: Observation.Rect(windowFrame),
        scale: Double(coordinates.scale)
      ),
      windows: [windowInfo],
      tree: rendered.text,
      elementCount: rendered.elementCount,
      truncated: rendered.truncated,
      geometry: coordinates.geometry,
      screenshot: Observation.Screenshot(
        mime: "image/jpeg",
        base64: try Self.tinyJPEGBase64(),
        width: size.width,
        height: size.height
      ),
      focusChanged: false,
      capturedAt: Observation.timestamp(Date(timeIntervalSince1970: 1_758_470_400))
    )

    var results: [String: any Encodable] = [
      "hello": Wire.HelloResult(
        ownerViewVersion: 3,
        helperVersion: "0.1.79",
        minProtocolVersion: HelperRuntime.minProtocolVersion,
        permissions: permissions,
        protocolVersion: HelperRuntime.protocolVersion,
        routes: Wire.HelloResult.Routes(windowLocation: true, windowGroups: true)
      ),
      "permissions.get": Wire.PermissionsResult(
        permissions: PermissionsState(accessibility: .granted, screenRecording: .denied)
      ),
      "permissions.request": Wire.PermissionsResult(permissions: permissions),
      "point.pick": PointPicker.Result(
        crop: PointPicker.Crop(jpeg: "/9j/2Q==", label: "Notes", bundleId: "com.apple.Notes")
      ),
      "apps.installed": Wire.InstalledAppsResult(
        apps: [
          InstalledApp(
            identity: notes,
            running: true,
            iconPng: "iVBORw0KGgo="
          ),
          InstalledApp(
            identity: chrome,
            running: false,
            iconPng: nil
          ),
        ], total: 2),
      "app.resolve": Wire.ResolveAppResult(
        app: ResolvedApp(
          allowed: true,
          identity: chrome,
          path: "/Applications/Google Chrome.app",
          reason: AppPolicy.verdict(for: chrome.bundleId).reason,
          risk: AppPolicy.verdict(for: chrome.bundleId).risk,
          running: true
        )
      ),
      "window.resolve": Wire.WindowResolveResult(windowId: "win_00000000-0000-4000-8000-000000000042", app: notes, title: "Shopping list", unavailableReason: nil),
      "session.windows": Wire.WindowsResult(windows: [windowInfo]),
      "session.windowsExisting": Wire.WindowsResult(windows: [windowInfo]),
      "session.bind": Wire.BindResult(window: windowInfo),
      "session.bindExisting": Wire.BindResult(window: windowInfo),
      "view.windows": Wire.OwnerWindowsResult(windows: [
        OwnerWindowInfo(
          windowId: "win_00000000-0000-4000-8000-000000000042", title: "Shopping list",
          minimized: false, onScreen: true)
      ]),
      "session.open": Wire.SessionOpenResult(sessionId: Self.sessionId),
      "session.close": Wire.EmptyResult(),
      "helper.exit": Wire.HelperExitResult(exiting: true),
      "session.observe": Wire.ObservationResult(observation: observation),
      "session.act": Wire.ActResult(
        performed: [
          ActionDescription.type(
            text: "Milk", field: ElementAttributes(role: "AXTextArea", help: "Note body")),
          ActionDescription.type(text: ", eggs", field: nil),
        ],
        error: nil
      ),
    ]

    let viewId = "cvw_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    for method in ["view.open", "view.renew", "view.activate", "view.close"] {
      results[method] = Wire.ViewStateResult(
        viewId: viewId, generation: 1, state: method == "view.close" ? "closed" : "ready",
        captureTargetId: method == "view.close" ? nil : "target-1",
        window: method == "view.open"
          ? Wire.ViewStateResult.OwnerWindowSummary(windowId: "win_00000000-0000-4000-8000-000000000042", title: "Shopping list") : nil)
    }
    results["display.input-reset"] = Wire.EmptyResult()
    results["display.input"] = MacOwnerInput.Result(sequence: 0, outcome: "dispatched")
    results["display.resolve"] = MacWindowVideoRegistry.ResolveResult(
      target: Self.videoTarget, windowId: Self.videoWindowId)
    results["display.start"] = MacWindowVideoRegistry.StartResult(attachmentToken: Self.bindingId)
    for method in ["display.demand", "display.refresh", "display.stop", "display.attach"] {
      results[method] = Wire.EmptyResult()
    }

    let events: [String: any Encodable] = [
      "display.owner-input": MacOwnerInput.Publication(streamId: Self.streamId, source: Self.ownerSource,
        message: .init(type: "display.input.result", sequence: 0, outcome: "dispatched")),
      "session.stopped": SessionStoppedParams(reason: .user, sessionId: Self.sessionId),
      "display.state": MacVideoState(
        streamId: Self.streamId, state: "live", reason: nil,
        generation: 1, width: 1280, height: 720),
      "display.source-ended": MacWindowVideoRegistry.SourceEvent(
        streamId: Self.streamId,
        source: Self.videoSource, reason: "owner-ended"),
      "display.source-changed": MacWindowVideoRegistry.SourceEvent(
        streamId: Self.streamId,
        source: Self.videoSource, reason: "session-ended"),
    ]

    return Fixture(
      error: AnyEncodable(
        ResponseEnvelope.failure(
          id: .number(7),
          error: HelperError(.busy, "This app is already being used by another task.")
        )
      ),
      events: events.mapValues { AnyEncodable($0) },
      requests: Self.requests(notes: notes).merging(Self.videoRequests()) { current, _ in current }
        .mapValues { AnyEncodable($0) },
      results: results.mapValues { AnyEncodable($0) }
    )
  }

  /// The requests the helper reads, as it reads them: the Swift test below
  /// decodes each with the helper's own parameter types, and the protocol
  /// package parses each with its request schema.
  static func requests(notes: AppIdentity) -> [String: JSONValue] {
    let identity = JSONValue.object([
      "bundleId": .string(notes.bundleId),
      "displayName": .string(notes.displayName),
      "teamId": notes.teamId.map(JSONValue.string) ?? .null,
    ])
    return [
      "session.windows": .object([
        "id": .number(20), "method": .string("session.windows"), "timeoutMs": .number(30_000),
        "params": .object([
          "app": .object(["access": .string("read"), "identity": identity]),
          "sessionId": .string(sessionId),
        ]),
      ]),
      "session.windowsExisting": .object([
        "id": .number(30), "method": .string("session.windowsExisting"), "timeoutMs": .number(30_000),
        "params": .object([
          "app": .object(["access": .string("read"), "identity": identity]),
          "sessionId": .string(sessionId),
        ]),
      ]),
      "window.resolve": .object([
        "id": .number(25), "method": .string("window.resolve"), "timeoutMs": .number(30_000),
        "params": .object(["windowId": .string("win_00000000-0000-4000-8000-000000000042")]),
      ]),
      "session.bind": .object([
        "id": .number(21), "method": .string("session.bind"), "timeoutMs": .number(30_000),
        "params": .object([
          "app": .object(["access": .string("read"), "identity": identity]),
          "sessionId": .string(sessionId), "windowId": .string("win_00000000-0000-4000-8000-000000000042"),
        ]),
      ]),
      "session.bindExisting": .object([
        "id": .number(31), "method": .string("session.bindExisting"), "timeoutMs": .number(30_000),
        "params": .object([
          "app": .object(["access": .string("read"), "identity": identity]),
          "sessionId": .string(sessionId), "windowId": .string("win_00000000-0000-4000-8000-000000000042"),
        ]),
      ]),
      "view.windows": .object([
        "id": .number(22), "method": .string("view.windows"), "timeoutMs": .number(30_000),
        "params": .object(["app": identity]),
      ]),
      "view.open": .object([
        "id": .number(23), "method": .string("view.open"), "timeoutMs": .number(30_000),
        "params": .object([
          "viewId": .string("cvw_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"), "generation": .number(1),
          "leaseDurationMs": .number(30_000),
          "target": .object(["kind": .string("app"), "app": identity, "windowId": .string("win_00000000-0000-4000-8000-000000000042")]),
        ]),
      ]),
      "permissions.request": .object([
        "id": .number(5),
        "method": .string("permissions.request"),
        "params": .object(["pane": .string("screen-recording")]),
      ]),
      "session.open": .object([
        "id": .number(6),
        "method": .string("session.open"),
        "params": .object([
          "sessionId": .string(sessionId),
          "threadTitle": .string("Plan the week"),
        ]),
      ]),
      "session.observe": .object([
        "id": .number(7),
        "method": .string("session.observe"),
        "timeoutMs": .number(30_000),
        "params": .object([
          "app": .object(["access": .string("read"), "identity": identity]),
          "includeScreenshot": .bool(true),
          "window": .string("window-1"),
          "sessionId": .string(sessionId),
        ]),
      ]),
      "session.act": .object([
        "id": .number(8),
        "method": .string("session.act"),
        "timeoutMs": .number(45_000),
        "params": .object([
          "actions": .array([
            .object([
              "type": .string("type"), "text": .string("Milk"),
              "target": .object(["index": .number(4)]),
            ]),
            .object(["type": .string("type"), "text": .string(", eggs")]),
          ]),
          "app": .object(["access": .string("read-write"), "identity": identity]),
          "window": .string("window-1"),
          "snapshot": .string(observationId),
          "sessionId": .string(sessionId),
        ]),
      ]),
    ]
  }

  private static let streamId = "dsp_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
  private static let bindingId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
  private static let videoWindowId = "win_00000000-0000-4000-8000-000000000042"
  private static let ownerSource = MacVideoSource(kind: "owner-view", sessionId: nil, appKey: nil,
    viewId: "cvw_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", generation: 1)
  private static let videoTarget = MacVideoTarget(kind: "mac-window", bindingId: bindingId)
  private static let videoSource = MacVideoSource(
    kind: "task-session", sessionId: sessionId,
    appKey: "com.apple.notes", viewId: nil, generation: nil)

  private static func videoRequests() -> [String: JSONValue] {
    let source = JSONValue.object([
      "kind": .string("task-session"), "sessionId": .string(sessionId),
      "appKey": .string("com.apple.notes"),
    ])
    let target = JSONValue.object(["kind": .string("mac-window"), "bindingId": .string(bindingId)])
    let owner = JSONValue.object(["kind": .string("owner-view"),
      "viewId": .string("cvw_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"), "generation": .number(1)])
    let params: [String: JSONValue] = [
      "display.input-reset": .object(["streamId": .string(streamId), "source": owner]),
      "display.input": .object(["streamId": .string(streamId), "source": owner,
        "geometry": .number(1), "sequence": .number(0),
        "events": .array([.object(["kind": .string("copy"),
          "contextId": .string("00000000-0000-4000-8000-000000000001")])])]),
      "display.resolve": .object(["source": source, "ownerInputVersion": .number(2),
        "expectedWindowId": .string(videoWindowId)]),
      "display.start": .object([
        "streamId": .string(streamId), "target": target, "sources": .array([source]),
        "maxLongSide": .number(1280), "maxFps": .number(30),
      ]),
      "display.demand": .object([
        "streamId": .string(streamId), "revision": .number(1), "sources": .array([source]),
      ]),
      "display.refresh": .object(["streamId": .string(streamId)]),
      "display.stop": .object(["streamId": .string(streamId)]),
      "display.attach": .object(["token": .string(bindingId)]),
    ]
    return params.reduce(into: [:]) { result, entry in
      result[entry.key] = .object([
        "id": .number(20), "method": .string(entry.key), "params": entry.value,
      ])
    }
  }

  /// Each fixture request is one the helper decodes, deadline included.
  func testTheHelperReadsEveryFixtureRequest() throws {
    let notes = AppIdentity(bundleId: "com.apple.Notes", displayName: "Notes", teamId: nil)
    for (method, request) in Self.requests(notes: notes).merging(Self.videoRequests(), uniquingKeysWith: { current, _ in current }) {
      let envelope = try request.decoded(as: RequestEnvelope.self)
      XCTAssertEqual(envelope.method, method)
      switch method {
      case "window.resolve": _ = try envelope.decodeParams(Wire.WindowResolveParams.self, method: method)
      case "session.windows", "session.windowsExisting": _ = try envelope.decodeParams(Wire.WindowsParams.self, method: method)
      case "session.bind", "session.bindExisting":
        XCTAssertEqual(try envelope.decodeParams(Wire.BindParams.self, method: method).windowId, "win_00000000-0000-4000-8000-000000000042")
      case "view.windows":
        _ = try envelope.decodeParams(Wire.OwnerWindowsParams.self, method: method)
      case "view.open":
        XCTAssertEqual(
          try envelope.decodeParams(Wire.ViewParams.self, method: method).target?.windowId, "win_00000000-0000-4000-8000-000000000042")
      case "permissions.request":
        XCTAssertEqual(
          try envelope.decodeParams(Wire.PermissionsRequestParams.self, method: method).pane,
          .screenRecording)
      case "session.open":
        XCTAssertEqual(
          try envelope.decodeParams(Wire.SessionOpenParams.self, method: method).threadTitle,
          "Plan the week")
        XCTAssertNil(try envelope.deadline(receivedAt: Date()))
      case "session.observe":
        let params = try envelope.decodeParams(Wire.ObserveParams.self, method: method)
        XCTAssertEqual(params.app, SessionApp(access: .read, identity: notes))
        XCTAssertNotNil(try envelope.deadline(receivedAt: Date()))
      case "display.input-reset":
        _ = try envelope.decodeParams(MacOwnerInput.ResetParams.self, method: method)
      case "display.input":
        _ = try envelope.decodeParams(MacOwnerInput.InputParams.self, method: method)
      case "display.resolve":
        let params = try envelope.decodeParams(MacWindowVideoRegistry.ResolveParams.self, method: method)
        XCTAssertEqual(params.expectedWindowId, Self.videoWindowId)
        XCTAssertEqual(params.ownerInputVersion, 2)
      case "display.start":
        _ = try envelope.decodeParams(MacWindowVideoRegistry.StartParams.self, method: method)
      case "display.demand":
        _ = try envelope.decodeParams(MacWindowVideoRegistry.DemandParams.self, method: method)
      case "display.refresh", "display.stop":
        _ = try envelope.decodeParams(MacWindowVideoRegistry.StreamParams.self, method: method)
      case "display.attach":
        _ = try envelope.decodeParams(MacWindowVideoRegistry.AttachParams.self, method: method)
      case "session.act":
        let params = try envelope.decodeParams(Wire.ActParams.self, method: method)
        XCTAssertEqual(params.app.access, .readWrite)
        XCTAssertEqual(params.actions.count, 2)
        guard case .type("Milk", .index(4)?) = params.actions[0] else {
          return XCTFail("The first action types into element 4.")
        }
      default:
        XCTFail("Unexpected request \(method).")
      }
    }
  }

  @MainActor
  private func text() throws -> String {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
    let encoded = try encoder.encode(try fixture())
    return String(decoding: encoded, as: UTF8.self) + "\n"
  }

  /// The fixture, read back the way the protocol package will read it.
  @MainActor
  private func parsed() throws -> [String: Any] {
    let data = Data(try text().utf8)
    return try XCTUnwrap(try JSONSerialization.jsonObject(with: data) as? [String: Any])
  }

  @MainActor
  func testTheWireFixtureMatchesWhatTheHelperEncodes() throws {
    let text = try self.text()
    let url = Self.fixtureURL()

    if ProcessInfo.processInfo.environment["OPENSTEER_WRITE_WIRE_FIXTURE"] != nil
      || !FileManager.default.fileExists(atPath: url.path)
    {
      try FileManager.default.createDirectory(
        at: url.deletingLastPathComponent(),
        withIntermediateDirectories: true
      )
      try text.write(to: url, atomically: true, encoding: .utf8)
    }

    let onDisk = try String(contentsOf: url, encoding: .utf8)
    XCTAssertEqual(
      onDisk,
      text,
      "Tests/Fixtures/helper-wire.json is out of date. Regenerate it with "
        + "OPENSTEER_WRITE_WIRE_FIXTURE=1 swift test --filter HelperWireFixtureTests"
    )
  }

  /// Every method, every event and the error envelope are in the fixture, so a
  /// method added to the protocol cannot quietly go unpinned.
  @MainActor
  func testTheFixtureCoversEveryMethodAndEvent() throws {
    let fixture = try parsed()
    let results = try XCTUnwrap(fixture["results"] as? [String: Any])
    XCTAssertEqual(
      Set(results.keys),
      [
        "hello", "permissions.get", "permissions.request", "point.pick", "apps.installed", "app.resolve",
        "window.resolve", "view.windows", "view.open", "view.renew", "view.close", "view.activate",
        "session.open", "session.close", "session.windows", "session.windowsExisting", "session.bind", "session.bindExisting", "session.observe",
        "session.act", "helper.exit",
        "display.resolve", "display.start", "display.demand", "display.refresh", "display.stop",
        "display.attach", "display.input-reset", "display.input",
      ]
    )
    let events = try XCTUnwrap(fixture["events"] as? [String: Any])
    XCTAssertEqual(
      Set(events.keys),
      ["session.stopped", "display.state", "display.source-ended", "display.source-changed", "display.owner-input"])
    let requests = try XCTUnwrap(fixture["requests"] as? [String: Any])
    XCTAssertEqual(
      Set(requests.keys),
      [
        "permissions.request", "window.resolve", "view.windows", "view.open", "session.windows", "session.windowsExisting", "session.bind", "session.bindExisting",
        "session.open", "session.observe", "session.act",
        "display.resolve", "display.start", "display.demand", "display.refresh", "display.stop",
        "display.attach", "display.input-reset", "display.input",
      ])
    let act = try XCTUnwrap(requests["session.act"] as? [String: Any])
    let params = try XCTUnwrap(act["params"] as? [String: Any])
    XCTAssertEqual(params["snapshot"] as? String, Self.observationId)
    let close = try XCTUnwrap(results["session.close"] as? [String: Any])
    XCTAssertTrue(close.isEmpty, "session.close answers with an empty object.")
    let hello = try XCTUnwrap(results["hello"] as? [String: Any])
    XCTAssertEqual(hello["protocolVersion"] as? Int, 13)
    XCTAssertEqual(hello["minProtocolVersion"] as? Int, 13)
  }

  @MainActor
  func testTheFixtureObservationStaysInsideItsBudgets() throws {
    let fixture = try parsed()
    let results = try XCTUnwrap(fixture["results"] as? [String: Any])
    let observe = try XCTUnwrap(results["session.observe"] as? [String: Any])
    let observation = try XCTUnwrap(observe["observation"] as? [String: Any])
    let tree = try XCTUnwrap(observation["tree"] as? String)
    XCTAssertLessThanOrEqual(tree.utf8.count, TreeFormatter.maxBytes)
    let screenshot = try XCTUnwrap(observation["screenshot"] as? [String: Any])
    let base64 = try XCTUnwrap(screenshot["base64"] as? String)
    XCTAssertLessThanOrEqual(base64.utf8.count, WindowCapture.maxBase64Bytes)
    XCTAssertNotNil(Data(base64Encoded: base64), "The fixture picture must decode.")
    XCTAssertEqual(screenshot["mime"] as? String, "image/jpeg")
    let width = try XCTUnwrap(screenshot["width"] as? Int)
    let height = try XCTUnwrap(screenshot["height"] as? Int)
    XCTAssertLessThanOrEqual(max(width, height), WindowCapture.maxLongSide)
    XCTAssertLessThanOrEqual(width * height, WindowCapture.maxPixelCount)
    XCTAssertEqual(observation["elementCount"] as? Int, 5)
  }

  /// `#filePath` is this file, so the fixture lands beside the tests whether
  /// they run from SwiftPM or from Xcode.
  private static func fixtureURL() -> URL {
    URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Fixtures/helper-wire.json")
  }
}
